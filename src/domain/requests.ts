import { and, asc, desc, eq, inArray, max, min, sql } from 'drizzle-orm'
import type { Db, DbOrTx } from '../db/client'
import { isDolt } from '../db/dolt'
import {
  clients,
  requests,
  retainers,
  updates,
  type Client,
  type Request,
  type RequestStatus,
  type RequestType,
  REQUEST_TYPES,
} from '../db/schema'
import { DeskError, notFound, ruleBroken } from './errors'
import { OWNER, type Principal, assertCanSeeClient, authorOf, requireAdmin } from './principal'
import { formatRequestId, isUuid, parseRequestId } from './refs'
import { resolveClient } from './clients'
import { pausedCustomer, presentFor, resolveFor } from './customers'
import { isPausedAt, listPauses, loadOpenRetainer } from './retainers'
import { dayIn, isDay, replyDueAt } from './time'

export const MIN_SIZE_DAYS = 2
export const MAX_SIZE_DAYS = 5

type Loaded = { request: Request; client: Client }

/** Accepts "EA-012" or a uuid. Client principals only resolve their own requests. */
export async function resolveRequest(db: DbOrTx, p: Principal, ref: string): Promise<Loaded> {
  let row: Loaded | undefined
  if (isUuid(ref)) {
    ;[row] = await db
      .select({ request: requests, client: clients })
      .from(requests)
      .innerJoin(clients, eq(requests.clientId, clients.id))
      .where(eq(requests.id, ref))
  } else {
    const parsed = parseRequestId(ref)
    if (!parsed) throw new DeskError('invalid', `"${ref}" is not a request id like EA-012`)
    ;[row] = await db
      .select({ request: requests, client: clients })
      .from(requests)
      .innerJoin(clients, eq(requests.clientId, clients.id))
      .where(and(eq(clients.code, parsed.code), eq(requests.number, parsed.number)))
  }
  if (!row) throw notFound('Request')
  assertCanSeeClient(p, row.client.id)
  return row
}

export function presentRequest(client: Pick<Client, 'code'>, r: Request) {
  return {
    id: formatRequestId(client.code, r.number),
    uuid: r.id,
    title: r.title,
    type: r.type,
    trigger: r.trigger,
    result: r.result,
    systems: r.systems,
    currentWay: r.currentWay,
    links: r.links,
    for: presentFor(r),
    status: r.status,
    position: r.position,
    sizeDays: r.sizeDays,
    needsCall: r.needsCall,
    source: r.source,
    parentId: r.parentId,
    receivedAt: r.receivedAt,
    replyDueAt: r.replyDueAt,
    firstResponseAt: r.firstResponseAt,
    startedAt: r.startedAt,
    deliveredAt: r.deliveredAt,
    closedAt: r.closedAt,
    deliverableUrl: r.deliverableUrl,
  }
}

/** Why and since when a request is on hold. For the owner only. */
export function holdOf(r: Request) {
  if (r.status !== 'on_hold') return null
  return { reason: r.holdReason, since: r.heldAt, checkAgainOn: r.checkAgainOn, from: r.heldFrom, withCustomer: !!r.heldByCustomer }
}

async function log(
  db: DbOrTx,
  p: Principal,
  requestId: string,
  body: string,
  opts: { kind?: 'note' | 'status' | 'client_message' | 'deliverable'; visibility?: 'internal' | 'client' } = {},
) {
  await db.insert(updates).values({
    requestId,
    author: authorOf(p),
    body,
    kind: opts.kind ?? 'status',
    visibility: opts.visibility ?? 'client',
  })
}

/** Any client-visible move by Chowderr counts as the reply the same-day clock waits for. */
async function markResponded(db: DbOrTx, p: Principal, r: Request, now: Date) {
  if (p.kind === 'admin' && !r.firstResponseAt && r.replyDueAt) {
    await db.update(requests).set({ firstResponseAt: now }).where(eq(requests.id, r.id))
  }
}

const NOT_HELD = { heldFrom: null, heldAt: null, holdReason: null, checkAgainOn: null, heldByCustomer: null, heldPosition: null }

