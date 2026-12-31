import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Db } from '../src/db/client'
import { addChannel, getClientOverview } from '../src/domain/clients'
import { digest } from '../src/domain/digest'
import { OWNER } from '../src/domain/principal'
import { weeklyRecap } from '../src/domain/recap'
import {
  addUpdate,
  closeRequest,
  createRequest,
  declineRequest,
  deliverRequest,
  getRequest,
  holdRequest,
  listRequests,
  queueRequest,
  resumeRequest,
  startRequest,
  waitOnClient,
} from '../src/domain/requests'
import { allOps } from '../src/mastra/ops'
import { notifyClient } from '../src/mastra/run'
import { scoped, seedClient, testDb } from './helpers'

let db: Db
beforeEach(async () => {
  db = await testDb()
})

const make = async (title: string) => (await createRequest(db, OWNER, { client: 'EA', title, ...scoped })).id
const queued = async (title: string) => {
  const id = await make(title)
  await queueRequest(db, OWNER, id)
  return id
}
const queue = async () => (await getClientOverview(db, OWNER, 'EA')).queue.map((r) => r.id)
const hold = (id: string, extra = {}) => holdRequest(db, OWNER, id, { reason: 'SECRET-REASON', ...extra })

describe('hold', () => {
  it('takes queued work out of the queue and resumes it at the back', async () => {
    await seedClient(db)
    const [a, b] = [await queued('A'), await queued('B')]
    expect((await hold(a)).status).toBe('on_hold')
    expect(await queue()).toEqual([b])
    expect((await resumeRequest(db, OWNER, a)).status).toBe('queued')
    expect(await queue()).toEqual([b, a])
  })

  it('frees the slot of started work without starting other work, and resumes it at the front', async () => {
    await seedClient(db, { activeLimit: 1 })
    const [a, b, c] = [await queued('A'), await queued('B'), await queued('C')]
    await startRequest(db, OWNER, a)
    await hold(a)
    expect((await getClientOverview(db, OWNER, 'EA')).active).toEqual([])
    await startRequest(db, OWNER, b)
    await resumeRequest(db, OWNER, a)
    expect(await queue()).toEqual([a, c])
  })

  it('puts new, waiting and delivered work back where it was', async () => {
    await seedClient(db)
    const [fresh, waiting, delivered] = [await make('New'), await make('Waiting'), await make('Delivered')]
    await waitOnClient(db, OWNER, waiting, 'Which form?')
    await deliverRequest(db, OWNER, delivered, { note: 'Done.' })
    for (const [id, status] of [[fresh, 'new'], [waiting, 'waiting_on_client'], [delivered, 'in_review']]) {
      await hold(id)
      const back = await resumeRequest(db, OWNER, id)
      expect(back).toMatchObject({ status, position: null })
    }
  })

  it('is not waiting, on the to-do, or overdue', async () => {
    const { asClient } = await seedClient(db)
    const asked = await make('Asked')
    await waitOnClient(db, OWNER, asked, 'Which form?')
    const owed = await createRequest(db, asClient, {
      client: 'EA', title: 'Owed', ...scoped, systems: 'x', currentWay: 'x', for: 'team',
    })
    expect((await digest(db, OWNER)).repliesDue).toHaveLength(1)
    await hold(asked)
    await hold(owed.id)
    const o = await getClientOverview(db, asClient, 'EA')
    expect(o.waitingOnClient).toEqual([])
    expect(o.todo).toEqual([])
    expect(o.onHold).toHaveLength(2)
    const d = await digest(db, OWNER)
    expect(d.repliesDue).toEqual([])
    expect(d.counts).toMatchObject({ waitingOnClients: 0, onHold: 2 })
    expect((await weeklyRecap(db, OWNER, 'EA')).waitingOnYou).toEqual([])
    // A new message from the client is still a reply owed.
    await addUpdate(db, asClient, owed.id, { body: 'Any news?' })
    expect((await digest(db, OWNER)).repliesDue.map((r) => r.id)).toEqual([owed.id])
  })

  it('reminds on the check-again date and resumes nothing', async () => {
    await seedClient(db, { timezone: 'America/Los_Angeles' })
    const a = await queued('A')
    const now = new Date('2027-01-10T20:00:00Z')
    await holdRequest(db, OWNER, a, { reason: 'Later', checkAgainOn: '2027-01-15' }, now)
    // Still the 14th in Los Angeles.
    expect((await digest(db, OWNER, new Date('2027-01-15T06:00:00Z'))).checkAgain).toEqual([])
    const due = await digest(db, OWNER, new Date('2027-01-15T18:00:00Z'))
    expect(due.checkAgain).toMatchObject([{ id: a, reason: 'Later', checkAgainOn: '2027-01-15' }])
    expect((await getRequest(db, OWNER, a)).status).toBe('on_hold')
  })

  it('shows the client it is on hold but never why', async () => {
    const { asClient } = await seedClient(db)
    const a = await queued('A')
    await hold(a, { checkAgainOn: '2099-01-15' })
    const seen = [await getRequest(db, asClient, a), await getClientOverview(db, asClient, 'EA'), await listRequests(db, asClient)]
    expect(seen[0]).toMatchObject({ status: 'on_hold' })
    expect(JSON.stringify(seen)).not.toMatch(/SECRET-REASON|2099-01-15/)
    expect(JSON.stringify(await getRequest(db, OWNER, a))).toMatch(/SECRET-REASON/)
  })

  it('changes the reason of held work and remembers where it came from', async () => {
    await seedClient(db)
    const a = await queued('A')
    await hold(a, { checkAgainOn: '2099-01-15' })
    const again = await holdRequest(db, OWNER, a, { reason: 'Other' })
    expect(again.hold).toMatchObject({ reason: 'Other', checkAgainOn: null, from: 'queued' })
    expect((await getRequest(db, OWNER, a)).timeline.filter((u) => u.body === 'On hold')).toHaveLength(1)
    await resumeRequest(db, OWNER, a)
    expect(await queue()).toEqual([a])
  })

  it('can be closed or declined from hold, and refuses what makes no sense', async () => {
    const { asClient } = await seedClient(db)
    const [a, b, c] = [await make('A'), await make('B'), await make('C')]
    await hold(a)
    await hold(b)
    await expect(queueRequest(db, OWNER, a)).rejects.toThrow(/on hold/)
    await expect(addUpdate(db, OWNER, a, { body: 'Which?', asksClient: true })).rejects.toThrow(/on hold/)
    expect((await closeRequest(db, OWNER, a)).status).toBe('done')
    expect((await declineRequest(db, OWNER, b, 'No')).status).toBe('declined')
    await expect(hold(a)).rejects.toThrow(/done/)
    await expect(resumeRequest(db, OWNER, c)).rejects.toThrow(/resume/)
    await expect(hold(c, { reason: ' ' })).rejects.toThrow(/why/)
    await expect(hold(c, { checkAgainOn: '2027-02-30' })).rejects.toThrow(/real date/)
    await expect(hold(c, { checkAgainOn: '2020-01-01' })).rejects.toThrow(/past/)
    await expect(holdRequest(db, asClient, c, { reason: 'x' })).rejects.toThrow()
  })

  it('messages the client only when asked, and never with the reason', async () => {
    await seedClient(db)
    const a = await make('A')
    await addChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: '-100' })
    const send = vi.fn(async (_id: string, _text: string) => undefined)
    const deps = { db, crm: null, senders: { telegram: send } }
    await notifyClient('hold_request', { request: a, reason: 'SECRET-REASON' }, deps)
    expect(send).not.toHaveBeenCalled()
    await notifyClient('hold_request', { request: a, reason: 'SECRET-REASON', tellClient: 'Paused for now.' }, deps)
    expect(send.mock.calls[0]![1]).toMatch(/Paused for now/)
    expect(send.mock.calls[0]![1]).not.toMatch(/SECRET-REASON/)
  })

  it('is offered to the owner only', () => {
    const mine = allOps.filter((o) => ['hold_request', 'resume_request'].includes(o.id))
    expect(mine.map((o) => o.audience)).toEqual(['admin', 'admin'])
  })
})
