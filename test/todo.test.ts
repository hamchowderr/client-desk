import { beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client'
import { APPROVAL, getClientOverview } from '../src/domain/clients'
import { OWNER } from '../src/domain/principal'
import { addUpdate, createRequest, deliverRequest, queueRequest, startRequest, waitOnClient } from '../src/domain/requests'
import { scoped, seedClient, testDb } from './helpers'

let db: Db
beforeEach(async () => {
  db = await testDb()
})

const make = async (title: string) => (await createRequest(db, OWNER, { client: 'EA', title, ...scoped })).id

describe('client to-do', () => {
  it('lists only what needs the client, questions first, each with its next step', async () => {
    const { asClient } = await seedClient(db, { activeLimit: 3 })
    const question = await make('Telegram bot')
    await addUpdate(db, OWNER, question, { body: 'An older note for them.', visibility: 'client' })
    await waitOnClient(db, OWNER, question, 'Your next step: turn on group mode.\n\nDetails follow here.')
    const review = await make('Logins form')
    await queueRequest(db, OWNER, review)
    await startRequest(db, OWNER, review)
    await deliverRequest(db, OWNER, review, { note: 'Done.' })
    const ours = await make('Website fixes')
    await queueRequest(db, OWNER, ours)

    const o = await getClientOverview(db, asClient, 'EA')
    expect(o.todo.map((t) => t.id)).toEqual([question, review])
    expect(o.todo[0]!.next).toBe('Your next step: turn on group mode.')
    expect(o.todo[1]!.next).toMatch(/approve it or ask for changes/)
    expect(o.todo.some((t) => t.id === ours)).toBe(false)
  })

  it('drops a review once the client approves it', async () => {
    const { asClient } = await seedClient(db)
    const r = await make('Logins form')
    await queueRequest(db, OWNER, r)
    await startRequest(db, OWNER, r)
    await deliverRequest(db, OWNER, r, { note: 'Done.' })
    await addUpdate(db, asClient, r, { body: APPROVAL })
    expect((await getClientOverview(db, asClient, 'EA')).todo).toEqual([])
  })

  it('never shows internal notes as a next step', async () => {
    const { asClient } = await seedClient(db)
    const r = await make('Bot')
    await waitOnClient(db, OWNER, r, 'Your next step: send the username.')
    await addUpdate(db, OWNER, r, { body: 'Internal only: check the token.' })
    expect((await getClientOverview(db, asClient, 'EA')).todo[0]!.next).toBe('Your next step: send the username.')
  })
})

describe('an update that asks the client', () => {
  it('is shown to them and moves the request onto their to-do', async () => {
    const { asClient } = await seedClient(db)
    const r = await make('Business facts')
    await queueRequest(db, OWNER, r)
    const u = await addUpdate(db, OWNER, r, { body: 'Your next step: answer the 8 questions.', asksClient: true })
    expect(u.visibility).toBe('client')
    const o = await getClientOverview(db, asClient, 'EA')
    expect(o.waitingOnClient.map((i) => i.id)).toEqual([r])
    expect(o.queue).toEqual([])
    expect(o.todo[0]).toMatchObject({ id: r, next: 'Your next step: answer the 8 questions.' })
  })

  it('leaves a plain client update where it was', async () => {
    const { asClient } = await seedClient(db)
    const r = await make('Website fixes')
    await queueRequest(db, OWNER, r)
    await addUpdate(db, OWNER, r, { body: 'Starting next week.', visibility: 'client' })
    const o = await getClientOverview(db, asClient, 'EA')
    expect(o.queue.map((i) => i.id)).toEqual([r])
    expect(o.todo).toEqual([])
  })
})
