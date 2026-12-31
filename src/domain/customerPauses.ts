import { and, eq, inArray } from 'drizzle-orm'
import type { Db, DbOrTx } from '../db/client'
import { type Customer, type Request, type RequestStatus, customers, requests } from '../db/schema'
import { resolveClient } from './clients'
import { label, resolveFor } from './customers'
import { DeskError } from './errors'
import { type Principal, requireAdmin } from './principal'
import { formatRequestId } from './refs'
import { assertCheckAgain, putOnHold, takeOffHold } from './requests'

const OPEN: RequestStatus[] = ['new', 'scoping', 'queued', 'active', 'in_review', 'waiting_on_client']

async function resolveCustomer(db: DbOrTx, p: Principal, clientRef: string, text: string) {
  const client = await resolveClient(db, p, clientRef)
  const who = await resolveFor(db, client, text)
  if (who.forKind !== 'customer') {
    throw new DeskError('invalid', `${who.forName} isn't one of ${client.name}'s customers, so there is nothing to pause`)
  }
  const [customer] = await db.select().from(customers).where(eq(customers.id, who.forId!))
  return { client, customer: customer! }
}

const nameOf = (c: Customer) => label(c.firstName, c.lastName, c.company)
const byPlace = (a: Request, b: Request) =>
  (a.position ?? a.heldPosition ?? 0) - (b.position ?? b.heldPosition ?? 0) || a.number - b.number

/**
 * Stop all work for one of a client's customers: every open request goes on
 * hold, and new ones for them do too. Requests already on hold by themselves
 * are left as they are. Pausing again changes the reason and date.
 */
export async function pauseCustomer(
  db: Db,
  p: Principal,
  clientRef: string,
  text: string,
  input: { reason: string; checkAgainOn?: string | null },
  now = new Date(),
) {
  requireAdmin(p)
  const reason = input.reason?.trim()
  if (!reason) throw new DeskError('invalid', 'Say why the customer is paused')
  const checkAgainOn = input.checkAgainOn?.trim() || null
  return db.transaction(async (tx) => {
    const { client, customer } = await resolveCustomer(tx, p, clientRef, text)
    assertCheckAgain(checkAgainOn, client, now)
    await tx
      .update(customers)
      .set({ pausedAt: customer.pausedAt ?? now, pauseReason: reason, checkAgainOn })
      .where(eq(customers.id, customer.id))
    const theirs = await tx
      .select()
      .from(requests)
      .where(and(eq(requests.forId, customer.id), inArray(requests.status, [...OPEN, 'on_hold'])))
    const held: string[] = []
    const alreadyHeld: string[] = []
    for (const r of theirs.sort(byPlace)) {
      const id = formatRequestId(client.code, r.number)
      if (r.status === 'on_hold' && !r.heldByCustomer) {
        alreadyHeld.push(id)
        continue
      }
      await putOnHold(tx, p, r, { reason, checkAgainOn, customerId: customer.id }, now)
      held.push(id)
    }
    return { client: client.code, customer: nameOf(customer), paused: true, reason, checkAgainOn, held, alreadyHeld }
  })
}

/**
 * Start a customer's work again: the requests their pause held go back where
 * they were, in the order they had. Requests held by themselves stay on hold.
 */
export async function resumeCustomer(db: Db, p: Principal, clientRef: string, text: string) {
  requireAdmin(p)
  return db.transaction(async (tx) => {
    const { client, customer } = await resolveCustomer(tx, p, clientRef, text)
    if (!customer.pausedAt) throw new DeskError('conflict', `${nameOf(customer)} isn't paused`)
    await tx
      .update(customers)
      .set({ pausedAt: null, pauseReason: null, checkAgainOn: null })
      .where(eq(customers.id, customer.id))
    const theirs = await tx
      .select()
      .from(requests)
      .where(and(eq(requests.forId, customer.id), eq(requests.status, 'on_hold')))
    const id = (r: Request) => formatRequestId(client.code, r.number)
    const mine = theirs.filter((r) => r.heldByCustomer === customer.id).sort(byPlace)
    // Started work goes to the front one by one, so the last one in ends up first.
    for (const r of [...mine].reverse()) if (r.heldFrom === 'active') await takeOffHold(tx, p, r)
    for (const r of mine) if (r.heldFrom !== 'active') await takeOffHold(tx, p, r)
    return {
      client: client.code,
      customer: nameOf(customer),
      paused: false,
      resumed: mine.map(id),
      stillHeld: theirs.filter((r) => r.heldByCustomer !== customer.id).map(id),
    }
  })
}
