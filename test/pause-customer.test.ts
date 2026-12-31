import { beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client'
import { getClientOverview } from '../src/domain/clients'
import { pauseCustomer, resumeCustomer } from '../src/domain/customerPauses'
import { addCustomer, whoFor } from '../src/domain/customers'
import { digest } from '../src/domain/digest'
import { OWNER, type Principal } from '../src/domain/principal'
import {
  closeRequest,
  createRequest,
  getRequest,
  holdRequest,
  queueRequest,
  reopenRequest,
  resumeRequest,
  scopeRequest,
  setRequestFor,
  startRequest,
} from '../src/domain/requests'
import { allOps } from '../src/mastra/ops'
import { scoped, seedClient, testDb } from './helpers'

let db: Db
let asClient: Awaited<ReturnType<typeof seedClient>>['asClient']
beforeEach(async () => {
  db = await testDb()
  ;({ asClient } = await seedClient(db, { activeLimit: 2 }))
  await addCustomer(db, OWNER, 'EA', { firstName: 'Riley', lastName: 'Grant', company: 'The Tax Office' })
  await addCustomer(db, OWNER, 'EA', { firstName: 'Drew', lastName: 'Ellis', company: 'Benefit Partners Inc' })
})

const make = async (title: string, who = 'Riley') =>
  (await createRequest(db, OWNER, { client: 'EA', title, ...scoped, for: who })).id
const queued = async (title: string, who = 'Riley') => {
  const id = await make(title, who)
  await queueRequest(db, OWNER, id)
  return id
}
const status = async (id: string) => (await getRequest(db, OWNER, id)).status
const queue = async () => (await getClientOverview(db, OWNER, 'EA')).queue.map((r) => r.id)
const pause = (extra = {}) => pauseCustomer(db, OWNER, 'EA', 'The Tax Office', { reason: 'SECRET-REASON', ...extra })
const resume = () => resumeCustomer(db, OWNER, 'EA', 'Riley')

describe('pausing a customer', () => {
  it('holds all their open work and nobody else’s, then brings it back in order', async () => {
    const [started, a, other, b] = [await queued('Started'), await queued('A'), await queued('Other', 'Drew'), await queued('B')]
    const fresh = await make('Fresh')
    const done = await make('Done')
    await closeRequest(db, OWNER, done)
    await startRequest(db, OWNER, started)
    expect((await pause()).held.sort()).toEqual([started, a, b, fresh].sort())
    expect(await queue()).toEqual([other])
    expect(await status(done)).toBe('done')
    expect((await resume()).resumed).toHaveLength(4)
    expect(await queue()).toEqual([started, other, a, b])
    expect(await status(fresh)).toBe('new')
  })

  it('leaves work that was held by itself on hold', async () => {
    const [own, a] = [await queued('Own'), await queued('A')]
    await holdRequest(db, OWNER, own, { reason: 'Its own reason' })
    expect(await pause()).toMatchObject({ held: [a], alreadyHeld: [own] })
    expect(await resume()).toMatchObject({ resumed: [a], stillHeld: [own] })
    expect((await getRequest(db, OWNER, own)) as any).toMatchObject({ status: 'on_hold', hold: { reason: 'Its own reason' } })
    await resumeRequest(db, OWNER, own)
    expect(await queue()).toEqual([a, own])
  })

  it('puts a new request on hold, and still shows the owner a reply is owed', async () => {
    await pause()
    const r = await createRequest(db, asClient, {
      client: 'EA', title: 'New one', ...scoped, systems: 'x', currentWay: 'x', for: 'Riley',
    })
    expect(r.status).toBe('on_hold')
    expect(JSON.stringify([r, await getRequest(db, asClient, r.id)])).not.toContain('SECRET-REASON')
    expect((await digest(db, OWNER)).repliesDue.map((x) => x.id)).toEqual([r.id])
    await resume()
    expect(await status(r.id)).toBe('new')
  })

  it('follows a request that moves to or from the paused customer', async () => {
    const [a, b] = [await queued('A'), await queued('B', 'Drew')]
    await pause()
    await setRequestFor(db, OWNER, a, 'Drew')
    expect(await status(a)).toBe('queued')
    await scopeRequest(db, OWNER, b, { for: 'Riley' })
    expect(await status(b)).toBe('on_hold')
    expect((await resume()).resumed).toEqual([b])
  })

  it('cannot be restarted one request at a time', async () => {
    const [a, done] = [await queued('A'), await make('Done')]
    await closeRequest(db, OWNER, done)
    await pause()
    await expect(resumeRequest(db, OWNER, a)).rejects.toThrow(/Resume the customer first/)
    await expect(reopenRequest(db, OWNER, done, 'More')).rejects.toThrow(/Resume the customer first/)
    expect((await closeRequest(db, OWNER, a)).status).toBe('done')
  })

  it('pausing again changes the reason and date, and the digest reminds that day', async () => {
    const a = await queued('A')
    await pause()
    await pauseCustomer(db, OWNER, 'EA', 'Riley', { reason: 'Other', checkAgainOn: '2099-01-15' })
    expect((await digest(db, OWNER)).checkAgain).toEqual([])
    const due = await digest(db, OWNER, new Date('2099-01-15T18:00:00Z'))
    expect(due.checkAgain).toMatchObject([{ id: a, reason: 'Other', withCustomer: true }])
    expect(await status(a)).toBe('on_hold')
  })

  it('shows who is paused, with the reason for the owner only', async () => {
    await pause()
    const find = async (p: Principal) => (await whoFor(db, p, 'EA')).customers.find((c) => c.paused)
    expect(await find(OWNER)).toMatchObject({ firstName: 'Riley', pauseReason: 'SECRET-REASON' })
    expect(JSON.stringify(await find(asClient))).not.toContain('SECRET-REASON')
    await resume()
    expect(await find(OWNER)).toBeUndefined()
  })

  it('refuses what makes no sense', async () => {
    await expect(resume()).rejects.toThrow(/isn't paused/)
    await expect(pauseCustomer(db, OWNER, 'EA', 'team', { reason: 'x' })).rejects.toThrow(/customers/)
    await expect(pause({ reason: '' })).rejects.toThrow(/why/)
    await expect(pause({ checkAgainOn: '2020-01-01' })).rejects.toThrow(/past/)
    await expect(pauseCustomer(db, asClient, 'EA', 'Riley', { reason: 'x' })).rejects.toThrow()
    const mine = allOps.filter((o) => ['pause_customer', 'resume_customer'].includes(o.id))
    expect(mine.map((o) => o.audience)).toEqual(['admin', 'admin'])
  })
})
