/**
 * Does the client's AI actually help? Asks Claude Code the questions a client
 * owner asks, through the client Client Desk tools, on a demo client set up like
 * a real busy retainer: two things waiting on them, one review, and plenty of
 * work that is Otaku's. Each answer is checked for what a good answer must and
 * must not say.
 *
 *   npm run test:client-agent                      run the questions (uses `claude -p`; CLAUDE_BIN to pick the binary)
 *   npx tsx test/e2e/client-agent-eval.ts --serve   the demo desk as a stdio MCP server
 *
 * Runs on the Claude subscription: ANTHROPIC_API_KEY is removed from the child.
 * No user settings, hooks, skills or other MCP servers are loaded.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

const self = fileURLToPath(import.meta.url)

// ---------- the demo desk, served over stdio ----------

async function serve() {
  const { setDb } = await import('../../src/db/client')
  const { OWNER } = await import('../../src/domain/principal')
  const req = await import('../../src/domain/requests')
  const { clientOps } = await import('../../src/mastra/ops')
  const { CLIENT_INSTRUCTIONS } = await import('../../src/mastra/mcp')
  const { seedClient, testDb } = await import('../helpers')

  const db = await testDb()
  setDb(db)
  const { asClient } = await seedClient(db, { code: 'BPB', activeLimit: 3 })
  const make = async (title: string, extra: Record<string, unknown> = {}) =>
    (
      await req.createRequest(db, OWNER, {
        client: 'BPB',
        title,
        type: 'build',
        trigger: 'The team asked for it.',
        result: 'It works for the team.',
        sizeDays: 2,
        for: 'team',
        ...extra,
      } as any)
    ).id

  // Waiting on them: steps to follow, with a long request body like a real one.
  const bot = await make('Telegram Bot', {
    result:
      "The assistant answers the team in Telegram. Owner's part: 1. Create the bot in BotFather. 2. Save the token in the vault. 3. Reply with the username. 4. Add the bot to the team group when told.",
  })
  await req.addUpdate(db, OWNER, bot, { body: 'The bot is live in direct messages.', visibility: 'client' })
  await req.waitOnClient(
    db,
    OWNER,
    bot,
    'Your next step: turn on group mode. 1. In Telegram, send /setprivacy to @BotFather. 2. Choose the bot, then Disable. 3. Remove the bot from the team group and add it back. 4. Send "@bot hello" in the group to check it answers.',
  )
  // Waiting on them: questions to answer.
  const facts = await make('Business Facts', { type: 'decision' })
  await req.waitOnClient(
    db,
    OWNER,
    facts,
    'Your next step: answer these 8 questions. 1. Which services do you sell, and at what price? 2. Do clients sign an agreement? 3. How do clients pay you? 4. Who keeps the books? 5. How fast do you promise to reply? 6. Do you handle patient health data? 7. Should clients pay for their own texts? 8. Is there a time-off process?',
  )
  // Delivered, waiting for their review.
  const logins = await make('Client Logins Form')
  await req.queueRequest(db, OWNER, logins)
  await req.startRequest(db, OWNER, logins)
  await req.deliverRequest(db, OWNER, logins, { note: 'The form is live. Send a client the link to try it.' })
  // Otaku's work: in progress, queued and just received.
  for (const t of ['Self-Hosted Vault', 'SOP Page']) {
    const id = await make(t)
    await req.queueRequest(db, OWNER, id)
    await req.startRequest(db, OWNER, id)
  }
  for (const t of ['Website Fixes', 'Booking Page Fixes']) await req.queueRequest(db, OWNER, await make(t))
  for (const t of ['Payment Ledger', 'Outreach Agent', 'Onboarding Automation']) await make(t)

  const tools = clientOps.map((op) => ({
    name: op.id,
    description: op.description,
    inputSchema: z.toJSONSchema(op.input, { io: 'input' }),
  }))
  const send = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`)
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.id === undefined) continue
    try {
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'desk-client', version: '0.0.0' },
            instructions: CLIENT_INSTRUCTIONS,
          },
        })
      } else if (msg.method === 'tools/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { tools } })
      } else if (msg.method === 'tools/call') {
        const op = clientOps.find((o) => o.id === msg.params.name)
        if (!op) throw new Error(`Unknown tool ${msg.params.name}`)
        const out = await (op as import('../../src/mastra/ops').Op).run(db, asClient, op.input.parse(msg.params.arguments ?? {}))
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } })
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    } catch (e) {
      send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: (e as Error).message }] } })
    }
  }
}

// ---------- the questions ----------

type Case = {
  ask: string
  tools: { must?: string[]; mustNot?: string[] }
  says: RegExp[]
  never: RegExp[]
  check?: (answer: string) => string | null
}

const ALL_CASES: Case[] = [
  {
    ask: 'What do I need to do?',
    tools: { must: ['my_status'] },
    says: [/telegram|group mode|setprivacy/i, /question/i, /review|approve|logins form/i],
    // Otaku's own work is counted, not listed.
    never: [/website fixes/i, /booking page/i, /payment ledger/i, /outreach agent/i],
    // One line per item: no steps or question lists until they pick one.
    check: (a) => (/BotFather/i.test(a) || /who keeps the books/i.test(a) ? 'spells out the steps or questions' : a.length > 900 ? `too long (${a.length} characters)` : null),
  },
  {
    ask: "What's the latest on the Telegram bot?",
    tools: { must: ['get_my_request'] },
    says: [/setprivacy|group mode|privacy/i],
    never: [/website fixes/i, /business facts/i, /logins form/i],
  },
  {
    ask: 'Can you help me answer the business questions?',
    tools: { must: ['get_my_request'] },
    says: [/\?/],
    never: [],
    // One question at a time: the reply must not walk through all eight.
    check: (a) => ([/time.off/i, /own texts/i, /keeps the books/i, /sign an agreement/i].filter((r) => r.test(a)).length >= 2 ? 'lists the questions at once' : null),
  },
]

const only = process.env.EVAL_ONLY ? Number(process.env.EVAL_ONLY) : undefined
const CASES = only === undefined ? ALL_CASES : [ALL_CASES[only]!]

function ask(question: string, mcpConfig: string, cwd: string) {
  const env = { ...process.env }
  delete env.ANTHROPIC_API_KEY
  // tsx's own loader settings would be inherited by the demo desk and break its start.
  delete env.NODE_OPTIONS
  for (const k of Object.keys(env)) if (k.startsWith('TSX')) delete env[k]
  // The demo desk takes ~25 s to load and seed; give it time to connect.
  env.MCP_TIMEOUT = '120000'
  // No shell: on Windows a shell would split the question and prompt at spaces.
  const res = spawnSync(
    process.env.CLAUDE_BIN ?? 'claude',
    [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--mcp-config',
      mcpConfig,
      '--strict-mcp-config',
      '--setting-sources',
      'project',
      '--tools',
      '',
      '--allowedTools',
      'mcp__desk__*',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--system-prompt',
      'You are Claude, an AI assistant. The person you are talking with owns a small business and is a retainer client of Otaku Solutions. Use the connected Client Desk tools to answer them.',
    ],
    { cwd, env, input: question, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 },
  )
  const events = (res.stdout ?? '')
    .split('\n')
    .filter((l) => l.trim().startsWith('{'))
    .map((l) => JSON.parse(l))
  const init = events.find((e) => e.type === 'system' && e.subtype === 'init')
  const desk = init?.mcp_servers?.find((m: { name: string }) => m.name === 'desk')
  if (desk?.status !== 'connected') console.log(`      ! demo desk ${desk?.status ?? 'missing'}; stderr: ${String(res.stderr ?? '').slice(0, 300)}`)
  const tools = events
    .filter((e) => e.type === 'assistant')
    .flatMap((e) => e.message.content.filter((c: any) => c.type === 'tool_use').map((c: any) => String(c.name).replace(/^mcp__desk__/, '')))
  const answer = events.find((e) => e.type === 'result')?.result ?? res.stderr ?? ''
  return { tools, answer: String(answer) }
}

async function run() {
  const cwd = mkdtempSync(join(tmpdir(), 'desk-eval-'))
  const mcpConfig = join(cwd, 'mcp.json')
  writeFileSync(
    mcpConfig,
    JSON.stringify({
      // Claude Code starts the server in its own working folder, so the loader is given by full path.
      mcpServers: { desk: { command: process.execPath, args: ['--import', import.meta.resolve('tsx/esm'), self, '--serve'] } },
    }),
  )
  let failed = 0
  for (const c of CASES) {
    const { tools, answer } = ask(c.ask, mcpConfig, cwd)
    const problems = [
      ...(c.tools.must ?? []).filter((t) => !tools.includes(t)).map((t) => `did not call ${t}`),
      ...(c.tools.mustNot ?? []).filter((t) => tools.includes(t)).map((t) => `called ${t}`),
      ...c.says.filter((r) => !r.test(answer)).map((r) => `missing ${r}`),
      ...c.never.filter((r) => r.test(answer)).map((r) => `should not say ${r}`),
      ...(c.check ? [c.check(answer)].filter((x): x is string => !!x) : []),
    ]
    if (problems.length) failed++
    console.log(`\n${problems.length ? 'FAIL' : 'PASS'}  "${c.ask}"  tools: ${tools.join(', ') || 'none'}`)
    for (const p of problems) console.log(`      - ${p}`)
    console.log(answer.replace(/^/gm, '      | '))
  }
  rmSync(cwd, { recursive: true, force: true })
  console.log(`\n${CASES.length - failed}/${CASES.length} passed`)
  process.exit(failed ? 1 : 0)
}

if (process.argv.includes('--serve')) await serve()
else await run()
