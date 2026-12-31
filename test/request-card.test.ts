import { beforeAll, describe, expect, it, vi } from 'vitest'

// The view runs inside an MCP Apps iframe. Stand in a minimal host so the card
// builder can be imported and its HTML checked without a browser.
vi.mock('@modelcontextprotocol/ext-apps', () => ({
  App: class {},
  applyDocumentTheme: () => undefined,
  applyHostFonts: () => undefined,
  applyHostStyleVariables: () => undefined,
}))

type View = typeof import('../src/apps/views/request')
let requestHtml: View['requestHtml']

beforeAll(async () => {
  ;(globalThis as any).document = {
    getElementById: () => ({ addEventListener: () => undefined, innerHTML: '' }),
    body: { classList: { toggle: () => undefined, add: () => undefined }, style: {} },
  }
  ;({ requestHtml } = await import('../src/apps/views/request'))
})

const req = {
  id: 'KBS-027',
  title: 'Telegram Bot for Vera',
  type: 'build',
  trigger: 'TRIGGER-TEXT',
  result: 'RESULT-TEXT',
  systems: 'SYSTEMS-TEXT',
  currentWay: 'CURRENT-WAY-TEXT',
  links: 'LINKS-TEXT',
  status: 'new',
  sizeDays: 2,
  timeline: [
    { at: '2026-12-12T20:26:12Z', author: 'agent:owner@example.com', kind: 'status', body: 'FIRST-UPDATE' },
    { at: '2026-12-13T05:18:56Z', author: 'agent:owner@example.com', kind: 'note', body: 'SECOND-UPDATE' },
    { at: '2026-12-13T07:33:18Z', author: 'agent:owner@example.com', kind: 'note', body: 'NEWEST-UPDATE' },
  ],
}

describe('client request card', () => {
  it('leads with the newest update and folds the rest', () => {
    const html = requestHtml(req, { admin: false })
    expect(html).toContain('NEWEST-UPDATE')
    for (const hidden of ['TRIGGER-TEXT', 'RESULT-TEXT', 'SYSTEMS-TEXT', 'CURRENT-WAY-TEXT', 'LINKS-TEXT', 'FIRST-UPDATE', 'SECOND-UPDATE'])
      expect(html).not.toContain(hidden)
    expect(html).not.toContain('class="stages"')
    expect(html).toContain('data-act="toggle-details"')
    expect(html).toContain('Earlier updates (2)')
  })

  it('shows the details when asked', () => {
    const html = requestHtml(req, { admin: false, details: true })
    for (const shown of ['TRIGGER-TEXT', 'RESULT-TEXT', 'SYSTEMS-TEXT', 'CURRENT-WAY-TEXT', 'LINKS-TEXT']) expect(html).toContain(shown)
    expect(html).not.toContain('FIRST-UPDATE')
  })

  it('shows earlier updates when asked, without repeating the newest', () => {
    const html = requestHtml(req, { admin: false, allUpdates: true })
    expect(html).toContain('FIRST-UPDATE')
    expect(html).toContain('SECOND-UPDATE')
    expect(html.split('NEWEST-UPDATE').length - 1).toBe(1)
  })

  it('has no earlier-updates button when there is one update', () => {
    const html = requestHtml({ ...req, timeline: req.timeline.slice(-1) }, { admin: false })
    expect(html).toContain('NEWEST-UPDATE')
    expect(html).not.toContain('Earlier updates')
  })
})

describe('admin request card', () => {
  it('still shows every field and the last three updates', () => {
    const html = requestHtml(req, { admin: true })
    for (const shown of ['TRIGGER-TEXT', 'RESULT-TEXT', 'SYSTEMS-TEXT', 'CURRENT-WAY-TEXT', 'LINKS-TEXT', 'FIRST-UPDATE', 'SECOND-UPDATE', 'NEWEST-UPDATE'])
      expect(html).toContain(shown)
    expect(html).toContain('class="stages"')
    expect(html).not.toContain('toggle-details')
  })
})

describe('client instructions', () => {
  it('tell Claude to show one request alone and not restate the card', async () => {
    const skills = (await import('../src/skills.generated')).default as Record<string, string>
    expect(skills['client-agent']).toContain('call `get_my_request` only')
    expect(skills['client-agent']).toContain("Don't restate the card")
  })
})

describe('a request on hold', () => {
  const held = { ...req, status: 'on_hold', hold: { reason: 'WHY-TEXT', since: null, checkAgainOn: '2027-01-15' } }
  it('offers Resume and shows why to the owner only', () => {
    const owner = requestHtml(held, { admin: true })
    expect(owner).toContain('data-act="resume"')
    expect(owner).toContain('WHY-TEXT')
    expect(owner).not.toContain('data-act="hold"')
    const client = requestHtml(held, { admin: false })
    expect(client).toContain('On hold')
    expect(client).not.toMatch(/WHY-TEXT|2027-01-15|data-act="resume"/)
  })
  it('lets the owner hold open work, not finished work', () => {
    expect(requestHtml({ ...req, status: 'queued' }, { admin: true })).toContain('data-act="hold"')
    expect(requestHtml({ ...req, status: 'done' }, { admin: true })).not.toContain('data-act="hold"')
  })
})
