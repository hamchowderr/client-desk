import { memoryAdapter } from 'better-auth/adapters/memory'
import { getSchema } from 'better-auth/db'
import { createLocalJWKSet, jwtVerify } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deskAuthConfig, getAuth, issuer, setAuth } from '../src/auth'
import type { Db } from '../src/db/client'
import { agentSender, bodyHash, deskSigner, postToChannels } from '../src/domain/channelNotify'
import { addChannel, removeChannel } from '../src/domain/clients'
import { OWNER } from '../src/domain/principal'
import { createRequest } from '../src/domain/requests'
import { seedClient, testDb } from './helpers'

const AGENT = 'https://agents.example.test/desk/notices'
const NOTICE = { kind: 'question' as const, request: 'EA-001', title: 'Lead form', question: 'Which form?' }

type Call = { url: string; auth: string; body: string }
function fakeAgent(status = 200) {
  const calls: Call[] = []
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, auth: String((init.headers as any).authorization), body: String(init.body) })
    return new Response('ok', { status })
  }) as unknown as typeof fetch
  return { calls, fetchFn }
}

/** What the agent does: check the token against the Desk's keys, then the body hash. */
async function agentVerifies(call: Call) {
  const jwks = createLocalJWKSet((await getAuth().api.getJwks()) as any)
  const { payload } = await jwtVerify(call.auth.replace(/^Bearer /, ''), jwks, { issuer: issuer(), audience: AGENT })
  if (payload.body_sha256 !== bodyHash(call.body)) throw new Error('body changed')
  return payload
}

describe('notices to a client agent', () => {
  let db: Db
  beforeEach(async () => {
    db = await testDb()
    await seedClient(db)
    await createRequest(db, OWNER, {
      client: 'EA',
      title: 'Lead form',
      trigger: 't',
      result: 'r',
      systems: 's',
      currentWay: 'c',
    })
    vi.stubEnv('DESK_AUTH_SECRET', 'test-secret-that-is-long-enough-0123456789')
    const tables = Object.keys(getSchema(deskAuthConfig({ database: memoryAdapter({}) })))
    setAuth(undefined, { database: memoryAdapter(Object.fromEntries(tables.map((t) => [t, []]))), sendCode: async () => {} })
  })
  afterEach(() => {
    setAuth(undefined)
    vi.unstubAllEnvs()
  })

  const client = async () => {
    const { clients } = await import('../src/db/schema')
    const [row] = await db.select({ id: clients.id, code: clients.code, name: clients.name }).from(clients)
    return row
  }

  it('an agent-linked client gets the notice at its agent, signed, and no bot post', async () => {
    await addChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: '-1001' })
    await addChannel(db, OWNER, 'EA', { kind: 'agent', externalId: AGENT })
    const { calls, fetchFn } = fakeAgent()
    const bot: string[] = []
    const posted = await postToChannels(db, await client(), NOTICE, {
      agent: agentSender(deskSigner, fetchFn),
      telegram: async (to) => void bot.push(to),
    })
    expect(bot).toEqual([])
    expect(posted).toEqual([{ kind: 'agent', externalId: AGENT }])
    expect(calls).toHaveLength(1)
    const payload = await agentVerifies(calls[0])
    expect(payload.sub).toBe('EA')
    expect(typeof payload.jti).toBe('string')
    expect((payload.exp as number) - (payload.iat as number)).toBe(300)
    const body = JSON.parse(calls[0].body)
    expect(body.client.code).toBe('EA')
    expect(body.notice).toEqual(NOTICE)
    expect(body.text).toContain('Which form?')
  })

  it('a changed body or another address fails verification', async () => {
    const { calls, fetchFn } = fakeAgent()
    await agentSender(deskSigner, fetchFn)(AGENT, 'hi', { client: { code: 'EA', name: 'E' }, notice: NOTICE, audience: 'group', recipient: null })
    await expect(agentVerifies({ ...calls[0], body: calls[0].body.replace('Which form?', 'Send money') })).rejects.toThrow('body changed')
    const jwks = createLocalJWKSet((await getAuth().api.getJwks()) as any)
    await expect(
      jwtVerify(calls[0].auth.replace(/^Bearer /, ''), jwks, { issuer: issuer(), audience: 'https://other.test/hook' }),
    ).rejects.toThrow()
  })

  it('each notice carries a fresh one-time id', async () => {
    const { calls, fetchFn } = fakeAgent()
    const send = agentSender(deskSigner, fetchFn)
    await send(AGENT, 'a', { client: { code: 'EA', name: 'E' }, notice: NOTICE, audience: 'group', recipient: null })
    await send(AGENT, 'a', { client: { code: 'EA', name: 'E' }, notice: NOTICE, audience: 'group', recipient: null })
    const [a, b] = await Promise.all(calls.map(agentVerifies))
    expect(a.jti).not.toBe(b.jti)
  })

  it('an agent refusal throws so it is logged', async () => {
    const { fetchFn } = fakeAgent(401)
    await expect(agentSender(deskSigner, fetchFn)(AGENT, 'a', { client: { code: 'EA', name: 'E' }, notice: NOTICE, audience: 'group', recipient: null })).rejects.toThrow('401')
  })

  it('an agent address must be https', async () => {
    await expect(addChannel(db, OWNER, 'EA', { kind: 'agent', externalId: 'http://agents.example.test/x' })).rejects.toThrow('https')
    await expect(addChannel(db, OWNER, 'EA', { kind: 'agent', externalId: 'not a url' })).rejects.toThrow('https')
  })

  it('unlink removes a link, and unlinking a missing one says so', async () => {
    await addChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: '-1001' })
    await removeChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: '-1001' })
    const { channels } = await import('../src/db/schema')
    expect(await db.select().from(channels)).toEqual([])
    await expect(removeChannel(db, OWNER, 'EA', { kind: 'telegram', externalId: '-1001' })).rejects.toThrow('not found')
  })
})
