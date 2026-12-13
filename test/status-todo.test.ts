import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@modelcontextprotocol/ext-apps', () => ({
  App: class {},
  applyDocumentTheme: () => undefined,
  applyHostFonts: () => undefined,
  applyHostStyleVariables: () => undefined,
}))

const root = { addEventListener: () => undefined, innerHTML: '' }
let renderStatus: typeof import('../src/apps/views/status')['renderStatus']

beforeAll(async () => {
  ;(globalThis as any).document = {
    getElementById: () => root,
    body: { classList: { toggle: () => undefined, add: () => undefined }, style: {} },
  }
  ;({ renderStatus } = await import('../src/apps/views/status'))
})

const item = (id: string, title: string, status: string) => ({
  id, title, status, type: 'build', for: null, sizeDays: 2, position: null, startedAt: null, deliveredAt: null, replyDueAt: null,
})

const overview = () => ({
  client: { code: 'KBS', name: 'KnowBS' },
  retainer: null,
  active: [item('KBS-015', 'Self-Hosted Infisical', 'active'), item('KBS-018', 'KnowBS SOP', 'active')],
  queue: [item('KBS-030', 'Website Fixes', 'queued')],
  inReview: [item('KBS-014', 'Client Logins Form', 'in_review')],
  waitingOnClient: [item('KBS-029', 'Business Facts For Vera', 'waiting_on_client')],
  intake: [item('KBS-009', 'AnyPress Connection', 'new')],
  todo: [
    { ...item('KBS-029', 'Business Facts For Vera', 'waiting_on_client'), next: 'Your next step: answer the 8 questions.' },
    { ...item('KBS-014', 'Client Logins Form', 'in_review'), next: 'Review the delivered work: approve it or ask for changes.' },
  ],
})

describe('client overview', () => {
  it('leads with the to-do and counts the rest in one line', () => {
    renderStatus(overview() as any, { admin: false })
    const html = root.innerHTML
    expect(html).toContain('Your to-do')
    expect(html).toContain('Your next step: answer the 8 questions.')
    expect(html).toContain('data-act="answer" data-id="KBS-029"')
    expect(html).toContain('data-act="show" data-id="KBS-014"')
    expect(html).toContain('4 other requests: Chowderr is on them.')
    expect(html.indexOf('Your to-do')).toBeLessThan(html.indexOf('Self-Hosted Infisical'))
    // A to-do item is not listed twice.
    expect(html.split('Client Logins Form').length - 1).toBe(1)
  })

  it('keeps the old summary when nothing is on the client', () => {
    renderStatus({ ...overview(), todo: [], waitingOnClient: [], inReview: [] } as any, { admin: false })
    expect(root.innerHTML).not.toContain('Your to-do')
    expect(root.innerHTML).toContain('2 in progress')
  })
})
