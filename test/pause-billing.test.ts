import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type PauseGateway, StripePauses, setPauseGateway } from '../src/billing/stripe'
import type { Db } from '../src/db/client'
import { pauses, retainers } from '../src/db/schema'
import { applyStripeEvent, billingHistory, linkBilling, type StripeEvent } from '../src/domain/billing'
import { DeskError } from '../src/domain/errors'
import { OWNER } from '../src/domain/principal'
import { pauseMonth, requireOpenRetainer, unpauseMonth } from '../src/domain/retainers'
import { seedClient, testDb } from './helpers'

/** A Stripe subscription in memory; records every pause change the desk sends. */
class FakeStripe implements PauseGateway {
  pausedUntil: Date | null = null
  sent: (string | null)[] = []
  fail = false
  live = true
  async findSubscription() {
    return this.live ? { id: 'sub_EA1', pausedUntil: this.pausedUntil } : null
  }
  async setPause(_id: string, resumesAt: Date | null) {
    if (this.fail) throw new Error('Stripe POST /subscriptions/sub_EA1 answered 500')
    this.sent.push(resumesAt?.toISOString() ?? null)
    this.pausedUntil = resumesAt
  }
}

function paid(id: string, paidAt: string): StripeEvent {
  const at = Math.floor(new Date(paidAt).getTime() / 1000)
  return {
    id,
    type: 'invoice.paid',
    created: at,
    data: { object: { id: `in_${id}`, customer: 'cus_EA1', subscription: 'sub_EA1', amount_paid: 54900, currency: 'usd', status_transitions: { paid_at: at } } },
  }
}

// seedClient charges on the 15th at 12:00 UTC; the next charge is 2026-11-15.
const before = new Date('2026-11-01T00:00:00Z')
const pausedMonths = async (db: Db) => (await db.select().from(pauses)).map((p) => p.month).sort()
const nextCharge = async (db: Db) => (await db.select().from(retainers))[0]!.currentPeriodEnd.toISOString()

describe('a pause stops the Stripe charge', () => {
  let db: Db
  let stripe: FakeStripe
  beforeEach(async () => {
    db = await testDb()
    await seedClient(db)
    await linkBilling(db, OWNER, 'EA', 'sub_EA1')
    stripe = new FakeStripe()
    setPauseGateway(stripe)
  })
  afterEach(() => setPauseGateway(undefined))

  it('pausing the next charge pauses Stripe until a day before the charge after it', async () => {
    const res = await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    expect(stripe.sent).toEqual(['2026-12-14T12:00:00.000Z'])
    expect(res).toMatchObject({ billing: { stripe: 'paused', until: new Date('2026-12-14T12:00:00Z') } })
  })

  it('a paused run resumes after its last month', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    await pauseMonth(db, OWNER, 'EA', '2026-12', before)
    expect(stripe.sent.at(-1)).toBe('2027-01-14T12:00:00.000Z')
  })

  it('a later month waits until the charge before it is paid, then pauses Stripe', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-12', before)
    expect(stripe.sent).toEqual([])
    await applyStripeEvent(db, paid('evt_nov', '2026-11-15T12:05:00Z'))
    expect(await nextCharge(db)).toBe('2026-12-15T12:00:00.000Z')
    expect(stripe.sent).toEqual(['2027-01-14T12:00:00.000Z'])
  })

  it('unpausing lifts the Stripe pause so the charge goes through', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    await unpauseMonth(db, OWNER, 'EA', '2026-11', before)
    expect(stripe.sent).toEqual(['2026-12-14T12:00:00.000Z', null])
    expect(await pausedMonths(db)).toEqual([])
  })

  it('if Stripe refuses, no pause is recorded and the client gets a plain message', async () => {
    stripe.fail = true
    const err = await pauseMonth(db, OWNER, 'EA', '2026-11', before).catch((e) => e)
    expect(err).toBeInstanceOf(DeskError)
    expect((err as DeskError).message).toMatch(/nothing was changed/)
    expect((err as DeskError).message).not.toMatch(/sub_|500/)
    expect(await pausedMonths(db)).toEqual([])
  })

  it('without Stripe connected, a Stripe-billed retainer is not paused', async () => {
    setPauseGateway(null)
    await expect(pauseMonth(db, OWNER, 'EA', '2026-11', before)).rejects.toThrow(/Stripe isn't connected/)
    expect(await pausedMonths(db)).toEqual([])
  })

  it('without a live subscription, the pause is refused', async () => {
    stripe.live = false
    await expect(pauseMonth(db, OWNER, 'EA', '2026-11', before)).rejects.toThrow(/no live Stripe subscription/)
    expect(await pausedMonths(db)).toEqual([])
  })

  it('skipped charges move the next charge on, and the first payment after the run lands right', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    await pauseMonth(db, OWNER, 'EA', '2026-12', before)
    const during = new Date('2026-12-20T00:00:00Z')
    expect((await billingHistory(db, OWNER, 'EA', during)).nextChargeAt?.toISOString()).toBe('2027-01-15T12:00:00.000Z')
    await applyStripeEvent(db, paid('evt_jan', '2027-01-15T12:05:00Z'))
    expect(await nextCharge(db)).toBe('2027-02-15T12:00:00.000Z')
    await requireOpenRetainer(db, OWNER, 'EA', new Date('2027-01-20T00:00:00Z'))
    expect(await nextCharge(db)).toBe('2027-02-15T12:00:00.000Z')
  })
})

