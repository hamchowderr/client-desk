import { and, asc, eq, inArray, ne } from 'drizzle-orm'
import type { DbOrTx } from '../db/client'
import {
  type ChannelKind,
  channels,
  clients,
  contacts,
  requests,
  type Client,
  updates,
} from '../db/schema'
import { DeskError, notFound } from './errors'
import { type Principal, assertCanSeeClient, requireAdmin } from './principal'
import { describeRetainer, loadOpenRetainer } from './retainers'
import { formatRequestId } from './refs'

export type NewClient = {
  code: string
  name: string
  company?: string
  timezone?: string
  vaultNote?: string
  notes?: string
}

function assertTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
  } catch {
    throw new DeskError('invalid', `Unknown time zone "${tz}"`)
  }
}

export async function createClient(db: DbOrTx, p: Principal, input: NewClient): Promise<Client> {
  requireAdmin(p)
  const code = input.code.trim().toUpperCase()
  if (!/^[A-Z0-9]{2,6}$/.test(code)) {
    throw new DeskError('invalid', 'Client code must be 2 to 6 letters or digits, e.g. EA')
  }
  if (input.timezone) assertTimeZone(input.timezone)
  const existing = await db.select({ id: clients.id }).from(clients).where(eq(clients.code, code))
  if (existing.length) throw new DeskError('conflict', `Client code ${code} is taken`)
  const [row] = await db
    .insert(clients)
    .values({ ...input, code, timezone: input.timezone ?? 'America/New_York' })
    .returning()
  return row
}

/** Accepts a client id or code. */
export async function resolveClient(db: DbOrTx, p: Principal, ref: string): Promise<Client> {
  const isUuid = /^[0-9a-f-]{36}$/i.test(ref)
  const [row] = await db
    .select()
    .from(clients)
    .where(isUuid ? eq(clients.id, ref) : eq(clients.code, ref.trim().toUpperCase()))
  if (!row) throw notFound('Client')
  assertCanSeeClient(p, row.id)
  return row
}

export async function updateClient(
  db: DbOrTx,
  p: Principal,
  ref: string,
  patch: Partial<Omit<NewClient, 'code'>> & { status?: 'active' | 'past' },
): Promise<Client> {
  requireAdmin(p)
  const client = await resolveClient(db, p, ref)
  if (patch.timezone) assertTimeZone(patch.timezone)
  const [row] = await db.update(clients).set(patch).where(eq(clients.id, client.id)).returning()
  return row
}

export async function addContact(
  db: DbOrTx,
  p: Principal,
  clientRef: string,
  input: { name: string; email?: string; role?: 'owner' | 'member'; telegramId?: string; slackId?: string },
) {
  requireAdmin(p)
  const client = await resolveClient(db, p, clientRef)
  const [row] = await db
    .insert(contacts)
    .values({ ...input, clientId: client.id })
    .returning()
  return row
}

/** Change a person on the client's side, found by name or id; only the fields given change. */
export async function updateContact(
  db: DbOrTx,
  p: Principal,
  clientRef: string,
  contactRef: string,
  patch: { name?: string; email?: string; role?: 'owner' | 'member'; telegramId?: string; slackId?: string },
) {
  requireAdmin(p)
  const client = await resolveClient(db, p, clientRef)
  const all = await db.select().from(contacts).where(eq(contacts.clientId, client.id))
  const ref = contactRef.trim().toLowerCase()
  const found = all.filter((c) => c.id === contactRef || c.name.toLowerCase() === ref)
  if (found.length !== 1) throw notFound(`contact "${contactRef}" at ${client.code}`)
  const [row] = await db.update(contacts).set(patch).where(eq(contacts.id, found[0].id)).returning()
  return row
}

export async function addChannel(
  db: DbOrTx,
  p: Principal,
  clientRef: string,
  input: { kind: ChannelKind; externalId: string },
) {
  requireAdmin(p)
  if (input.kind === 'agent') checkAgentAddress(input.externalId)
  const client = await resolveClient(db, p, clientRef)
  const [row] = await db
    .insert(channels)
    .values({ ...input, clientId: client.id })
    .onConflictDoNothing()
    .returning()
  if (!row) throw new DeskError('conflict', `That ${input.kind} channel is already linked to a client`)
  return row
}

/** An agent address must be HTTPS: notices carry client work and a signed token. */
function checkAgentAddress(address: string) {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    throw new DeskError('invalid', 'An agent address must be a full https:// URL')
  }
  if (url.protocol !== 'https:') throw new DeskError('invalid', 'An agent address must use https://')
}

/** Remove a client's channel link. */
export async function removeChannel(
  db: DbOrTx,
  p: Principal,
  clientRef: string,
  input: { kind: ChannelKind; externalId: string },
) {
  requireAdmin(p)
  const client = await resolveClient(db, p, clientRef)
  const [row] = await db
    .delete(channels)
    .where(and(eq(channels.clientId, client.id), eq(channels.kind, input.kind), eq(channels.externalId, input.externalId)))
    .returning()
  if (!row) throw notFound(`That ${input.kind} channel on ${client.code}`)
  return row
}

/** Which client a message from a channel belongs to. Used by channel agents. */
export async function findClientByChannel(db: DbOrTx, kind: ChannelKind, externalId: string) {
  const [row] = await db
    .select({ client: clients })
    .from(channels)
    .innerJoin(clients, eq(channels.clientId, clients.id))
    .where(and(eq(channels.kind, kind), eq(channels.externalId, externalId)))
  return row?.client ?? null
}