async function setStatus(db: DbOrTx, id: string, patch: Partial<typeof requests.$inferInsert>) {
  const [row] = await db
    .update(requests)
    .set({ ...(patch.status && patch.status !== 'on_hold' ? NOT_HELD : {}), ...patch, updatedAt: new Date() })
    .where(eq(requests.id, id))
    .returning()
  return row
}

function assertStatus(r: Request, allowed: RequestStatus[], action: string) {
  if (!allowed.includes(r.status)) {
    throw new DeskError('conflict', `Can't ${action} a request that is ${r.status.replace(/_/g, ' ')}`)
  }
}

function assertType(type: string | undefined | null): asserts type is RequestType | undefined | null {
  if (type != null && !REQUEST_TYPES.includes(type as RequestType)) {
    throw new DeskError('invalid', `Type must be one of: ${REQUEST_TYPES.join(', ')}`)
  }
}

function assertSize(size: number | undefined | null) {
  if (size != null && (!Number.isInteger(size) || size < MIN_SIZE_DAYS || size > MAX_SIZE_DAYS)) {
    throw ruleBroken(
      `Each request is sized to ${MIN_SIZE_DAYS} to ${MAX_SIZE_DAYS} business days. Split bigger work into several requests.`,
    )
  }
}

/**
 * What a client's request must say before it's sent, so Chowderr can act on it
 * without a round of questions. In plain words, for the client and their Claude.
 */
export const REQUEST_CONTEXT = [
  ['trigger', 'what starts it'],
  ['result', 'what they get back when it works'],
  ['systems', 'which tools, accounts or places it touches'],
  ['currentWay', "how it's done today, or what goes wrong now"],
  ['for', "who it's for: one of their customers, or someone on their team"],
] as const

export function missingContext(input: Partial<Record<(typeof REQUEST_CONTEXT)[number][0], string | null | undefined>>) {
  return REQUEST_CONTEXT.filter(([k]) => !input[k]?.trim()).map(([k, label]) => ({ field: k, label }))
}

export type NewRequest = {
  client: string
  title: string
  type?: RequestType | null
  trigger?: string | null
  result?: string | null
  systems?: string | null
  currentWay?: string | null
  links?: string | null
  /** Who it's for: one of the client's customers, a team member, or "team". */
  for?: string | null
  sizeDays?: number | null
  needsCall?: boolean
  source?: string
  submittedBy?: string
  /** For imports and tests. */
  receivedAt?: Date
}

/**
 * Take in a request. From a client it lands as `new` with the same-day reply clock
 * running; from the owner it can arrive already scoped.
 */
export async function createRequest(db: Db, p: Principal, input: NewRequest) {
  assertType(input.type)
  assertSize(input.sizeDays)
  if (!input.title?.trim()) throw new DeskError('invalid', 'A request needs a title')
  if (p.kind === 'client') {
    const missing = missingContext(input)
    if (missing.length) {
      throw new DeskError('invalid', `Before it's sent, the request needs ${missing.map((m) => m.label).join('; ')}.`)
    }
  }
  const dolt = await isDolt(db)
  return db.transaction(async (tx) => {
    const isUuidRef = /^[0-9a-f-]{36}$/i.test(input.client)
    const q = tx
      .select()
      .from(clients)
      .where(isUuidRef ? eq(clients.id, input.client) : eq(clients.code, input.client.trim().toUpperCase()))
    const [client] = await (dolt ? q : q.for('update'))
    if (client && dolt) await tx.update(clients).set({ claim: sql`gen_random_uuid()` }).where(eq(clients.id, client.id))
    if (!client) throw notFound('Client')
    assertCanSeeClient(p, client.id)
    const receivedAt = input.receivedAt ?? new Date()
    const retainer = await loadOpenRetainer(tx, client.id, receivedAt)
    if (!retainer) throw ruleBroken(`${client.name} has no open retainer, so requests can't be taken`)
    const forWho = input.for?.trim() ? await resolveFor(tx, client, input.for) : null

    const number = client.requestSeq + 1
    await tx.update(clients).set({ requestSeq: number }).where(eq(clients.id, client.id))
    const fromClient = p.kind === 'client'
    const [row] = await tx
      .insert(requests)
      .values({
        clientId: client.id,
        number,
        title: input.title.trim(),
        type: input.type ?? null,
        trigger: input.trigger ?? null,
        result: input.result ?? null,
        systems: input.systems?.trim() || null,
        currentWay: input.currentWay?.trim() || null,
        links: input.links?.trim() || null,
        forKind: forWho?.forKind ?? null,
        forId: forWho?.forId ?? null,
        forName: forWho?.forName ?? null,
        sizeDays: input.sizeDays ?? null,
        needsCall: input.needsCall ?? false,
        source: input.source ?? (fromClient ? 'client' : 'owner'),
        submittedBy: input.submittedBy ?? authorOf(p),
        status: 'new',
        receivedAt,
        replyDueAt: fromClient ? replyDueAt(receivedAt, client.timezone) : null,
      })
      .returning()
    await log(tx, p, row.id, fromClient ? 'Request received' : 'Request logged')
    return { ...presentRequest(client, await matchCustomerPause(tx, p, row, receivedAt)), client: client.code }
  })
}

