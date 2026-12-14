import { eq } from 'drizzle-orm'
import type { DbOrTx } from '../db/client'
import { type ChannelKind, channels } from '../db/schema'
import type { Notice } from './notify'

/**
 * The same notices the client gets by email, posted to the chats linked to
 * the client (Telegram today). Each kind has one sender; a kind without a
 * sender is skipped, so Slack, Discord and Teams plug in by adding theirs.
 */
export type ChannelSender = (externalId: string, text: string) => Promise<void>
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

/** Senders for the channels whose bot is configured. */
export function channelSendersFromEnv(env = process.env): ChannelSenders {
  const senders: ChannelSenders = {}
  if (env.DESK_TELEGRAM_BOT_TOKEN) senders.telegram = telegramSender(env.DESK_TELEGRAM_BOT_TOKEN)
  return senders
}

/**
 * Post a notice to every channel linked to the client. Best effort: a failed
 * post is logged and the others still go. Returns the channels posted to.
 */
export async function postToChannels(db: DbOrTx, clientId: string, notice: Notice, senders: ChannelSenders) {
  if (!Object.keys(senders).length) return []
  const linked = await db.select().from(channels).where(eq(channels.clientId, clientId))
  const text = noticeText(notice)
  const posted: { kind: ChannelKind; externalId: string }[] = []
  for (const ch of linked) {
    const send = senders[ch.kind]
    if (!send) continue
    try {
      await send(ch.externalId, text)
      posted.push({ kind: ch.kind, externalId: ch.externalId })
    } catch (e) {
      console.error(`channel notice failed (${ch.kind})`, e)
    }
  }
  return posted
}
