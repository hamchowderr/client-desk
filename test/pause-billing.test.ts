import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type PauseGateway, StripePauses, setPauseGateway } from '../src/billing/stripe'
import type { Db } from '../src/db/client'
import { billingEvents, pauses, retainers } from '../src/db/schema'
import { applyStripeEvent, billingHistory, linkBilling, type StripeEvent } from '../src/domain/billing'
import { DeskError } from '../src/domain/errors'
import { OWNER } from '../src/domain/principal'
import { pauseMonth, requireOpenRetainer, stripeResumeAt, unpauseMonth } from '../src/domain/retainers'
import { seedClient, testDb } from './helpers'

/**
 * A Stripe subscription in memory, renewing on the 15th at 12:00 UTC like
 * seedClient's retainer. Records every pause change the desk sends.
 */
class FakeStripe implements PauseGateway {
  pausedUntil: Date | null = null
  nextChargeAt = new Date('2026-11-15T12:00:00Z')
  anchor = new Date('2026-10-15T12:00:00Z')
  sent: (string | null)[] = []
  asked = 0
  fail = false
  live = true
  async findSubscription() {
    this.asked++
    if (this.fail) throw new Error('Stripe GET /subscriptions/sub_EA1 answered 500')
    return this.live ? { id: 'sub_EA1', pausedUntil: this.pausedUntil, nextChargeAt: this.nextChargeAt, anchor: this.anchor } : null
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

const before = new Date('2026-11-01T00:00:00Z')
const pausedMonths = async (db: Db) => (await db.select().from(pauses)).map((p) => p.month).sort()
const nextCharge = async (db: Db) => (await db.select().from(retainers))[0]!.currentPeriodEnd.toISOString()

describe('a pause stops the Stripe charge', () => {
  let db: Db
  let stripe: FakeStripe
  beforeEach(async () => {
    db = await testDb()
    await seedClient(db) // next charge 2026-11-15
    stripe = new FakeStripe()
    setPauseGateway(stripe)
    await linkBilling(db, OWNER, 'EA', 'sub_EA1')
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

  it('unpausing the middle of a run brings the resume date forward', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    await pauseMonth(db, OWNER, 'EA', '2026-12', before)
    await pauseMonth(db, OWNER, 'EA', '2027-01', before)
    await unpauseMonth(db, OWNER, 'EA', '2026-12', before)
    expect(stripe.sent.at(-1)).toBe('2026-12-14T12:00:00.000Z')
  })

  it('a later month waits until the charge before it is paid, then pauses Stripe', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-12', before)
    expect(stripe.sent).toEqual([])
    stripe.nextChargeAt = new Date('2026-12-15T12:00:00Z') // Stripe renewed in November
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

  it('re-pausing a month the desk has but Stripe lacks pauses Stripe', async () => {
    const r = await requireOpenRetainer(db, OWNER, 'EA')
    await db.insert(pauses).values({ retainerId: r.id, month: '2026-11', requestedAt: before }) // saved without a sync
    expect(stripe.pausedUntil).toBeNull()
    const res = await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    expect(res).toMatchObject({ alreadyPaused: true, billing: { stripe: 'paused', until: new Date('2026-12-14T12:00:00Z') } })
    expect(stripe.sent).toEqual(['2026-12-14T12:00:00.000Z'])
    expect(await pausedMonths(db)).toEqual(['2026-11'])
  })

  it('re-pausing a month Stripe already has paused sends nothing new', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    const res = await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    expect(res).toMatchObject({ alreadyPaused: true, billing: { stripe: 'paused' } })
    expect(stripe.sent).toEqual(['2026-12-14T12:00:00.000Z'])
  })

  it('if Stripe refuses, no pause is recorded and the client gets a plain message', async () => {
    stripe.fail = true
    const err = await pauseMonth(db, OWNER, 'EA', '2026-11', before).catch((e) => e)
    expect(err).toBeInstanceOf(DeskError)
    expect((err as DeskError).message).toMatch(/nothing was changed/)
    expect((err as DeskError).message).not.toMatch(/sub_|500/)
    expect(await pausedMonths(db)).toEqual([])
  })

  it('if Stripe refuses an unpause, the pause stays', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    stripe.fail = true
    await expect(unpauseMonth(db, OWNER, 'EA', '2026-11', before)).rejects.toThrow(/nothing was changed/)
    expect(await pausedMonths(db)).toEqual(['2026-11'])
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

  it('a month Stripe has already charged cannot be paused', async () => {
    stripe.nextChargeAt = new Date('2026-12-15T12:00:00Z') // Stripe's November renewal already ran
    await expect(pauseMonth(db, OWNER, 'EA', '2026-11', before)).rejects.toThrow(/already been charged/)
    expect(await pausedMonths(db)).toEqual([])
  })

  it('a Stripe failure while recording a payment records it, and the redelivery sets the pause', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-12', before)
    stripe.nextChargeAt = new Date('2026-12-15T12:00:00Z')
    stripe.fail = true
    const first = await applyStripeEvent(db, paid('evt_nov', '2026-11-15T12:05:00Z'))
    expect(first).toMatchObject({ outcome: 'advanced', stripePending: true })
    expect(await nextCharge(db)).toBe('2026-12-15T12:00:00.000Z')
    expect((await db.select().from(billingEvents))[0]!.outcome).toBe('next charge 2026-12-15; Stripe pause not updated')

    // Stripe resends the event after the webhook's 503.
    stripe.fail = false
    const again = await applyStripeEvent(db, paid('evt_nov', '2026-11-15T12:05:00Z'))
    expect(again).toEqual({ outcome: 'duplicate', retainerId: first.retainerId })
    expect(stripe.sent).toEqual(['2027-01-14T12:00:00.000Z'])
    expect((await db.select().from(billingEvents))[0]!.outcome).toBe('next charge 2026-12-15')
    expect(await nextCharge(db)).toBe('2026-12-15T12:00:00.000Z')
  })

  it('a payment with no paused month ahead never calls Stripe', async () => {
    stripe.fail = true
    const res = await applyStripeEvent(db, paid('evt_nov', '2026-11-15T12:05:00Z'))
    expect(res.outcome).toBe('advanced')
    expect(stripe.asked).toBe(0)
  })

  it('a one-off invoice before the renewal neither pauses the renewal nor loses the next pause', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-12', before)
    // Paid inside the early window, so the desk moves its date on; Stripe's renewal is still Nov 15.
    await applyStripeEvent(db, paid('evt_extra', '2026-11-08T12:00:00Z'))
    expect(stripe.sent).toEqual([])
    // The real renewal: the desk only records it, but Stripe still has to pause December.
    stripe.nextChargeAt = new Date('2026-12-15T12:00:00Z')
    const renewal = await applyStripeEvent(db, paid('evt_nov', '2026-11-15T12:05:00Z'))
    expect(renewal.outcome).toBe('recorded')
    expect(stripe.sent).toEqual(['2027-01-14T12:00:00.000Z'])
  })

  it('without Stripe connected, an unpause is refused so Stripe is not left paused', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    setPauseGateway(null)
    await expect(unpauseMonth(db, OWNER, 'EA', '2026-11', before)).rejects.toThrow(/can't be lifted/)
    expect(await pausedMonths(db)).toEqual(['2026-11'])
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

describe("Stripe's calendar decides, not the desk's copy of it", () => {
  afterEach(() => setPauseGateway(undefined))

  it('a renewal on the 31st keeps its pause when the desk date has drifted to the 28th', async () => {
    const db = await testDb()
    await seedClient(db, { nextChargeAt: new Date('2027-03-28T12:00:00Z') })
    const stripe = new FakeStripe()
    stripe.nextChargeAt = new Date('2027-03-31T12:00:00Z')
    stripe.anchor = new Date('2027-01-31T12:00:00Z')
    setPauseGateway(stripe)
    await linkBilling(db, OWNER, 'EA', 'sub_EA1')
    await pauseMonth(db, OWNER, 'EA', '2027-03', new Date('2027-03-01T00:00:00Z'))
    expect(stripe.sent).toEqual(['2027-04-29T12:00:00.000Z'])
    // After the desk's Mar 28 date but before Stripe's Mar 31 renewal.
    await pauseMonth(db, OWNER, 'EA', '2027-06', new Date('2027-03-29T00:00:00Z'))
    expect(stripe.sent).toEqual(['2027-04-29T12:00:00.000Z'])
  })

  it('stripeResumeAt clamps to short months like Stripe does', () => {
    const sub = { nextChargeAt: new Date('2027-01-31T12:00:00Z'), anchor: new Date('2027-01-31T12:00:00Z') }
    expect(stripeResumeAt(sub, new Set(['2027-01']))?.toISOString()).toBe('2027-02-27T12:00:00.000Z')
    expect(stripeResumeAt(sub, new Set(['2027-02']))).toBeNull()
  })
})

describe('a retainer not linked to Stripe', () => {
  afterEach(() => setPauseGateway(undefined))

  it('records the pause and says Stripe is not linked', async () => {
    const db = await testDb()
    await seedClient(db)
    setPauseGateway(new FakeStripe())
    const res = await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    expect(res).toMatchObject({ billing: { stripe: 'not_linked' } })
    expect(await pausedMonths(db)).toEqual(['2026-11'])
  })

  it('linking it to Stripe afterwards applies the pause', async () => {
    const db = await testDb()
    await seedClient(db)
    const stripe = new FakeStripe()
    setPauseGateway(stripe)
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    const res = await linkBilling(db, OWNER, 'EA', 'sub_EA1')
    expect(stripe.sent).toEqual(['2026-12-14T12:00:00.000Z'])
    expect(res.billing).toEqual({ stripe: 'paused', until: new Date('2026-12-14T12:00:00Z') })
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
  const sub = (id: string, status: string, pause: { resumes_at: number } | null = null) => ({
    id,
    status,
    pause_collection: pause,
    billing_cycle_anchor: 1792065600,
    items: { data: [{ current_period_end: 1794744000 }] },
  })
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

  it("finds a customer's one live subscription with Stripe's renewal date, anchor and pause", async () => {
    const s = new StripePauses(
      'rk_test',
      fakeFetch([reply({ data: [sub('sub_old', 'canceled'), sub('sub_1', 'active', { resumes_at: 1797249600 })] })]),
    )
    expect(await s.findSubscription('cus_1')).toEqual({
      id: 'sub_1',
      pausedUntil: new Date('2026-12-14T12:00:00Z'),
      nextChargeAt: new Date(1794744000 * 1000),
      anchor: new Date(1792065600 * 1000),
    })
  })

  it('reads a subscription ref directly', async () => {
    const s = new StripePauses('rk_test', fakeFetch([reply(sub('sub_9', 'active'))]))
    expect((await s.findSubscription('sub_9'))?.id).toBe('sub_9')
    expect(calls[0]!.url).toBe('https://api.stripe.com/v1/subscriptions/sub_9')
  })

  it('refuses a customer with two live subscriptions', async () => {
    const s = new StripePauses('rk_test', fakeFetch([reply({ data: [sub('sub_a', 'active'), sub('sub_b', 'active')] })]))
    await expect(s.findSubscription('cus_1')).rejects.toThrow(/2 live subscriptions/)
  })
})