/** Scope a request: type, trigger, result, size, title, needs-call. */
export async function scopeRequest(
  db: Db,
  p: Principal,
  ref: string,
  patch: Partial<
    Pick<NewRequest, 'title' | 'type' | 'trigger' | 'result' | 'systems' | 'currentWay' | 'links' | 'for' | 'sizeDays' | 'needsCall'>
  >,
  now = new Date(),
) {
  requireAdmin(p)
  assertType(patch.type)
  assertSize(patch.sizeDays)
  const { request: r, client } = await resolveRequest(db, p, ref)
  // Delivered work can still be corrected; finished history (done, declined, split) cannot.
  assertStatus(r, [...OPEN_STATUSES, 'in_review'], 'rescope')
  const { for: forText, ...rest } = patch
  const row = await db.transaction(async (tx) => {
    const next = await setStatus(tx, r.id, {
      ...rest,
      ...(forText?.trim() ? await resolveFor(tx, client, forText) : {}),
      status: r.status === 'new' ? 'scoping' : r.status,
    })
    return forText?.trim() ? matchCustomerPause(tx, p, next, now) : next
  })
  // Work has started, so an edit to active or delivered work goes in its story.
  if (r.status === 'active' || r.status === 'in_review') {
    const changed = (Object.keys(rest) as (keyof typeof rest)[]).filter((k) => rest[k] !== undefined && rest[k] !== r[k])
    if (forText?.trim() && row.forName !== r.forName) changed.push('for' as keyof typeof rest)
    if (changed.length) {
      const renamed = changed.includes('title') ? ` (was "${r.title}")` : ''
      await log(db, p, r.id, `Updated ${changed.join(', ')}${renamed}`)
    }
  }
  await markResponded(db, p, r, now)
  return presentRequest(client, row)
}

/**
 * Say who a request is for. Chowderr or the client can, until it's finished;
 * the change shows in the request's story.
 */
export async function setRequestFor(db: Db, p: Principal, ref: string, text: string) {
  const { request: r, client } = await resolveRequest(db, p, ref)
  assertStatus(r, ['new', 'scoping', 'queued', 'active', 'in_review', 'waiting_on_client', 'on_hold'], "change who it's for on")
  const who = await resolveFor(db, client, text)
  return db.transaction(async (tx) => {
    const row = await setStatus(tx, r.id, who)
    await log(tx, p, r.id, `Now for ${who.forName}`)
    return presentRequest(client, await matchCustomerPause(tx, p, row, new Date()))
  })
}

function missingForQueue(r: Request): string[] {
  const missing: string[] = []
  if (!r.type) missing.push('type')
  if (!r.trigger) missing.push('trigger')
  if (!r.result) missing.push('result')
  if (!r.sizeDays) missing.push('size (2 to 5 days)')
  if (!r.forName) missing.push("who it's for")
  return missing
}

