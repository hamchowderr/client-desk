import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import type { Db, DbOrTx } from '../db/client'
import { billingEvents, clients, contacts, retainers, type Retainer } from '../db/schema'
import { DeskError } from './errors'
import { STRIPE_REF } from '../billing/stripe'
import { type Principal, requireAdmin } from './principal'
import { isDolt } from '../db/dolt'
import { describeRetainer, lockRetainer, requireOpenRetainer, settleSkippedCharges, syncStripePause } from './retainers'
import { chargeDateFor, monthKey, shiftMonth } from './time'


/** How long before the next charge date a payment still counts as that charge. */
export const EARLY_PAYMENT_DAYS = 10
/** Stripe's own default tolerance for a signed webhook's timestamp. */
const SIGNATURE_TOLERANCE_SECONDS = 300

/**
 * Check a `Stripe-Signature` header against the raw body: HMAC-SHA256 of
 * "timestamp.body" with the endpoint's signing secret, within five minutes.
 */
export function verifyStripeSignature(rawBody: string, header: string | undefined, secret: string, now = new Date()) {
  if (!header) return false
  const parts = header.split(',').map((p) => p.trim().split('='))
  const t = parts.find(([k]) => k === 't')?.[1]
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v)
  if (!t || !sigs.length) return false
  if (Math.abs(now.getTime() / 1000 - Number(t)) > SIGNATURE_TOLERANCE_SECONDS) return false
  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex'))
  return sigs.some((s) => {
    const got = Buffer.from(s ?? '')
    return got.length === expected.length && timingSafeEqual(got, expected)
  })
}

/** The charge a month after `current`, on the same day (clamped to short months). */
export function nextChargeAfter(current: Date) {
  return chargeDateFor(shiftMonth(monthKey(current), 1), current)
}

type StripeInvoice = {
  id: string
  customer?: string | null
  customer_email?: string | null
  subscription?: string | null
  amount_paid?: number
  currency?: string
  status_transitions?: { paid_at?: number | null }
}
export type StripeEvent = { id: string; type: string; created: number; data: { object: unknown } }
export type StripeOutcome = {
  outcome: 'duplicate' | 'ignored' | 'unmatched' | 'recorded' | 'advanced'
  retainerId: string | null
  nextChargeAt?: Date
  /** Stripe couldn't be brought in line with a pause; the webhook answers 503 so Stripe sends the event again. */
  stripePending?: boolean
}

/** Ends a payment's outcome while its Stripe pause still has to be set; cleared when a redelivery sets it. */
export const STRIPE_PENDING = '; Stripe pause not updated'

/**
 * The open retainer a Stripe invoice belongs to: by billing ref (customer or
 * subscription id), else by the invoice email matching a client contact. An
 * email match records the customer id, so later invoices match directly.
 */
async function retainerForInvoice(db: DbOrTx, inv: StripeInvoice): Promise<Retainer | null> {
  const refs = [inv.customer, inv.subscription].filter((x): x is string => Boolean(x))
  const open = ne(retainers.status, 'ended')
  if (refs.length) {
    const [r] = await db.select().from(retainers).where(and(open, inArray(retainers.billingRef, refs)))
    if (r) return r
  }
  const email = inv.customer_email?.trim().toLowerCase()
  if (!email) return null
  const matches = await db
    .select({ retainer: retainers })
    .from(contacts)
    .innerJoin(retainers, eq(retainers.clientId, contacts.clientId))
    .where(and(open, sql`lower(${contacts.email}) = ${email}`))
  const distinct = [...new Map(matches.map((m) => [m.retainer.id, m.retainer])).values()]
  if (distinct.length !== 1) return null
  const r = distinct[0]!
  // Save the customer id unless the retainer already points at a Stripe record
  // (an import may have left a note like "Stripe invoice" there).
  if (inv.customer && !STRIPE_REF.test(r.billingRef ?? '')) {
    await db.update(retainers).set({ billingRef: inv.customer }).where(eq(retainers.id, r.id))
  }
  return r
}

/**
 * Apply one Stripe event. A paid invoice moves the retainer's next charge on a
 * month (so pauses and "paid through" stay right) when it pays the coming
 * charge; anything else is recorded and left alone. Redelivered events are
 * no-ops. Returns what the desk did, for the webhook response and the log.
 */
export async function applyStripeEvent(db: Db, event: StripeEvent) {
  const dolt = await isDolt(db)
  return db.transaction((tx) => applyInTx(tx, event, dolt))
}

