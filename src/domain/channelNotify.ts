import { createHash, randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { DbOrTx } from '../db/client'
import { type ChannelKind, channels, contacts } from '../db/schema'
import type { Notice } from './notify'

/**
 * The same notices the client gets by email, posted to the chats linked to
 * the client (Telegram today). Each kind has one sender; a kind without a
 * sender is skipped, so Slack, Discord and Teams plug in by adding theirs.
 * A client linked to its own agent gets notices only there.
 */
/**
 * Who a notice is for. person: a direct message to the recipient (the request's
 * person, or the client owner for team and customer requests); group: the
 * linked group chat, naming the recipient. With no Telegram id on file a
 * person notice falls back to the group.
 */
export type Audience = 'person' | 'group'
export type Recipient = { name: string; telegramId: string | null }
export type NoticeRoute = { audience: Audience; recipient: Recipient | null }
export type NoticeContext = { client: { code: string; name: string }; notice: Notice } & NoticeRoute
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

const escHtml = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)

/** The person, tagged: a Telegram mention when their id is known, else their name. */
export function mentionHtml(r: Recipient) {
  return r.telegramId ? `<a href="tg://user?id=${escHtml(r.telegramId)}">${escHtml(r.name)}</a>` : escHtml(r.name)
}

/**
 * Telegram Bot API sendMessage; throws when Telegram refuses the message. A
 * message to a group names the recipient first; a direct message is sent as is.
 */
export function telegramSender(token: string, fetchFn: typeof fetch = fetch): ChannelSender {
  return async (chatId, text, ctx) => {
    const direct = !!ctx.recipient?.telegramId && chatId === ctx.recipient.telegramId
    const message =
      !direct && ctx.recipient
        ? { text: `${mentionHtml(ctx.recipient)}\n\n${escHtml(text)}`, parse_mode: 'HTML' }
        : { text }
    const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, ...message, link_preview_options: { is_disabled: true } }),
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
  return async (address, text, { client, notice, audience, recipient }) => {
    const body = JSON.stringify({ client, notice, text, audience, recipient })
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
 * Post a notice to the client's linked channels. An agent link gets the route
 * and decides itself; a Telegram person notice goes once, straight to the
 * recipient, instead of to the group. Best effort: a failed post is logged and
 * the others still go. Returns where it was posted.
 */
export async function postToChannels(
  db: DbOrTx,
  client: { id: string; code: string; name: string },
  notice: Notice,
  senders: ChannelSenders,
  route: NoticeRoute = { audience: 'group', recipient: null },
) {
  if (!Object.keys(senders).length) return []
  const all = await db.select().from(channels).where(eq(channels.clientId, client.id))
  const toAgent = all.some((ch) => ch.kind === 'agent')
  const linked = toAgent ? all.filter((ch) => ch.kind === 'agent') : all
  const text = noticeText(notice)
  const ctx: NoticeContext = { client: { code: client.code, name: client.name }, notice, ...route }
  const dm = route.audience === 'person' ? route.recipient?.telegramId : null
  const targets: { kind: ChannelKind; externalId: string }[] = []
  for (const ch of linked) {
    const externalId = ch.kind === 'telegram' && dm ? dm : ch.externalId
    if (!targets.some((t) => t.kind === ch.kind && t.externalId === externalId)) targets.push({ kind: ch.kind, externalId })
  }
  const posted: { kind: ChannelKind; externalId: string }[] = []
  for (const t of targets) {
    const send = senders[t.kind]
    if (!send) continue
    try {
      await send(t.externalId, text, ctx)
      posted.push(t)
    } catch (e) {
      console.error(`channel notice failed (${t.kind})`, e)
    }
  }
  return posted
}

/**
 * The person a request's notices are for: the team member it names, else the
 * client owner (requests for the whole team or for one of the client's customers).
 */
export async function recipientFor(
  db: DbOrTx,
  clientId: string,
  request: { forKind: 'customer' | 'team' | null; forId: string | null },
): Promise<Recipient | null> {
  const people = await db.select().from(contacts).where(eq(contacts.clientId, clientId))
  const named = request.forKind === 'team' && request.forId ? people.find((c) => c.id === request.forId) : undefined
  const who = named ?? people.find((c) => c.role === 'owner')
  return who ? { name: who.name, telegramId: who.telegramId ?? null } : null
}