async function nextPosition(db: DbOrTx, clientId: string, front = false) {
  const [row] = await db
    .select({ hi: max(requests.position), lo: min(requests.position) })
    .from(requests)
    .where(and(eq(requests.clientId, clientId), eq(requests.status, 'queued')))
  if (front) return (row?.lo ?? 1) - 1
  return (row?.hi ?? 0) + 1
}

/** Put a scoped request at the back of the client's queue (or the front). */
export async function queueRequest(db: DbOrTx, p: Principal, ref: string, opts: { front?: boolean } = {}, now = new Date()) {
  requireAdmin(p)
  const { request: r, client } = await resolveRequest(db, p, ref)
  assertStatus(r, ['new', 'scoping', 'waiting_on_client'], 'queue')
  const missing = missingForQueue(r)
  if (missing.length) {
    throw ruleBroken(`Every request is typed and scoped before it's queued. Missing: ${missing.join(', ')}`)
  }
  const row = await setStatus(db, r.id, {
    status: 'queued',
    position: await nextPosition(db, client.id, opts.front),
  })
  await markResponded(db, p, r, now)
  await log(db, p, r.id, 'Queued')
  return presentRequest(client, row)
}

/**
 * Start a queued request. Enforces the retainer's active limit inside a
 * transaction that locks (or, on Doltgres, claims) the retainer row, so two
 * starts can't both slip in.
 */
