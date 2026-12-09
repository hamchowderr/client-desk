import { and, asc, eq, ne, sql } from 'drizzle-orm'
import type { Db, DbOrTx } from '../db/client'
import { isDolt } from '../db/dolt'
import { clients, pauses, retainers, type Retainer } from '../db/schema'
import { type PauseGateway, type StripeSubscriptionPause, isStripeRef, pausesFromEnv } from '../billing/stripe'
import { DeskError, notFound, ruleBroken } from './errors'
import { type Principal, assertCanSeeClient, requireAdmin } from './principal'
import { billingMonthAt, chargeDateFor, monthKey, parseMonth, shiftMonth } from './time'

/** Pause by the month, up to three months in a row. */
export const MAX_CONSECUTIVE_PAUSED_MONTHS = 3

export async function loadOpenRetainer(db: DbOrTx, clientId: string, now = new Date()): Promise<Retainer | null> {
  const [row] = await db
    .select()
    .from(retainers)
    .where(and(eq(retainers.clientId, clientId), ne(retainers.status, 'ended')))
  if (!row) return null
  const open = await settleCancellation(db, row, now)
  return open && settleSkippedCharges(db, open, now)
}

/** A cancellation takes effect at the end of the paid month; settle it lazily on read. */
async function settleCancellation(db: DbOrTx, r: Retainer, now = new Date()): Promise<Retainer | null> {
  if (r.status === 'cancelling' && r.cancelAt && r.cancelAt <= now) {
    await db.update(retainers).set({ status: 'ended' }).where(eq(retainers.id, r.id))
    return null
  }
  return r
}

async function clientIdFor(db: DbOrTx, p: Principal, clientRef: string): Promise<string> {
  const isUuid = /^[0-9a-f-]{36}$/i.test(clientRef)
  const [c] = await db
    .select({ id: clients.id })
    .from(clients)
    .where(isUuid ? eq(clients.id, clientRef) : eq(clients.code, clientRef.trim().toUpperCase()))
  if (!c) throw notFound('Client')
  assertCanSeeClient(p, c.id)
  return c.id
}

export async function requireOpenRetainer(db: DbOrTx, p: Principal, clientRef: string, now = new Date()) {
  const clientId = await clientIdFor(db, p, clientRef)
  const r = await loadOpenRetainer(db, clientId, now)
  if (!r) throw new DeskError('rule', 'This client has no open retainer')
  return r
}

/**
 * A paused month's charge never happens, so no invoice moves the next charge
 * on. Step currentPeriodEnd past paused charges that are already behind `now`.
 */
export async function settleSkippedCharges(db: DbOrTx, r: Retainer, now = new Date()): Promise<Retainer> {
  if (r.currentPeriodEnd > now) return r
  const paused = new Set((await listPauses(db, r.id)).map((x) => x.month))
  let next = r.currentPeriodEnd
  while (next <= now && paused.has(monthKey(next))) next = chargeDateFor(shiftMonth(monthKey(next), 1), next)
  if (next.getTime() === r.currentPeriodEnd.getTime()) return r
  await db.update(retainers).set({ currentPeriodEnd: next }).where(eq(retainers.id, r.id))
  return { ...r, currentPeriodEnd: next }
}

/** The first charge on or after the scheduled one that isn't paused. */
function nextBilledCharge(r: Retainer, paused: Set<string>): Date {
  let next = r.currentPeriodEnd
  while (paused.has(monthKey(next))) next = chargeDateFor(shiftMonth(monthKey(next), 1), next)
  return next
}

/** Stripe resumes collecting this long before the first charge after a paused run, so that charge goes through. */
export const RESUME_LEAD_MS = 24 * 60 * 60 * 1000

/**
 * When Stripe should stop voiding invoices, on Stripe's own calendar: a day
 * before the first renewal after the paused run that starts at Stripe's next
 * renewal. Null when that renewal isn't paused (a later month is paused once
 * the renewal before it is paid). Months are calendar months, so a renewal on
 * the 31st and the desk's clamped date name the same month.
 */
export function stripeResumeAt(sub: Pick<StripeSubscriptionPause, 'nextChargeAt' | 'anchor'>, paused: Set<string>): Date | null {
  let month = monthKey(sub.nextChargeAt)
  if (!paused.has(month)) return null
  while (paused.has(month)) month = shiftMonth(month, 1)
  return new Date(chargeDateFor(month, sub.anchor).getTime() - RESUME_LEAD_MS)
}

export type StripePauseState =
  | { stripe: 'paused'; until: Date }
  | { stripe: 'collecting' }
  | { stripe: 'not_linked' }
  | { stripe: 'error' }

