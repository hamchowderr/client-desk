import { beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client'
import { getClientOverview } from '../src/domain/clients'
import { OWNER } from '../src/domain/principal'
import {
  closeRequest,
  createRequest,
  declineRequest,
  deliverRequest,
  getRequest,
  queueRequest,
  startRequest,
  waitOnClient,
} from '../src/domain/requests'
import { scoped, seedClient, testDb } from './helpers'

let db: Db
beforeEach(async () => {
  db = await testDb()
})

const make = async (title: string) => (await createRequest(db, OWNER, { client: 'EA', title, ...scoped })).id

/** Every active slot full, plus one more request queued behind them. */
async function fullClient() {
  const seeded = await seedClient(db, { activeLimit: 1 })
  const busy = await make('Busy')
  await queueRequest(db, OWNER, busy)
  await startRequest(db, OWNER, busy)
  const next = await make('Next in line')
  await queueRequest(db, OWNER, next)
  return { ...seeded, busy, next }
}

describe('owner finishing work while every slot is full', () => {
  it('delivers a request that is waiting on the client, without starting anything else', async () => {
    const { asClient, next } = await fullClient()
    const r = await make('Pocket')
    await waitOnClient(db, OWNER, r, 'Check your first recording.')
    const { delivered, started } = await deliverRequest(db, OWNER, r, { note: 'Done.' })
    expect(delivered.status).toBe('in_review')
    expect(started).toEqual([])
    const o = await getClientOverview(db, asClient, 'EA')
    expect(o.queue.map((i) => i.id)).toEqual([next])
  })

  it.each(['new', 'queued'])('delivers a %s request', async (status) => {
    await fullClient()
    const r = await make('Thing')
    if (status === 'queued') await queueRequest(db, OWNER, r)
    const { delivered } = await deliverRequest(db, OWNER, r, { note: 'Done.' })
    expect(delivered.status).toBe('in_review')
  })

  it('closes a request straight from waiting on the client', async () => {
    await fullClient()
    const r = await make('Pocket')
    await waitOnClient(db, OWNER, r, 'Check your first recording.')
    expect((await closeRequest(db, OWNER, r)).status).toBe('done')
  })

  it('still starts the next request when an active one is delivered', async () => {
    const { busy, next } = await fullClient()
    const { started } = await deliverRequest(db, OWNER, busy, { note: 'Done.' })
    expect(started.map((s: { id: string }) => s.id)).toEqual([next])
  })

  it('refuses to close what is already finished or declined', async () => {
    await fullClient()
    const r = await make('Gone')
    await declineRequest(db, OWNER, r, 'Out of scope')
    await expect(closeRequest(db, OWNER, r)).rejects.toThrow(/declined/)
    const d = await make('Done one')
    await closeRequest(db, OWNER, d)
    await expect(closeRequest(db, OWNER, d)).rejects.toThrow(/done/)
    expect((await getRequest(db, OWNER, d)).status).toBe('done')
  })
})