export async function startRequest(db: Db, p: Principal, ref: string, now = new Date()) {
  requireAdmin(p)
  const dolt = await isDolt(db)
  return db.transaction(async (tx) => {
    const { request: r, client } = await resolveRequest(tx, p, ref)
    assertStatus(r, ['queued'], 'start')
    const q = tx
      .select()
      .from(retainers)
      .where(and(eq(retainers.clientId, client.id), sql`${retainers.status} <> 'ended'`))
    const [retainer] = await (dolt ? q : q.for('update'))
    if (retainer && dolt) await tx.update(retainers).set({ claim: sql`gen_random_uuid()` }).where(eq(retainers.id, retainer.id))
    if (!retainer) throw ruleBroken(`${client.name} has no open retainer`)
    if (retainer.status === 'onboarding') {
      throw ruleBroken('A kickoff call starts every retainer. Log the kickoff before starting work.')
    }
    const months = (await listPauses(tx, retainer.id)).map((x) => x.month)
    if (isPausedAt(retainer, months, now)) throw ruleBroken(`${client.name} is paused this month`)
    const [{ n }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(requests)
      .where(and(eq(requests.clientId, client.id), eq(requests.status, 'active')))
    if (n >= retainer.activeLimit) {
      throw ruleBroken(
        `${client.name} already has ${n} active request${n === 1 ? '' : 's'}; their limit is ${retainer.activeLimit}`,
      )
    }
    const row = await setStatus(tx, r.id, { status: 'active', position: null, startedAt: now })
    await markResponded(tx, p, r, now)
    await log(tx, p, r.id, 'Work started')
    return presentRequest(client, row)
  })
}

/** Fill free active slots from the front of the queue. Returns what started. */
export async function startNext(db: Db, p: Principal, clientRef: string, now = new Date()) {
  requireAdmin(p)
  const client = await resolveClient(db, p, clientRef)
  const started = []
  for (;;) {
    const [next] = await db
      .select()
      .from(requests)
      .where(and(eq(requests.clientId, client.id), eq(requests.status, 'queued')))
      .orderBy(asc(requests.position))
      .limit(1)
    if (!next) break
    try {
      started.push(await startRequest(db, p, next.id, now))
    } catch (e) {
      if (e instanceof DeskError && e.code === 'rule') break
      throw e
    }
  }
  return started
}

/** Hand the result back. Frees the slot; optionally starts what's next. */
const OPEN_STATUSES: RequestStatus[] = ['new', 'scoping', 'queued', 'active', 'waiting_on_client', 'on_hold']

export async function deliverRequest(
  db: Db,
  p: Principal,
  ref: string,
  input: { note: string; deliverableUrl?: string; startNext?: boolean },
  now = new Date(),
) {
  requireAdmin(p)
  const { request: r, client } = await resolveRequest(db, p, ref)
  // The owner can hand back finished work from any open status; only an active request frees a slot.
  assertStatus(r, OPEN_STATUSES, 'deliver')
  const wasActive = r.status === 'active'
  const row = await setStatus(db, r.id, {
    status: 'in_review',
    position: null,
    deliveredAt: now,
    deliverableUrl: input.deliverableUrl ?? r.deliverableUrl,
  })
  await log(db, p, r.id, input.deliverableUrl ? `${input.note}\n${input.deliverableUrl}` : input.note, {
    kind: 'deliverable',
  })
  const started = (input.startNext ?? wasActive) ? await startNext(db, p, client.id, now) : []
  return { delivered: presentRequest(client, row), started }
}

/** The client accepted it, or it's otherwise finished. */
export async function closeRequest(db: DbOrTx, p: Principal, ref: string, now = new Date()) {
  requireAdmin(p)
  const { request: r, client } = await resolveRequest(db, p, ref)
  // The owner decides when work is finished, whatever status it is in.
  assertStatus(r, [...OPEN_STATUSES, 'in_review'], 'close')
  const row = await setStatus(db, r.id, { status: 'done', closedAt: now, position: null })
  await log(db, p, r.id, 'Done')
  return presentRequest(client, row)
}

/** The client wants changes to what was delivered: back to the front of the queue. */
export async function reopenRequest(db: DbOrTx, p: Principal, ref: string, reason: string) {
  requireAdmin(p)
  const { request: r, client } = await resolveRequest(db, p, ref)
  assertStatus(r, ['in_review', 'done'], 'reopen')
  await assertCustomerNotPaused(db, r)
  const row = await setStatus(db, r.id, {
    status: 'queued',
    position: await nextPosition(db, client.id, true),
    closedAt: null,
  })
  await log(db, p, r.id, `Reopened: ${reason}`)
  return presentRequest(client, row)
}

/** Blocked on the client. Frees the slot so the queue keeps moving. */
export async function waitOnClient(db: DbOrTx, p: Principal, ref: string, question: string, now = new Date()) {
  requireAdmin(p)
  const { request: r, client } = await resolveRequest(db, p, ref)
  assertStatus(r, ['new', 'scoping', 'queued', 'active'], 'pause on the client for')
  const row = await setStatus(db, r.id, { status: 'waiting_on_client', position: null })
  await markResponded(db, p, r, now)
  await log(db, p, r.id, question, { kind: 'note' })
  return presentRequest(client, row)
}

export function assertCheckAgain(day: string | null, client: Pick<Client, 'timezone'>, now: Date) {
  if (day && !isDay(day)) throw new DeskError('invalid', 'The check-again date must be a real date, e.g. 2027-01-15')
  if (day && day < dayIn(now, client.timezone)) throw new DeskError('invalid', 'The check-again date is in the past')
}

/** Move a request to on hold, or change why it's there. The client sees only that it's on hold. */
export async function putOnHold(
  db: DbOrTx,
  p: Principal,
  r: Request,
  why: { reason: string; checkAgainOn: string | null; customerId?: string },
  now: Date,
) {
  const already = r.status === 'on_hold'
  const row = await setStatus(db, r.id, {
    status: 'on_hold',
    position: null,
    heldFrom: already ? r.heldFrom : r.status,
    heldAt: already ? r.heldAt : now,
    heldPosition: already ? r.heldPosition : r.position,
    holdReason: why.reason,
    checkAgainOn: why.checkAgainOn,
    heldByCustomer: why.customerId ?? null,
  })
  // The client sees it go on hold, so that answers any reply still owed.
  await markResponded(db, p, r, now)
  // The desk writes these itself when a client's own action causes the hold.
  const by = p.kind === 'admin' ? p : OWNER
  if (!already) await log(db, by, r.id, 'On hold')
  const until = why.checkAgainOn ? `\nCheck again on ${why.checkAgainOn}` : ''
  await log(db, by, r.id, `${why.customerId ? `${r.forName} is paused` : 'Hold reason'}: ${why.reason}${until}`, {
    kind: 'note',
    visibility: 'internal',
  })
  return row
}

/** Put a held request back where it was. See resumeRequest for the queue order. */
export async function takeOffHold(db: DbOrTx, p: Principal, r: Request) {
  const from = r.heldFrom ?? 'scoping'
  const status = from === 'active' ? 'queued' : from
  const row = await setStatus(db, r.id, {
    status,
    position: status === 'queued' ? await nextPosition(db, r.clientId, from === 'active') : null,
  })
  await log(db, p, r.id, status === 'queued' ? 'Off hold, back in the queue' : 'Off hold')
  return row
}

/**
 * Keep a request in step with the customer it's for: held while they're paused,
 * and released when it moves from a paused customer to someone else.
 */
async function matchCustomerPause(db: DbOrTx, p: Principal, r: Request, now: Date) {
  let row = r
  if (row.heldByCustomer && row.heldByCustomer !== row.forId) row = await takeOffHold(db, p, row)
  const customer = await pausedCustomer(db, row)
  if (!customer || !([...OPEN_STATUSES, 'in_review'] as string[]).includes(row.status) || row.status === 'on_hold') return row
  return putOnHold(
    db,
    p,
    row,
    { reason: customer.pauseReason ?? '', checkAgainOn: customer.checkAgainOn, customerId: customer.id },
    now,
  )
}

async function assertCustomerNotPaused(db: DbOrTx, r: Request) {
  if (await pausedCustomer(db, r)) throw ruleBroken(`${r.forName} is paused. Resume the customer first.`)
}

/**
 * Stop one request without finishing it. It leaves the queue, frees its slot
 * and remembers where it was. The reason is internal; the client only sees that
 * it's on hold, plus `tellClient` when the owner has something to say. Holding
 * a request that is already on hold changes its reason and date.
 */
export async function holdRequest(
  db: Db,
  p: Principal,
  ref: string,
  input: { reason: string; checkAgainOn?: string | null; tellClient?: string },
  now = new Date(),
) {
  requireAdmin(p)
  const reason = input.reason?.trim()
  if (!reason) throw new DeskError('invalid', 'Say why it goes on hold')
  const day = input.checkAgainOn?.trim() || null
  return db.transaction(async (tx) => {
    const { request: r, client } = await resolveRequest(tx, p, ref)
    assertStatus(r, [...OPEN_STATUSES, 'in_review'], 'hold')
    assertCheckAgain(day, client, now)
    const row = await putOnHold(tx, p, r, { reason, checkAgainOn: day }, now)
    if (input.tellClient?.trim()) await log(tx, p, r.id, input.tellClient.trim(), { kind: 'note' })
    return { ...presentRequest(client, row), hold: holdOf(row) }
  })
}

/**
 * Take a request off hold, back to where it was. Queued work goes to the back of
 * the queue; work that had started goes to the front, since its slot may be taken.
 */
export async function resumeRequest(db: Db, p: Principal, ref: string) {
  requireAdmin(p)
  return db.transaction(async (tx) => {
    const { request: r, client } = await resolveRequest(tx, p, ref)
    assertStatus(r, ['on_hold'], 'resume')
    await assertCustomerNotPaused(tx, r)
    return presentRequest(client, await takeOffHold(tx, p, r))
  })
}

export async function declineRequest(db: DbOrTx, p: Principal, ref: string, reason: string, now = new Date()) {
  requireAdmin(p)
  const { request: r, client } = await resolveRequest(db, p, ref)
  assertStatus(r, ['new', 'scoping', 'queued', 'waiting_on_client', 'on_hold'], 'decline')
  const row = await setStatus(db, r.id, { status: 'declined', position: null, closedAt: now })
  await markResponded(db, p, r, now)
  await log(db, p, r.id, `Declined: ${reason}`)
  return presentRequest(client, row)
}

/**
 * "Bigger work is split into requests that queue behind each other."
 * The parent is closed as `split`; parts take its place in the queue, in order.
 */
export async function splitRequest(
  db: Db,
  p: Principal,
  ref: string,
  parts: Array<{ title: string; sizeDays: number; trigger?: string; result?: string; type?: RequestType }>,
  now = new Date(),
) {
  requireAdmin(p)
  if (parts.length < 2) throw new DeskError('invalid', 'Split into at least two parts')
  parts.forEach((x) => {
    assertType(x.type)
    assertSize(x.sizeDays)
  })
  const dolt = await isDolt(db)
  return db.transaction(async (tx) => {
    const { request: parent, client } = await resolveRequest(tx, p, ref)
    assertStatus(parent, ['new', 'scoping', 'queued', 'waiting_on_client'], 'split')
    const q = tx.select().from(clients).where(eq(clients.id, client.id))
    const [locked] = await (dolt ? q : q.for('update'))
    if (dolt) await tx.update(clients).set({ claim: sql`gen_random_uuid()` }).where(eq(clients.id, client.id))
    let seq = locked.requestSeq
    let pos = parent.status === 'queued' && parent.position != null ? parent.position : await nextPosition(tx, client.id)
    if (parent.status === 'queued') {
      // Make room right where the parent sat.
      await tx
        .update(requests)
        .set({ position: sql`${requests.position} + ${parts.length}` })
        .where(
          and(
            eq(requests.clientId, client.id),
            eq(requests.status, 'queued'),
            sql`${requests.position} > ${parent.position}`,
          ),
        )
    }
    const created = []
    for (const part of parts) {
      seq++
      const type = part.type ?? parent.type
      const trigger = part.trigger ?? parent.trigger
      const result = part.result ?? parent.result
      const ready = Boolean(type && trigger && result && parent.forName)
      const [row] = await tx
        .insert(requests)
        .values({
          clientId: client.id,
          number: seq,
          title: part.title,
          type,
          trigger,
          result,
          sizeDays: part.sizeDays,
          systems: parent.systems,
          currentWay: parent.currentWay,
          links: parent.links,
          forKind: parent.forKind,
          forId: parent.forId,
          forName: parent.forName,
          parentId: parent.id,
          source: parent.source,
          submittedBy: parent.submittedBy,
          receivedAt: parent.receivedAt,
          status: ready ? 'queued' : 'scoping',
          position: ready ? pos++ : null,
        })
        .returning()
      await tx.insert(updates).values({
        requestId: row.id,
        author: authorOf(p),
        kind: 'status',
        visibility: 'client',
        body: `Split from ${formatRequestId(client.code, parent.number)}`,
      })
      created.push(presentRequest(client, row))
    }
    await tx.update(clients).set({ requestSeq: seq }).where(eq(clients.id, client.id))
    await setStatus(tx, parent.id, { status: 'split', position: null, closedAt: now })
    await markResponded(tx, p, parent, now)
    await tx.insert(updates).values({
      requestId: parent.id,
      author: authorOf(p),
      kind: 'status',
      visibility: 'client',
      body: `Split into ${created.map((c) => c.id).join(', ')}`,
    })
    return { parent: formatRequestId(client.code, parent.number), parts: created }
  })
}

/** Set the client's queue order. `order` must name every queued request. */
export async function reorderQueue(db: Db, p: Principal, clientRef: string, order: string[]) {
  requireAdmin(p)
  return db.transaction(async (tx) => {
    const resolved = await Promise.all(order.map((ref) => resolveRequest(tx, p, ref)))
    const clientIds = new Set(resolved.map((x) => x.client.id))
    if (clientIds.size !== 1) throw new DeskError('invalid', 'All requests must belong to one client')
    const client = await resolveClient(tx, p, clientRef)
    if (resolved[0].client.id !== client.id) {
      throw new DeskError('invalid', 'Those requests belong to a different client')
    }
    const queued = await tx
      .select({ id: requests.id })
      .from(requests)
      .where(and(eq(requests.clientId, client.id), eq(requests.status, 'queued')))
    const want = new Set(resolved.map((x) => x.request.id))
    if (queued.length !== want.size || queued.some((q) => !want.has(q.id))) {
      throw new DeskError('invalid', 'List every queued request for this client, once each')
    }
    for (const [i, x] of resolved.entries()) {
      await tx.update(requests).set({ position: i + 1 }).where(eq(requests.id, x.request.id))
    }
    return resolved.map((x, i) => ({ id: formatRequestId(client.code, x.request.number), position: i + 1 }))
  })
}

/**
 * Add to a request's timeline. From a client it's a client message; from the
 * owner it's internal unless marked for the client.
 */
export async function addUpdate(
  db: DbOrTx,
  p: Principal,
  ref: string,
  input: { body: string; visibility?: 'internal' | 'client'; asksClient?: boolean },
  now = new Date(),
) {
  if (!input.body?.trim()) throw new DeskError('invalid', 'Update is empty')
  const { request: r, client } = await resolveRequest(db, p, ref)
  const fromClient = p.kind === 'client'
  // An update that asks the client to do something is for them, and puts the
  // request on their to-do: it waits on them until they reply.
  const asks = !fromClient && !!input.asksClient
  if (asks && r.status === 'on_hold') {
    throw new DeskError('conflict', "Can't ask the client for something on a request that is on hold. Resume it first.")
  }
  const visibility = fromClient || asks ? 'client' : (input.visibility ?? 'internal')
  if (asks && ['new', 'scoping', 'queued', 'active'].includes(r.status)) {
    await setStatus(db, r.id, { status: 'waiting_on_client', position: null })
  }
  const [row] = await db
    .insert(updates)
    .values({
      requestId: r.id,
      author: authorOf(p),
      kind: fromClient ? 'client_message' : 'note',
      body: input.body.trim(),
      visibility,
      createdAt: now,
    })
    .returning()
  if (fromClient && r.firstResponseAt) {
    // A new message from the client restarts the reply clock.
    await db
      .update(requests)
      .set({ firstResponseAt: null, replyDueAt: replyDueAt(now, client.timezone), updatedAt: now })
      .where(eq(requests.id, r.id))
  } else if (!fromClient && visibility === 'client') {
    await markResponded(db, p, r, now)
  }
  return row
}

/** A request with its timeline; clients only see the client-visible part. */
export async function getRequest(db: DbOrTx, p: Principal, ref: string) {
  const { request: r, client } = await resolveRequest(db, p, ref)
  const timeline = await db
    .select()
    .from(updates)
    .where(
      p.kind === 'client'
        ? and(eq(updates.requestId, r.id), eq(updates.visibility, 'client'))
        : eq(updates.requestId, r.id),
    )
    .orderBy(asc(updates.createdAt))
  return {
    ...presentRequest(client, r),
    client: client.code,
    ...(p.kind === 'admin' && r.status === 'on_hold' ? { hold: holdOf(r) } : {}),
    timeline: timeline.map((u) => ({
      at: u.createdAt,
      author: u.author,
      kind: u.kind,
      body: u.body,
      ...(p.kind === 'admin' ? { visibility: u.visibility } : {}),
    })),
  }
}

export async function listRequests(
  db: DbOrTx,
  p: Principal,
  filter: { client?: string; status?: RequestStatus[]; for?: string; limit?: number } = {},
) {
  const conds = []
  if (p.kind === 'client') conds.push(eq(requests.clientId, p.clientId))
  if (filter.client) {
    const c = await resolveClient(db, p, filter.client)
    conds.push(eq(requests.clientId, c.id))
  }
  if (filter.status?.length) conds.push(inArray(requests.status, filter.status))
  if (filter.for?.trim()) conds.push(sql`lower(${requests.forName}) like ${`%${filter.for.trim().toLowerCase()}%`}`)
  const rows = await db
    .select({ request: requests, client: clients })
    .from(requests)
    .innerJoin(clients, eq(requests.clientId, clients.id))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(requests.receivedAt))
    .limit(Math.min(filter.limit ?? 100, 500))
  return rows.map((x) => ({
    ...presentRequest(x.client, x.request),
    client: x.client.code,
    ...(p.kind === 'admin' && x.request.status === 'on_hold' ? { hold: holdOf(x.request) } : {}),
  }))
}