/** Why Stripe is being brought in line: a pause or unpause (refused on failure), a payment or a new link (never refused). */
export type SyncReason =
  | { kind: 'pause'; month: string }
  | { kind: 'unpause' }
  | { kind: 'payment' }
  | { kind: 'link' }

const PAUSE_FAILED = "Billing couldn't be changed just now, so nothing was changed. Try again, or ask Chowderr."

/**
 * Make the retainer's Stripe subscription match the desk's pauses, using
 * Stripe's own next renewal. A pause refuses when the charge can't be stopped
 * and an unpause when Stripe can't be reached, so the caller's transaction
 * rolls back. A payment or a new link never refuses: the payment is still
 * recorded and the result says Stripe wasn't updated.
 */
export async function syncStripePause(
  db: DbOrTx,
  r: Retainer,
  reason: SyncReason,
  now = new Date(),
  gateway: PauseGateway | null = pausesFromEnv(),
): Promise<StripePauseState> {
  if (!isStripeRef(r.billingRef)) return { stripe: 'not_linked' }
  const paused = new Set((await listPauses(db, r.id)).map((x) => x.month))
  const passive = reason.kind === 'payment' || reason.kind === 'link'
  // A payment only matters to Stripe when a month around the next charge or later is paused.
  const from = shiftMonth(monthKey(r.currentPeriodEnd), -1)
  if (passive && ![...paused].some((m) => m >= from)) return { stripe: 'collecting' }
  if (!gateway) {
    if (reason.kind === 'pause') throw ruleBroken("Stripe isn't connected to the desk yet, so a pause can't stop the charge. Ask Chowderr.")
    if (reason.kind === 'unpause') throw ruleBroken("Stripe isn't connected to the desk yet, so the pause can't be lifted in Stripe. Ask Chowderr.")
    return { stripe: 'not_linked' }
  }
  try {
    const sub = await gateway.findSubscription(r.billingRef)
    if (!sub) {
      if (reason.kind === 'pause') throw ruleBroken('This retainer has no live Stripe subscription to pause. Ask Chowderr.')
      return { stripe: 'not_linked' }
    }
    if (reason.kind === 'pause' && reason.month < monthKey(sub.nextChargeAt)) {
      throw ruleBroken('That month has already been charged')
    }
    const want = stripeResumeAt(sub, paused)
    const live = sub.pausedUntil && sub.pausedUntil > now ? sub.pausedUntil : null
    const same = want && live ? Math.abs(want.getTime() - live.getTime()) < 60_000 : !want && !live
    if (!same) await gateway.setPause(sub.id, want)
    return want ? { stripe: 'paused', until: want } : { stripe: 'collecting' }
  } catch (e) {
    if (e instanceof DeskError) throw e
    console.error('stripe pause sync failed', r.id, reason.kind, e)
    if (!passive) throw new DeskError('conflict', PAUSE_FAILED)
    return { stripe: 'error' }
  }
}

/**
 * Lock the retainer row for the rest of the transaction (on Doltgres, claim
 * it), so a pause, an unpause and a payment for one retainer can't interleave
 * and leave Stripe matching only one of them.
 */
export async function lockRetainer(tx: DbOrTx, id: string, dolt: boolean): Promise<Retainer> {
  const q = tx.select().from(retainers).where(eq(retainers.id, id))
  const [row] = await (dolt ? q : q.for('update'))
  if (dolt) await tx.update(retainers).set({ claim: sql`gen_random_uuid()` }).where(eq(retainers.id, id))
  return row!
}

export async function listPauses(db: DbOrTx, retainerId: string) {
  return db.select().from(pauses).where(eq(pauses.retainerId, retainerId)).orderBy(asc(pauses.month))
}

export function isPausedAt(r: Retainer, pausedMonths: string[], at: Date): boolean {
  return pausedMonths.includes(billingMonthAt(at, r.currentPeriodEnd))
}

/** Retainer state in plain terms, as agents and the board report it. */
export async function describeRetainer(db: DbOrTx, r: Retainer, now = new Date()) {
  const months = (await listPauses(db, r.id)).map((x) => x.month)
  const upcoming = months.filter((m) => chargeDateFor(m, r.currentPeriodEnd) > now)
  const pausedNow = isPausedAt(r, months, now)
  const nextBilled = nextBilledCharge(r, new Set(months))
  return {
    id: r.id,
    status: pausedNow && r.status === 'active' ? ('paused' as const) : r.status,
    monthlyRate: { cents: r.monthlyRateCents, currency: r.currency },
    activeLimit: r.activeLimit,
    libraryAccess: r.libraryAccess,
    startedAt: r.startedAt,
    kickoffDone: r.kickoffAt !== null,
    nextChargeAt: r.status === 'cancelling' ? null : nextBilled,
    endsAt: r.cancelAt,
    pausedMonths: upcoming,
  }
}

