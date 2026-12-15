import { beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db/client'
import { channelSendersFromEnv, noticeText, postToChannels, telegramSender } from '../src/domain/channelNotify'
import { addChannel, addContact } from '../src/domain/clients'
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

const CTX = {
  client: { code: 'EA', name: 'Example' },
  notice: { kind: 'update' as const, request: 'EA-001', title: 'Lead form', body: 'x' },
  audience: 'group' as const,
  recipient: null,
}

function chat() {
  const sent: { to: string; text: string }[] = []
  const send = async (to: string, text: string) => void sent.push({ to, text })
  return { sent, send }
}

describe('notices in linked channels', () => {
  let db: Db
  beforeEach(async () => {
    db = await testDb()
    await seedClient(db)
    await createRequest(db, OWNER, { client: 'EA', title: 'Lead form', ...CONTEXT })
  })

  it('a question for the client goes to its linked Telegram chat', async () => {
    await addChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: '-1001' })
    const { sent, send } = chat()
    await notifyClient('wait_on_client', { request: 'EA-001', question: 'Which form?' }, { db, crm: null, senders: { telegram: send } })
    expect(sent).toEqual([{ to: '-1001', text: 'A question about Lead form (EA-001)\n\nWhich form?' }])
  })

  it('client-visible updates and deliveries are posted; internal notes are not', async () => {
    await addChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: '-1001' })
    const { sent, send } = chat()
    const deps = { db, crm: null, senders: { telegram: send } }
    await notifyClient('add_update', { request: 'EA-001', body: 'Internal only' }, deps)
    await notifyClient('add_update', { request: 'EA-001', body: 'Halfway there', visibility: 'client' }, deps)
    await notifyClient('deliver_request', { request: 'EA-001', note: 'Done' }, deps)
    expect(sent.map((s) => s.text.split('\n')[0])).toEqual(['Update on Lead form (EA-001)', 'Ready for your review: Lead form (EA-001)'])
  })

  it('a client with no linked chat, or a kind with no bot, gets no post', async () => {
    await addChannel(db, OWNER, 'EA', { kind: 'slack', externalId: 'T1:C1' })
    const { sent, send } = chat()
    await notifyClient('wait_on_client', { request: 'EA-001', question: 'Q?' }, { db, crm: null, senders: { telegram: send } })
    expect(sent).toEqual([])
  })

  it('a failing chat does not stop the other chats or throw', async () => {
    await addChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: 'bad' })
    await addChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: 'good' })
    const sent: string[] = []
    const send = async (to: string) => {
      if (to === 'bad') throw new Error('chat not found')
      sent.push(to)
    }
    const { client } = await seedClientId(db)
    const posted = await postToChannels(db, client, { kind: 'update', request: 'EA-001', title: 'Lead form', body: 'x' }, { telegram: send })
    expect(sent).toEqual(['good'])
    expect(posted.map((p) => p.externalId)).toEqual(['good'])
    await expect(
      notifyClient('wait_on_client', { request: 'EA-001', question: 'Q?' }, { db, crm: null, senders: { telegram: send } }),
    ).resolves.toBeUndefined()
  })

  it('a mail failure does not stop the chat post', async () => {
    await addChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: '-1001' })
    const { sent, send } = chat()
    await addContact(db, OWNER, 'EA', { name: 'Jordan Lee', email: 'owner@ea.example', role: 'owner' })
    let tried = 0
    const crm = {
      name: 'broken',
      syncContact: async () => {},
      sendEmail: async () => {
        tried++
        throw new Error('smtp down')
      },
    }
    await notifyClient('wait_on_client', { request: 'EA-001', question: 'Q?' }, { db, crm, senders: { telegram: send } })
    expect(tried).toBe(1)
    expect(sent).toHaveLength(1)
  })
})

async function seedClientId(db: Db) {
  const { clients } = await import('../src/db/schema')
  const [row] = await db.select({ id: clients.id, code: clients.code, name: clients.name }).from(clients)
  return { client: row }
}

describe('telegram sender', () => {
  it('posts sendMessage with the chat id and text, without link previews', async () => {
    const calls: { url: string; body: any }[] = []
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch
    await telegramSender('TOKEN', fake)('-1001', 'hello', CTX)
    expect(calls).toEqual([
      {
        url: 'https://api.telegram.org/botTOKEN/sendMessage',
        body: { chat_id: '-1001', text: 'hello', link_preview_options: { is_disabled: true } },
      },
    ])
  })

  it('throws when Telegram refuses the message', async () => {
    const fake = (async () =>
      new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }), { status: 400 })) as unknown as typeof fetch
    await expect(telegramSender('TOKEN', fake)('x', 'hi', CTX)).rejects.toThrow('chat not found')
  })

  it('no bot token means no Telegram sender; agent links always have one', () => {
    expect(Object.keys(channelSendersFromEnv({}))).toEqual(['agent'])
    expect(Object.keys(channelSendersFromEnv({ DESK_TELEGRAM_BOT_TOKEN: 't' }))).toEqual(['agent', 'telegram'])
  })

  it('a delivery message carries the note and the link', () => {
    const text = noticeText({ kind: 'review', request: 'EA-001', title: 'Lead form', note: 'All set', deliverableUrl: 'https://x.test' })
    expect(text).toContain('All set')
    expect(text).toContain('Open it: https://x.test')
  })
})
