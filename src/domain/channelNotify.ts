import { createHash, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { DbOrTx } from '../db/client'
import { type ChannelKind, channels } from '../db/schema'
import type { Notice } from './notify'

/**
 * The same notices the client gets by email, posted to the chats linked to
 * the client (Telegram today). Each kind has one sender; a kind without a
 * sender is skipped, so Slack, Discord and Teams plug in by adding theirs.
 * A client linked to its own agent gets notices only there.
 */
export type NoticeContext = { client: { code: string; name: string }; notice: Notice }
export type ChannelSender = (externalId: string, text: string, ctx: NoticeContext) => Promise<void>
export type ChannelSenders = Partial<Record<ChannelKind, ChannelSender>>

/** The notice as a plain chat message. */
export function noticeText(n: Notice): string {
  switch (n.kind) {
    case 'review':
      return [
        `Ready for your review: ${n.title} (${n.request})`,
        n.note.trim(),
        n.deliverableUrl ? `Open it: ${n.deliverableUrl}` : '',
        'If it looks good, say so. If something needs changing, say what.',
      ]
        .filter(Boolean)
        .join('\n\n')
    case 'question':
      return [`A question about ${n.title} (${n.request})`, n.question.trim()].join('\n\n')
    case 'update':
      return [`Update on ${n.title} (${n.request})`, n.body.trim()].join('\n\n')
  }
}

/** Telegram Bot API sendMessage; throws when Telegram refuses the message. */
export function telegramSender(token: string, fetchFn: typeof fetch = fetch): ChannelSender {
  return async (chatId, text) => {
    const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
    })
    const body = (await res.json().catch(() => null)) as { ok?: boolean; description?: string } | null
    if (!res.ok || !body?.ok) throw new Error(`Telegram sendMessage failed: ${res.status} ${body?.description ?? ''}`.trim())
  }
}

/** Signs a JWT with the Desk's own key (published at /auth/jwks). */
export type NoticeSigner = (payload: Record<string, unknown>) => Promise<string>

export const NOTICE_TOKEN_SECONDS = 5 * 60
export const bodyHash = (body: string) => createHash('sha256').update(body).digest('hex')

/**
 * POSTs the notice to the client's agent as JSON. The bearer token is signed
 * by the Desk for that address (aud), names the client (sub), carries the
 * body's sha256 and a one-time id, and expires in 5 minutes, so the agent can
 * check it against the Desk's JWKS with no shared secret.
 */
export function agentSender(sign: NoticeSigner, fetchFn: typeof fetch = fetch): ChannelSender {
  return async (address, text, { client, notice }) => {
    const body = JSON.stringify({ client, notice, text })
    const now = Math.floor(Date.now() / 1000)
    const token = await sign({
      aud: address,
      sub: client.code,
      jti: randomUUID(),
      body_sha256: bodyHash(body),
      iat: now,
      exp: now + NOTICE_TOKEN_SECONDS,
    })
    const res = await fetchFn(address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body,
    })
    if (!res.ok) throw new Error(`Agent notice failed: ${res.status}`)
  }
}

/** The Desk's Better Auth signs notice tokens; loaded lazily so tests need no database. */
export const deskSigner: NoticeSigner = async (payload) => {
  const { getAuth, issuer } = await import('../auth')
  const { token } = await getAuth().api.signJWT({ body: { payload: { ...payload, iss: issuer() } } })
  return token
}

/** Senders for the channels whose bot is configured; agent links always have one. */
export function channelSendersFromEnv(env = process.env, sign: NoticeSigner = deskSigner): ChannelSenders {
  const senders: ChannelSenders = { agent: agentSender(sign) }
  if (env.DESK_TELEGRAM_BOT_TOKEN) senders.telegram = telegramSender(env.DESK_TELEGRAM_BOT_TOKEN)
  return senders
}

/**
 * Post a notice to every channel linked to the client. Best effort: a failed
 * post is logged and the others still go. Returns the channels posted to.
 */
export async function postToChannels(
  db: DbOrTx,
  client: { id: string; code: string; name: string },
  notice: Notice,
  senders: ChannelSenders,
) {
  if (!Object.keys(senders).length) return []
  const all = await db.select().from(channels).where(eq(channels.clientId, client.id))
  const toAgent = all.some((ch) => ch.kind === 'agent')
  const linked = toAgent ? all.filter((ch) => ch.kind === 'agent') : all
  const text = noticeText(notice)
  const ctx: NoticeContext = { client: { code: client.code, name: client.name }, notice }
  const posted: { kind: ChannelKind; externalId: string }[] = []
  for (const ch of linked) {
    const send = senders[ch.kind]
    if (!send) continue
    try {
      await send(ch.externalId, text, ctx)
      posted.push({ kind: ch.kind, externalId: ch.externalId })
    } catch (e) {
      console.error(`channel notice failed (${ch.kind})`, e)
    }
  }
  return posted
}
