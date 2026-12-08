import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { type PauseGateway, setPauseGateway } from '../src/billing/stripe'
import type { CrmAdapter } from '../src/crm'
import { type Db, setDb } from '../src/db/client'
import { DEFAULT_BILLING_PAGE, billingHistory, linkBilling } from '../src/domain/billing'
import { addContact } from '../src/domain/clients'
import { emailPause, pauseEmail } from '../src/domain/notify'
import { OWNER, type Principal } from '../src/domain/principal'
import { pauseMonth, unpauseMonth } from '../src/domain/retainers'
import { notifyPause } from '../src/mastra/run'
import { seedClient, testDb } from './helpers'

/** Stripe renewing on the 15th at 12:00 UTC, like seedClient's retainer. */
const stripe: PauseGateway = {
  findSubscription: async () => ({
    id: 'sub_EA1',
    pausedUntil: null,
    nextChargeAt: new Date('2026-11-15T12:00:00Z'),
    anchor: new Date('2026-10-15T12:00:00Z'),
  }),
  setPause: async () => {},
}

const before = new Date('2026-11-01T00:00:00Z')

function mailbox() {
  const sent: { to: string; subject: string; html: string }[] = []
  const crm: CrmAdapter = {
    name: 'test',
    syncContact: async () => {},
    sendEmail: async (c, e) => void sent.push({ to: c.email, subject: e.subject, html: e.html }),
  }
  return { sent, crm }
}

describe('billing link', () => {
  let db: Db
  let asClient: Principal
  beforeEach(async () => {
    db = await testDb()
    asClient = (await seedClient(db)).asClient
  })
  afterEach(() => {
    setPauseGateway(undefined)
    delete process.env.DESK_BILLING_URL
  })

  it('a Stripe-billed client asking for their billing gets the hub subscription page', async () => {
    setPauseGateway(stripe)
    await linkBilling(db, OWNER, 'EA', 'sub_EA1')
    expect(DEFAULT_BILLING_PAGE).toBe('https://hub.otakusolutions.io/customer-profile/subscriptions')
    expect((await billingHistory(db, asClient, 'EA')).manageBillingAt).toBe(DEFAULT_BILLING_PAGE)
    expect((await billingHistory(db, OWNER, 'EA')).manageBillingAt).toBe(DEFAULT_BILLING_PAGE)
  })

  it('DESK_BILLING_URL points the link elsewhere', async () => {
    setPauseGateway(stripe)
    await linkBilling(db, OWNER, 'EA', 'sub_EA1')
    process.env.DESK_BILLING_URL = 'https://hub.example/account'
    expect((await billingHistory(db, asClient, 'EA')).manageBillingAt).toBe('https://hub.example/account')
  })

  it('a client not billed through Stripe gets no link and no error', async () => {
    expect((await billingHistory(db, asClient, 'EA')).manageBillingAt).toBeNull()
  })
})

describe('pause emails', () => {
  let db: Db
  let clientId: string
  beforeEach(async () => {
    db = await testDb()
    clientId = (await seedClient(db)).client.id
    await addContact(db, OWNER, 'EA', { name: 'Jordan Lee', email: 'owner@ea.example', role: 'owner' })
    await addContact(db, OWNER, 'EA', { name: 'Casey Park', email: 'member@ea.example' })
    setPauseGateway(stripe)
    await linkBilling(db, OWNER, 'EA', 'sub_EA1')
  })
  afterEach(() => setPauseGateway(undefined))

  it('a pause tells the owner which charge is skipped, when billing restarts, and links the hub', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    await pauseMonth(db, OWNER, 'EA', '2026-12', before)
    const { sent, crm } = mailbox()
    expect(await emailPause(db, crm, clientId, 'paused', '2026-11')).toEqual(['owner@ea.example'])
    expect(sent).toHaveLength(1)
    expect(sent[0]!.subject).toBe('Your retainer is paused for November 2026')
    expect(sent[0]!.html).toContain('Hi Jordan,')
    expect(sent[0]!.html).toContain('The charge on November 15, 2026 is skipped, and billing restarts on January 15, 2027.')
    expect(sent[0]!.html).toContain(`href="${DEFAULT_BILLING_PAGE}"`)
  })

  it('an unpause tells the owner the month is charged again', async () => {
    await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    await unpauseMonth(db, OWNER, 'EA', '2026-11', before)
    const { sent, crm } = mailbox()
    await emailPause(db, crm, clientId, 'unpaused', '2026-11')
    expect(sent.map((e) => e.subject)).toEqual(['Your retainer is back on for November 2026'])
    expect(sent[0]!.html).toContain('That month is charged as usual on November 15, 2026.')
  })
})

describe('pauseEmail', () => {
  it('without Stripe billing, promises no skipped charge and shows no link', () => {
    const e = pauseEmail(
      {
        kind: 'paused',
        month: '2026-11',
        chargeOn: new Date('2026-11-15T12:00:00Z'),
        restartsOn: new Date('2026-12-15T12:00:00Z'),
        billingUrl: null,
        timeZone: 'America/New_York',
      },
      '',
    )
    expect(e.html).toContain('Hi there,')
    expect(e.html).not.toContain('skipped')
    expect(e.html).not.toContain('Manage your subscription')
    expect(e.html).toContain('Your queue and your place are kept.')
  })

  it("shows dates in the client's timezone", () => {
    const e = pauseEmail(
      {
        kind: 'paused',
        month: '2026-12',
        chargeOn: new Date('2026-12-01T03:00:00Z'), // still November 30 in Los Angeles
        restartsOn: null,
        billingUrl: 'https://hub.example/account',
        timeZone: 'America/Los_Angeles',
      },
      'Sam',
    )
    expect(e.html).toContain('The charge on November 30, 2026 is skipped.')
  })
})

describe('pause tools email the owner once', () => {
  let db: Db
  let asClient: Principal
  beforeEach(async () => {
    db = await testDb()
    setDb(db)
    asClient = (await seedClient(db)).asClient
    await addContact(db, OWNER, 'EA', { name: 'Jordan Lee', email: 'owner@ea.example', role: 'owner' })
    setPauseGateway(stripe)
    await linkBilling(db, OWNER, 'EA', 'sub_EA1')
  })
  afterEach(() => setPauseGateway(undefined))

  it('a client pause, a repeat of it, and an unpause send one email each, the repeat none', async () => {
    const { sent, crm } = mailbox()
    const first = await pauseMonth(db, asClient, 'EA', '2026-11', before)
    await notifyPause('request_pause', asClient, { month: '2026-11' }, first, crm)
    const repeat = await pauseMonth(db, asClient, 'EA', '2026-11', before)
    await notifyPause('request_pause', asClient, { month: '2026-11' }, repeat, crm)
    const lifted = await unpauseMonth(db, OWNER, 'EA', '2026-11', before)
    await notifyPause('unpause_month', OWNER, { client: 'EA', month: '2026-11' }, lifted, crm)
    expect(sent.map((e) => [e.to, e.subject])).toEqual([
      ['owner@ea.example', 'Your retainer is paused for November 2026'],
      ['owner@ea.example', 'Your retainer is back on for November 2026'],
    ])
  })

  it('a mail outage never fails the pause', async () => {
    const crm: CrmAdapter = { name: 'down', syncContact: async () => {}, sendEmail: async () => Promise.reject(new Error('smtp down')) }
    const res = await pauseMonth(db, OWNER, 'EA', '2026-11', before)
    await expect(notifyPause('pause_month', OWNER, { client: 'EA', month: '2026-11' }, res, crm)).resolves.toBeUndefined()
  })
})