const OPEN_STATUSES = ['new', 'scoping', 'queued', 'active', 'in_review', 'waiting_on_client', 'on_hold'] as const

/** A client with its retainer, active work and queue: the answer to "where are we with X". */
export async function getClientOverview(db: DbOrTx, p: Principal, ref: string, now = new Date()) {
  const client = await resolveClient(db, p, ref)
  const retainer = await loadOpenRetainer(db, client.id)
  const open = await db
    .select()
    .from(requests)
    .where(and(eq(requests.clientId, client.id), inArray(requests.status, [...OPEN_STATUSES])))
    .orderBy(asc(requests.position), asc(requests.receivedAt))
  const summarize = (r: (typeof open)[number]) => ({
    id: formatRequestId(client.code, r.number),
    uuid: r.id,
    title: r.title,
    for: r.forName,
    type: r.type,
    status: r.status,
    sizeDays: r.sizeDays,
    position: r.position,
    startedAt: r.startedAt,
    deliveredAt: r.deliveredAt,
    replyDueAt: r.firstResponseAt ? null : r.replyDueAt,
  })
  const todo = await clientTodo(db, open, summarize)
  const contactRows =
    p.kind === 'admin'
      ? await db.select().from(contacts).where(eq(contacts.clientId, client.id))
      : []
  return {
    client: {
      id: client.id,
      code: client.code,
      name: client.name,
      company: client.company,
      timezone: client.timezone,
      status: client.status,
      ...(p.kind === 'admin' ? { vaultNote: client.vaultNote, notes: client.notes } : {}),
    },
    retainer: retainer ? await describeRetainer(db, retainer, now) : null,
    active: open.filter((r) => r.status === 'active').map(summarize),
    queue: open.filter((r) => r.status === 'queued').map(summarize),
    inReview: open.filter((r) => r.status === 'in_review').map(summarize),
    waitingOnClient: open.filter((r) => r.status === 'waiting_on_client').map(summarize),
    onHold: open
      .filter((r) => r.status === 'on_hold')
      .map((r) => ({ ...summarize(r), ...(p.kind === 'admin' ? { reason: r.holdReason, checkAgainOn: r.checkAgainOn, withCustomer: !!r.heldByCustomer } : {}) })),
    todo,
    intake: open.filter((r) => r.status === 'new' || r.status === 'scoping').map(summarize),
    ...(p.kind === 'admin' ? { contacts: contactRows } : {}),
  }
}

/** The client's approval line on a delivered request (see the app's "Looks good" button). */
export const APPROVAL = 'Looks good, approved.'
const NEXT_MAX = 280

/** First paragraph of an update, short enough to read in a list. */
function firstStep(body: string) {
  const para = body.trim().split(/\n\s*\n/)[0]!.trim()
  return para.length > NEXT_MAX ? `${para.slice(0, NEXT_MAX - 1).trimEnd()}…` : para
}

/**
 * What the client has to do, each with one next step: requests waiting on them
 * (the step is the newest update Chowderr posted for them) and delivered work
 * they haven't approved yet. Everything else is Otaku's move.
 */
async function clientTodo<T extends { id: string; status: string; deliveredAt: Date | null }, S>(
  db: DbOrTx,
  open: T[],
  summarize: (r: T) => S,
) {
  const mine = open.filter((r) => r.status === 'waiting_on_client' || r.status === 'in_review')
  if (!mine.length) return []
  const notes = await db
    .select()
    .from(updates)
    .where(and(inArray(updates.requestId, mine.map((r) => r.id)), eq(updates.visibility, 'client')))
    .orderBy(asc(updates.createdAt))
  const out: Array<S & { next: string }> = []
  for (const r of mine) {
    const timeline = notes.filter((u) => u.requestId === r.id)
    if (r.status === 'in_review') {
      const approved = timeline.some(
        (u) => u.kind === 'client_message' && u.body === APPROVAL && (!r.deliveredAt || u.createdAt >= r.deliveredAt),
      )
      if (!approved) out.push({ ...summarize(r), next: 'Review the delivered work: approve it or ask for changes.' })
      continue
    }
    const ask = timeline.filter((u) => u.kind !== 'client_message' && u.kind !== 'status').at(-1)
    out.push({ ...summarize(r), next: ask ? firstStep(ask.body) : 'Chowderr is waiting on you. Open it to see what is needed.' })
  }
  // Questions first: they block work; reviews after.
  return out.sort((a: any, b: any) => (a.status === b.status ? 0 : a.status === 'waiting_on_client' ? -1 : 1))
}

export async function listClients(db: DbOrTx, p: Principal, opts: { includePast?: boolean } = {}) {
  requireAdmin(p)
  const rows = await db
    .select()
    .from(clients)
    .where(opts.includePast ? undefined : ne(clients.status, 'past'))
    .orderBy(asc(clients.name))
  const out = []
  for (const c of rows) {
    const retainer = await loadOpenRetainer(db, c.id)
    const counts = await db
      .select({ status: requests.status, id: requests.id })
      .from(requests)
      .where(and(eq(requests.clientId, c.id), inArray(requests.status, [...OPEN_STATUSES])))
    const count = (s: string) => counts.filter((r) => r.status === s).length
    out.push({
      code: c.code,
      name: c.name,
      company: c.company,
      status: c.status,
      retainerStatus: retainer?.status ?? null,
      activeLimit: retainer?.activeLimit ?? null,
      active: count('active'),
      queued: count('queued'),
      intake: count('new') + count('scoping'),
      inReview: count('in_review'),
      waitingOnClient: count('waiting_on_client'),
      onHold: count('on_hold'),
    })
  }
  return out
}