describe('a retainer not billed through Stripe', () => {
  it('records the pause and says Stripe is not linked', async () => {
    const db = await testDb()
    await seedClient(db)
    setPauseGateway(new FakeStripe())
    const res = await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    setPauseGateway(undefined)
    expect(res).toMatchObject({ billing: { stripe: 'not_linked' } })
    expect(await pausedMonths(db)).toEqual(['2026-11'])
  })
})

describe('StripePauses', () => {
  const calls: { url: string; method: string; body?: string }[] = []
  const reply = (json: unknown, status = 200) => new Response(JSON.stringify(json), { status })
  const fakeFetch = (responses: Response[]) =>
    (async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method!, body: init.body as string | undefined })
      return responses.shift()!
    }) as unknown as typeof fetch
  beforeEach(() => {
    calls.length = 0
  })

  it('sets and lifts pause_collection with behavior void', async () => {
    const s = new StripePauses('rk_test', fakeFetch([reply({}), reply({})]))
    await s.setPause('sub_1', new Date('2026-12-14T12:00:00Z'))
    await s.setPause('sub_1', null)
    expect(calls[0]).toMatchObject({ url: 'https://api.stripe.com/v1/subscriptions/sub_1', method: 'POST' })
    expect(new URLSearchParams(calls[0]!.body).get('pause_collection[behavior]')).toBe('void')
    expect(new URLSearchParams(calls[0]!.body).get('pause_collection[resumes_at]')).toBe('1797249600')
    expect(calls[1]!.body).toBe('pause_collection=')
  })

  it("finds a customer's one live subscription and reads its pause", async () => {
    const s = new StripePauses(
      'rk_test',
      fakeFetch([
        reply({
          data: [
            { id: 'sub_old', status: 'canceled', pause_collection: null },
            { id: 'sub_1', status: 'active', pause_collection: { behavior: 'void', resumes_at: 1797249600 } },
          ],
        }),
      ]),
    )
    expect(await s.findSubscription('cus_1')).toEqual({ id: 'sub_1', pausedUntil: new Date('2026-12-14T12:00:00Z') })
  })

  it('refuses a customer with two live subscriptions', async () => {
    const live = { status: 'active', pause_collection: null }
    const s = new StripePauses('rk_test', fakeFetch([reply({ data: [{ id: 'sub_a', ...live }, { id: 'sub_b', ...live }] })]))
    await expect(s.findSubscription('cus_1')).rejects.toThrow(/2 live subscriptions/)
  })
})