export async function startRetainer(
  db: DbOrTx,
  p: Principal,
  input: {
    client: string
    monthlyRateCents: number
    currency?: string
    activeLimit?: number
    startedAt?: Date
    nextChargeAt: Date
    billingRef?: string
    kickoffDone?: boolean
  },
) {
  requireAdmin(p)
  const clientId = await clientIdFor(db, p, input.client)
  if (await loadOpenRetainer(db, clientId)) {
    throw new DeskError('conflict', 'This client already has an open retainer')
  }
  if (!Number.isInteger(input.monthlyRateCents) || input.monthlyRateCents <= 0) {
    throw new DeskError('invalid', 'Monthly rate must be a positive whole number of cents')
  }
  const started = input.startedAt ?? new Date()
  const [row] = await db
    .insert(retainers)
    .values({
      clientId,
      monthlyRateCents: input.monthlyRateCents,
      currency: input.currency ?? 'usd',
      activeLimit: input.activeLimit ?? 1,
      startedAt: started,
      currentPeriodEnd: input.nextChargeAt,
      billingRef: input.billingRef,
      // Existing clients imported mid-retainer already had their kickoff.
      status: input.kickoffDone ? 'active' : 'onboarding',
      kickoffAt: input.kickoffDone ? started : null,
    })
    .returning()
  return row
}

/** "A kickoff call starts every retainer." Requests open once it's logged. */
export async function logKickoff(db: DbOrTx, p: Principal, clientRef: string, at = new Date()) {
  requireAdmin(p)
  const r = await requireOpenRetainer(db, p, clientRef)
  if (r.status !== 'onboarding') throw new DeskError('conflict', 'Kickoff is already logged')
  const [row] = await db
    .update(retainers)
    .set({ status: 'active', kickoffAt: at })
    .where(eq(retainers.id, r.id))
    .returning()
  return row
}

export async function setActiveLimit(db: DbOrTx, p: Principal, clientRef: string, limit: number) {
  requireAdmin(p)
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw new DeskError('invalid', 'Active limit must be between 1 and 10')
  }
  const r = await requireOpenRetainer(db, p, clientRef)
  const [row] = await db
    .update(retainers)
    .set({ activeLimit: limit })
    .where(eq(retainers.id, r.id))
    .returning()
  return row
}

/** Billing moved the period on (renewal paid). */
export async function setNextCharge(db: DbOrTx, p: Principal, clientRef: string, nextChargeAt: Date) {
  requireAdmin(p)
  const r = await requireOpenRetainer(db, p, clientRef)
  const [row] = await db
    .update(retainers)
    .set({ currentPeriodEnd: nextChargeAt })
    .where(eq(retainers.id, r.id))
    .returning()
  return row
}

/**
 * "By the month, requested before the next charge, up to three months in a row.
 * Your queue and your place are kept." Clients can ask for it themselves.
 */
export async function pauseMonth(
  db: DbOrTx,
  p: Principal,
  clientRef: string,
  month: string,
  now = new Date(),
) {
  try {
    parseMonth(month)
  } catch (e) {
    throw new DeskError('invalid', (e as Error).message)
  }
  const r = await requireOpenRetainer(db, p, clientRef)
  if (r.status === 'cancelling') throw ruleBroken('A retainer that is cancelling cannot be paused')
  const charge = chargeDateFor(month, r.currentPeriodEnd)
  if (charge <= now) {
    throw ruleBroken(
      `A pause has to be asked for before the charge that opens that month (${charge.toISOString().slice(0, 10)})`,
    )
  }
  const dolt = await isDolt(db as Db)
  // Saved only if Stripe takes the pause too: a pause that doesn't stop the charge is worse than none.
  return db.transaction(async (tx) => {
    const locked = await lockRetainer(tx, r.id, dolt)
    const existing = (await listPauses(tx, r.id)).map((x) => x.month)
    if (existing.includes(month)) {
      // Still check Stripe: a pause saved before the sync existed, or whose sync failed, would let the charge through.
      const billing = await syncStripePause(tx, locked, { kind: 'pause', month }, now)
      return { retainerId: r.id, month, alreadyPaused: true, skipsChargeOn: charge, billing }
    }
    const all = new Set([...existing, month])
    let run = 1
    for (let m = shiftMonth(month, -1); all.has(m); m = shiftMonth(m, -1)) run++
    for (let m = shiftMonth(month, 1); all.has(m); m = shiftMonth(m, 1)) run++
    if (run > MAX_CONSECUTIVE_PAUSED_MONTHS) {
      throw ruleBroken(`That would be ${run} months paused in a row; the limit is ${MAX_CONSECUTIVE_PAUSED_MONTHS}`)
    }
    await tx.insert(pauses).values({ retainerId: r.id, month, requestedAt: now })
    const billing = await syncStripePause(tx, locked, { kind: 'pause', month }, now)
    return { retainerId: r.id, month, alreadyPaused: false, skipsChargeOn: charge, billing }
  })
}

