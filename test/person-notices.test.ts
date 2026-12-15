import { beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client'
import { agentSender, telegramSender } from '../src/domain/channelNotify'
import { addChannel, addContact, updateContact } from '../src/domain/clients'
import { addCustomer } from '../src/domain/customers'
import { OWNER } from '../src/domain/principal'
import { createRequest } from '../src/domain/requests'
import { notifyClient } from '../src/mastra/run'
import { seedClient, testDb } from './helpers'

const CONTEXT = {
  trigger: 'Someone fills in the website form',
  result: 'The lead is in the CRM and tagged',
  systems: 'WordPress form, HighLevel',
  currentWay: 'Copied by hand',
}

function chat() {
  const sent: { to: string; text: string; audience: string; recipient: unknown }[] = []
  const send = async (to: string, text: string, ctx: any) => void sent.push({ to, text, audience: ctx.audience, recipient: ctx.recipient })
  return { sent, send }
}

describe("notices go to the request's person", () => {
  let db: Db
  beforeEach(async () => {
    db = await testDb()
    await seedClient(db)
    await addContact(db, OWNER, 'EA', { name: 'Jordan Lee', role: 'owner', telegramId: '111' })
    await addContact(db, OWNER, 'EA', { name: 'Sam Rivera', role: 'member', telegramId: '222' })
    await addContact(db, OWNER, 'EA', { name: 'Alex Kim', role: 'member' })
    await addCustomer(db, OWNER, 'EA', { firstName: 'Riley', lastName: 'Grant', company: 'The Tax Office' })
    await addChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: '-1001' })
    await createRequest(db, OWNER, { client: 'EA', title: 'Sam form', for: 'Sam Rivera', ...CONTEXT })
    await createRequest(db, OWNER, { client: 'EA', title: 'Team form', for: 'team', ...CONTEXT })
    await createRequest(db, OWNER, { client: 'EA', title: 'Riley form', for: 'Riley Grant', ...CONTEXT })
    await createRequest(db, OWNER, { client: 'EA', title: 'Alex form', for: 'Alex Kim', ...CONTEXT })
  })

  const deps = (send: any) => ({ db, crm: null, senders: { telegram: send } })

  it("a request for a team member with a Telegram id goes only to them, as a direct message", async () => {
    const { sent, send } = chat()
    await notifyClient('deliver_request', { request: 'EA-001', note: 'Done' }, deps(send))
    expect(sent.map((s) => s.to)).toEqual(['222'])
    expect(sent[0].audience).toBe('person')
    expect(sent[0].recipient).toEqual({ name: 'Sam Rivera', telegramId: '222' })
  })

  it('a request for the whole team or for a customer goes to the client owner directly', async () => {
    const { sent, send } = chat()
    await notifyClient('wait_on_client', { request: 'EA-002', question: 'Which form?' }, deps(send))
    await notifyClient('add_update', { request: 'EA-003', body: 'Halfway', visibility: 'client' }, deps(send))
    expect(sent.map((s) => s.to)).toEqual(['111', '111'])
    expect(sent.every((s) => (s.recipient as any).name === 'Jordan Lee')).toBe(true)
  })

  it('a team notice goes to the group and names the person', async () => {
    const { sent, send } = chat()
    await notifyClient('deliver_request', { request: 'EA-001', note: 'Done', notify: 'team' }, deps(send))
    expect(sent.map((s) => s.to)).toEqual(['-1001'])
    expect(sent[0].audience).toBe('group')
    expect(sent[0].recipient).toEqual({ name: 'Sam Rivera', telegramId: '222' })
  })

  it('with no Telegram id on file the notice still reaches the group', async () => {
    const { sent, send } = chat()
    await notifyClient('add_update', { request: 'EA-004', body: 'Halfway', visibility: 'client' }, deps(send))
    expect(sent.map((s) => s.to)).toEqual(['-1001'])
    expect(sent[0].recipient).toEqual({ name: 'Alex Kim', telegramId: null })
  })

  it('internal notes still go nowhere', async () => {
    const { sent, send } = chat()
    await notifyClient('add_update', { request: 'EA-001', body: 'Internal only' }, deps(send))
    expect(sent).toEqual([])
  })

  it('a Telegram id set later on the contact is used from then on', async () => {
    await updateContact(db, OWNER, 'EA', 'alex kim', { telegramId: '333' })
    const { sent, send } = chat()
    await notifyClient('add_update', { request: 'EA-004', body: 'Halfway', visibility: 'client' }, deps(send))
    expect(sent.map((s) => s.to)).toEqual(['333'])
  })

  it('an unknown contact name is refused', async () => {
    await expect(updateContact(db, OWNER, 'EA', 'Nobody', { telegramId: '9' })).rejects.toThrow('not found')
  })
})

describe('what the person sees', () => {
  const notice = { kind: 'update' as const, request: 'EA-001', title: 'Lead form', body: 'x' }
  const client = { code: 'EA', name: 'Example' }
  const sam = { name: 'Sam <R>', telegramId: '222' }

  function fakeFetch() {
    const calls: any[] = []
    const fn = (async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch
    return { calls, fn }
  }

  it('a direct message is the plain notice', async () => {
    const { calls, fn } = fakeFetch()
    await telegramSender('T', fn)('222', 'Update & more', { client, notice, audience: 'person', recipient: sam })
    expect(calls[0]).toEqual({ chat_id: '222', text: 'Update & more', link_preview_options: { is_disabled: true } })
  })

  it('a group message tags the person first, escaped for HTML', async () => {
    const { calls, fn } = fakeFetch()
    await telegramSender('T', fn)('-1001', 'Update & more', { client, notice, audience: 'group', recipient: sam })
    expect(calls[0].parse_mode).toBe('HTML')
    expect(calls[0].text).toBe('<a href="tg://user?id=222">Sam &lt;R&gt;</a>\n\nUpdate &amp; more')
  })

  it("the client's agent gets the audience and the recipient in the signed body", async () => {
    const bodies: any[] = []
    const fn = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    await agentSender(async () => 'jwt', fn)('https://agent.example/desk/notices', 'hi', { client, notice, audience: 'person', recipient: sam })
    expect(bodies[0]).toMatchObject({ audience: 'person', recipient: sam, text: 'hi' })
  })
})