async function applyInTx(db: DbOrTx, event: StripeEvent, dolt: boolean): Promise<StripeOutcome> {
  const [seen] = await db.select().from(billingEvents).where(eq(billingEvents.id, event.id))
  if (seen) {
    if (!seen.retainerId || !seen.outcome.endsWith(STRIPE_PENDING)) return { outcome: 'duplicate', retainerId: seen.retainerId ?? null }
    // The payment is already recorded; this redelivery only retries the Stripe pause.
    const r = await lockRetainer(db, seen.retainerId, dolt)
    const billing = await syncStripePause(db, r, { kind: 'payment' })
    if (billing.stripe === 'error') return { outcome: 'duplicate', retainerId: r.id, stripePending: true }
    await db
      .update(billingEvents)
      .set({ outcome: seen.outcome.slice(0, -STRIPE_PENDING.length) })
      .where(eq(billingEvents.id, seen.id))
    return { outcome: 'duplicate', retainerId: r.id }
  }

  const record = (fields: Partial<typeof billingEvents.$inferInsert> & { outcome: string }) =>
    db
      .insert(billingEvents)
      .values({ id: event.id, source: 'stripe', kind: event.type, ...fields })
      .onConflictDoNothing()

  if (event.type !== 'invoice.paid') {
    await record({ outcome: 'ignored' })
    return { outcome: 'ignored', retainerId: null }
  }

  const inv = event.data.object as StripeInvoice
  const paidAt = new Date(((inv.status_transitions?.paid_at ?? event.created) as number) * 1000)
  const base = { invoiceId: inv.id, amountCents: inv.amount_paid ?? null, currency: inv.currency ?? null, paidAt }
  const matched = await retainerForInvoice(db, inv)
  if (!matched) {
    await record({ ...base, outcome: 'unmatched' })
    return { outcome: 'unmatched', retainerId: null }
  }
  // Hold the retainer so a pause or unpause can't interleave with this payment.
  const locked = await lockRetainer(db, matched.id, dolt)
  // Charges skipped by a pause never send an invoice; step past them first.
  const r = await settleSkippedCharges(db, locked, paidAt)

  const windowOpens = new Date(r.currentPeriodEnd.getTime() - EARLY_PAYMENT_DAYS * 86_400_000)
  let current = r
  let result: StripeOutcome
  let outcome: string
  if (paidAt < windowOpens) {
    outcome = 'recorded'
    result = { outcome: 'recorded', retainerId: r.id }
  } else {
    const next = nextChargeAfter(r.currentPeriodEnd)
    await db.update(retainers).set({ currentPeriodEnd: next }).where(eq(retainers.id, r.id))
    current = { ...r, currentPeriodEnd: next }
    outcome = `next charge ${next.toISOString().slice(0, 10)}`
    result = { outcome: 'advanced', retainerId: r.id, nextChargeAt: next }
  }
  // After any payment, Stripe has to stop before the next paused charge. Stripe's own
  // calendar decides, so this is safe on every payment, including a renewal the desk had
  // already counted. A Stripe failure doesn't block recording the payment: it's marked
  // pending and Stripe's redelivery retries it.
  const billing = await syncStripePause(db, current, { kind: 'payment' })
  const pending = billing.stripe === 'error'
  await record({ ...base, retainerId: r.id, outcome: pending ? outcome + STRIPE_PENDING : outcome })
  return pending ? { ...result, stripePending: true } : result
}

/** The hub page where a client manages their subscription and card (FluentCart's Subscription Plans). */
export const DEFAULT_BILLING_PAGE = 'https://hub.otakusolutions.io/customer-profile/subscriptions'

/** Where this retainer's client manages billing: the hub page for a retainer billed through Stripe, else null. */
export function billingPageFor(r: Pick<Retainer, 'billingRef'>): string | null {
  return STRIPE_REF.test(r.billingRef ?? '') ? process.env.DESK_BILLING_URL || DEFAULT_BILLING_PAGE : null
}

/** Point a retainer at its billing record: a Stripe customer (cus_) or subscription (sub_) id. */
export async function linkBilling(db: DbOrTx, p: Principal, clientRef: string, ref: string) {
  requireAdmin(p)
  if (!STRIPE_REF.test(ref)) throw new DeskError('invalid', 'Use a Stripe customer (cus_…) or subscription (sub_…) id')
  const r = await requireOpenRetainer(db, p, clientRef)
  const [row] = await db.update(retainers).set({ billingRef: ref }).where(eq(retainers.id, r.id)).returning()
  // A pause recorded before the link reaches Stripe now.
  const billing = await syncStripePause(db, row!, { kind: 'link' })
  return { billingRef: row!.billingRef, billing }
}

/** What the client sees of a payment: only ones matched to their retainer. */
const CLIENT_OUTCOMES = (outcome: string) => outcome.startsWith('recorded') || outcome.startsWith('next charge')

/**
 * A retainer's billing: the plan, next charge, paused months and payments the
 * desk has seen, newest first. Chowderr sees every event and the billing ref;
 * a client sees their own payments.
 */
export async function billingHistory(db: DbOrTx, p: Principal, clientRef: string, now = new Date()) {
  const r = await requireOpenRetainer(db, p, clientRef)
  const admin = p.kind === 'admin'
  const [client] = await db.select().from(clients).where(eq(clients.id, r.clientId))
  const rows = await db
    .select()
    .from(billingEvents)
    .where(eq(billingEvents.retainerId, r.id))
    .orderBy(desc(billingEvents.createdAt))
  const retainer = await describeRetainer(db, r, now)
  return {
    client: { code: client!.code, name: client!.name },
    retainer,
    ...(admin ? { billingRef: r.billingRef } : {}),
    nextChargeAt: retainer.nextChargeAt,
    manageBillingAt: billingPageFor(r),
    payments: rows
      .filter((e) => admin || CLIENT_OUTCOMES(e.outcome))
      .map((e) => ({
        invoice: e.invoiceId,
        amount: e.amountCents == null ? null : { cents: e.amountCents, currency: e.currency },
        paidAt: e.paidAt,
        ...(admin ? { outcome: e.outcome } : {}),
      })),
  }
}