/**
 * For a pause email: the charge `month` opens, and, while it's paused, the
 * charge that restarts billing after its run of paused months.
 */
export async function pauseDates(db: DbOrTx, clientId: string, month: string) {
  const r = await loadOpenRetainer(db, clientId)
  if (!r) return null
  const paused = new Set((await listPauses(db, r.id)).map((x) => x.month))
  let next = shiftMonth(month, 1)
  while (paused.has(next)) next = shiftMonth(next, 1)
  return {
    retainer: r,
    chargeOn: chargeDateFor(month, r.currentPeriodEnd),
    restartsOn: paused.has(month) ? chargeDateFor(next, r.currentPeriodEnd) : null,
  }
}

/** How many months ahead the pause calendar shows. */
export const PAUSE_PLAN_MONTHS = 6

/**
 * The next few billing months, each with its charge date and whether it can be
 * paused now (the same rules as pauseMonth), for the pause calendar.
 */
export async function pausePlan(db: DbOrTx, p: Principal, clientRef: string, now = new Date()) {
  const r = await requireOpenRetainer(db, p, clientRef)
  const paused = new Set((await listPauses(db, r.id)).map((x) => x.month))
  const runWith = (month: string) => {
    const all = new Set([...paused, month])
    let run = 1
    for (let m = shiftMonth(month, -1); all.has(m); m = shiftMonth(m, -1)) run++
    for (let m = shiftMonth(month, 1); all.has(m); m = shiftMonth(m, 1)) run++
    return run
  }
  const first = billingMonthAt(now, r.currentPeriodEnd)
  const months = Array.from({ length: PAUSE_PLAN_MONTHS }, (_, i) => {
    const month = shiftMonth(first, i + 1)
    const chargeOn = chargeDateFor(month, r.currentPeriodEnd)
    const isPaused = paused.has(month)
    let blockedBecause: string | null = null
    if (r.status === 'cancelling') blockedBecause = 'The retainer is ending'
    else if (r.cancelAt && chargeOn >= r.cancelAt) blockedBecause = 'After the retainer ends'
    else if (chargeOn <= now) blockedBecause = 'Already charged'
    else if (!isPaused && runWith(month) > MAX_CONSECUTIVE_PAUSED_MONTHS)
      blockedBecause = `More than ${MAX_CONSECUTIVE_PAUSED_MONTHS} months in a row`
    return { month, chargeOn, paused: isPaused, canPause: !isPaused && !blockedBecause, blockedBecause }
  })
  return {
    retainer: await describeRetainer(db, r, now),
    maxInARow: MAX_CONSECUTIVE_PAUSED_MONTHS,
    months,
  }
}

export async function unpauseMonth(db: DbOrTx, p: Principal, clientRef: string, month: string, now = new Date()) {
  const r = await requireOpenRetainer(db, p, clientRef)
  if (chargeDateFor(month, r.currentPeriodEnd) <= now) {
    throw ruleBroken('That month has already started')
  }
  const dolt = await isDolt(db as Db)
  return db.transaction(async (tx) => {
    const locked = await lockRetainer(tx, r.id, dolt)
    await tx.delete(pauses).where(and(eq(pauses.retainerId, r.id), eq(pauses.month, month)))
    const billing = await syncStripePause(tx, locked, { kind: 'unpause' }, now)
    return { retainerId: r.id, month, billing }
  })
}

/** "A cancellation takes effect at the end of the month you've paid for." */
export async function cancelRetainer(db: DbOrTx, p: Principal, clientRef: string) {
  const r = await requireOpenRetainer(db, p, clientRef)
  if (r.status === 'cancelling') return r
  const [row] = await db
    .update(retainers)
    .set({ status: 'cancelling', cancelAt: r.currentPeriodEnd })
    .where(eq(retainers.id, r.id))
    .returning()
  return row
}

