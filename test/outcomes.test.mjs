import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import {
  calibrate,
  dueCheckpoints,
  issueId,
  LocalStore,
  listReports,
  matchPage,
  mergeLedger,
  observe,
  rankIssues,
  renderReport,
  runReport,
  runScheduledJob,
  scheduleFiles,
  toCsv,
  verdict,
  yearAdjust,
} from '../dist/index.js'

/* ----------------------------- fixtures ---------------------------- */

const words = (n) => Array.from({ length: n }, (_, i) => `term${i}`).join(' ')
const state = { guideDescription: false, webhook: [], webhookStatus: 200 }
let server, base, store, dir
const page = (title, description, head = '') =>
  `<!doctype html><html lang="en"><head><title>${title}</title>${description ? `<meta name="description" content="A plain description of ${title} that runs long enough to be a useful search snippet for readers.">` : ''}<link rel="canonical" href="${base}${head}"></head><body><h1>${title}</h1><p>${words(220)}</p><a href="/pricing">Pricing</a><a href="/guide">Guide</a><a href="/demo">Demo</a></body></html>`

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    if (req.method === 'POST' && path === '/hook') {
      let body = ''
      req.on('data', (c) => {
        body += c
      })
      req.on('end', () => {
        state.webhook.push(JSON.parse(body))
        res.writeHead(state.webhookStatus)
        res.end()
      })
      return
    }
    const html = (body) => {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(body)
    }
    if (path === '/robots.txt')
      return res.end(`User-agent: *\nAllow: /\n\nSitemap: ${base}/sitemap.xml`)
    if (path === '/sitemap.xml') {
      res.setHeader('Content-Type', 'application/xml')
      return res.end(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['/', '/pricing', '/guide', '/demo'].map((p) => `<url><loc>${base}${p}</loc></url>`).join('')}</urlset>`,
      )
    }
    if (path === '/') return html(page('Acme pipeline reporting', true, '/'))
    if (path === '/pricing')
      return html(page('Acme pricing plans', true, '/pricing'))
    if (path === '/demo') return html(page('Book an Acme demo', true, '/demo'))
    if (path === '/guide')
      return html(page('Acme setup guide', state.guideDescription, '/guide'))
    res.writeHead(404)
    res.end('nope')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
  dir = await mkdtemp(join(tmpdir(), 'gwg-outcomes-'))
  store = new LocalStore(dir)
  await store.putProject({ name: 'acme', url: `${base}/` })
  await store.putProject({
    name: 'acmegsc',
    url: `${base}/`,
    searchConsoleSite: `${base}/`,
  })
})
after(async () => {
  server.close()
  await rm(dir, { recursive: true, force: true })
})

// Search Console fixture. Page clicks per 28 days; after 2026-11-01 the
// pricing page doubles. Windows a year earlier return rows only when
// gsc.lastYear is true.
const gsc = { lastYear: false, fail: false, inspect: {} }
const PAGES = { '/': [400, 8000], '/pricing': [100, 2000], '/guide': [10, 900] }
function searchRows(body) {
  if (gsc.fail) return null
  const span =
    (Date.parse(body.endDate) - Date.parse(body.startDate)) / 86400000 + 1
  const lastYear = body.endDate < '2026-06-01'
  if (lastYear && !gsc.lastYear) return []
  const out = []
  for (const [path, [c, i]] of Object.entries(PAGES)) {
    const boost = path === '/pricing' && body.startDate >= '2026-11-02' ? 2 : 1
    const clicks = Math.round(((c * span) / 28) * boost)
    const impressions = Math.round((i * span) / 28)
    const keys = body.dimensions.map((d) =>
      d === 'page'
        ? `${base}${path}`
        : d === 'query'
          ? `q ${path}`
          : d === 'date'
            ? body.startDate
            : 'x',
    )
    out.push({
      keys,
      clicks,
      impressions,
      ctr: clicks / impressions,
      position: 5,
    })
  }
  if (body.dimensions[0] === 'date') {
    const t = out.reduce(
      (a, r) => ({
        clicks: a.clicks + r.clicks,
        impressions: a.impressions + r.impressions,
      }),
      { clicks: 0, impressions: 0 },
    )
    return Array.from({ length: span }, (_, i) => {
      const portion = (n) => Math.floor(n / span) + (i < n % span ? 1 : 0)
      const clicks = portion(t.clicks),
        impressions = portion(t.impressions)
      return {
        keys: [
          new Date(Date.parse(body.startDate) + 86400000 * i)
            .toISOString()
            .slice(0, 10),
        ],
        clicks,
        impressions,
        ctr: clicks / impressions,
        position: 5,
      }
    })
  }
  return out
}
async function googleFetch(url, init) {
  const u = String(url)
  const body = init?.body ? JSON.parse(init.body) : {}
  if (u.includes('/searchAnalytics/query')) {
    const rows = searchRows(body)
    if (!rows)
      return new Response('{"error":{"message":"denied"}}', { status: 403 })
    return new Response(
      JSON.stringify({
        rows: rows.slice(
          body.startRow ?? 0,
          (body.startRow ?? 0) + body.rowLimit,
        ),
      }),
    )
  }
  if (u.includes('urlInspection')) {
    const path = new URL(body.inspectionUrl).pathname
    const verdictValue = gsc.inspect[path] ?? 'PASS'
    return new Response(
      JSON.stringify({
        inspectionResult: {
          indexStatusResult: {
            verdict: verdictValue,
            lastCrawlTime: '2026-11-09T06:00:00Z',
            coverageState:
              verdictValue === 'PASS'
                ? 'Submitted and indexed'
                : 'Crawled - currently not indexed',
          },
        },
      }),
    )
  }
  return new Response('{}', { status: 404 })
}
const ctx = (now) => ({
  network: { allowPrivate: true },
  google: { accessToken: 't', fetch: googleFetch },
  store,
  now: new Date(`${now}T12:00:00Z`),
})

/* ---------------------------- pure logic --------------------------- */

const mk = (over) => ({
  id: over.id,
  project: 'p',
  source: 'site.seo-audit',
  code: 'not-indexed',
  family: 'index-status',
  severity: 'review',
  url: 'https://ex.com/',
  urls: ['https://ex.com/'],
  evidence: { observation: 'obs', metrics: {} },
  change: 'change',
  verification: 'verify',
  deterministic: true,
  status: 'open',
  firstSeen: '2026-11-01T00:00:00.000Z',
  lastSeen: '2026-11-01T00:00:00.000Z',
  history: [],
  checkpoints: [],
  ...over,
})
const traffic = (clicks, impressions) => ({
  clicks,
  impressions,
  startDate: '2026-11-01',
  endDate: '2026-11-28',
})

test('catalog lists the fix-first reports', () => {
  const ids = listReports().map((r) => r.id)
  for (const id of [
    'project.profile',
    'project.baseline',
    'issues.sync',
    'issues.list',
    'issues.update',
    'issues.next',
    'issues.outcomes',
    'reporting.progress',
  ])
    assert.ok(ids.includes(id), id)
})

test('issueId is stable and depends on source, code and URL', () => {
  const a = issueId('site.seo-audit', 'audit-titles', 'https://ex.com/')
  assert.match(a, /^[a-f0-9]{12}$/)
  assert.equal(a, issueId('site.seo-audit', 'audit-titles', 'https://ex.com/'))
  assert.notEqual(
    a,
    issueId('site.seo-audit', 'audit-titles', 'https://ex.com/a'),
  )
})

test('matchPage handles exact URLs and path patterns', () => {
  assert.ok(matchPage('https://ex.com/pricing/', 'https://ex.com/pricing'))
  assert.ok(matchPage('/blog/*', 'https://ex.com/blog/post-1'))
  assert.ok(!matchPage('/blog/*', 'https://ex.com/pricing'))
  assert.ok(!matchPage('pricing', 'https://ex.com/pricing'))
  assert.ok(
    !matchPage('https://acme.example/pricing', 'https://ex.com/pricing'),
  )
})

test('rankIssues: deterministic, traffic-ranked without values, conversion pages weighted up', () => {
  const issues = [
    mk({
      id: 'aaaaaaaaaaaa',
      urls: ['https://ex.com/blog'],
      traffic: traffic(300, 5000),
    }),
    mk({
      id: 'bbbbbbbbbbbb',
      urls: ['https://ex.com/pricing'],
      traffic: traffic(100, 2000),
    }),
    mk({
      id: 'cccccccccccc',
      urls: ['https://ex.com/x'],
      traffic: traffic(100, 2000),
    }),
    mk({
      id: 'dddddddddddd',
      status: 'dismissed',
      traffic: traffic(9999, 99999),
    }),
  ]
  const plain = rankIssues(issues)
  assert.deepEqual(
    plain.map((r) => r.id),
    ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc'],
  )
  // impact = (300 + 50 + 1) x reach 0.55 = 193.05; confidence 0.9; effort 2
  assert.equal(plain[0].impact, 193.05)
  assert.equal(plain[0].confidence, 0.9)
  assert.equal(plain[0].score, 86.87)
  assert.deepEqual(plain[0].expectedClicks, {
    low: 30,
    high: 300,
    per: '28 days',
  })
  assert.match(plain[0].why, /ranks by traffic/)
  assert.match(plain[0].why, /Based on 0 past outcomes/)
  // ties break on id
  assert.equal(plain[1].score, plain[2].score)
  const profile = {
    project: 'p',
    goals: [],
    idealCustomers: [],
    offerings: [],
    competitors: [],
    conversionPages: [{ match: '/pricing', value: 500 }],
    highValuePages: [],
    brandTerms: [],
    updateDates: [],
  }
  const weighted = rankIssues(issues, profile)
  assert.equal(weighted[0].id, 'bbbbbbbbbbbb')
  // (100 + 20 + 1) x 0.55 x 3 = 199.65
  assert.equal(weighted[0].impact, 199.65)
  assert.match(weighted[0].why, /valued at 500/)
  assert.doesNotMatch(weighted[0].why, /ranks by traffic/)
  const cal = calibrate([
    { family: 'index-status', verdict: 'improved' },
    { family: 'index-status', verdict: 'improved' },
  ])
  const learned = rankIssues(issues, undefined, cal)
  assert.match(learned[0].why, /Based on 2 past outcomes for index-status/)
  assert.equal(learned[0].impact, 231.66)
})

test('calibrate is bounded and ignores thin outcomes', () => {
  const ten = Array.from({ length: 10 }, () => ({
    family: 'snippet',
    verdict: 'improved',
  }))
  const c = calibrate([
    ...ten,
    { family: 'content-refresh', verdict: 'worse' },
    { family: 'content-refresh', verdict: 'not enough data' },
  ])
  assert.equal(c.snippet.multiplier, 1.25)
  assert.equal(c['content-refresh'].outcomes, 1)
  assert.equal(c['content-refresh'].multiplier, 0.875)
  assert.deepEqual(calibrate([]), {})
})

test('mergeLedger: dismissed stays dismissed, verified finding coming back regresses', () => {
  const at = '2026-12-01T00:00:00.000Z'
  const obs = (id) => ({
    id,
    source: 'site.seo-audit',
    code: 'audit-titles',
    severity: 'review',
    url: 'https://ex.com/',
    urls: ['https://ex.com/'],
    evidence: { observation: 'again', metrics: {} },
    change: 'c',
    verification: 'v',
  })
  const ledger = [
    mk({ id: 'a00000000000', status: 'dismissed', reason: 'intentional' }),
    mk({ id: 'b00000000000', status: 'verified' }),
    mk({ id: 'c00000000000', status: 'open' }),
    mk({ id: 'd00000000000', status: 'shipped', shippedAt: '2026-11-20' }),
    mk({ id: 'e00000000000', status: 'open', source: 'index.inspect' }),
  ]
  const scope = new Map([['site.seo-audit', 'all']])
  const { issues, changes } = mergeLedger(
    ledger,
    [obs('a00000000000'), obs('b00000000000'), obs('f00000000000')],
    scope,
    'p',
    at,
  )
  const by = Object.fromEntries(issues.map((i) => [i.id, i]))
  assert.equal(by.a00000000000.status, 'dismissed')
  assert.equal(by.a00000000000.evidence.observation, 'again')
  assert.equal(by.b00000000000.status, 'regressed')
  assert.equal(by.c00000000000.status, 'resolved-observed')
  assert.equal(by.d00000000000.status, 'verified')
  assert.equal(by.e00000000000.status, 'open', 'other source did not run')
  assert.equal(by.f00000000000.status, 'open')
  assert.deepEqual(changes.regressed, ['b00000000000'])
  assert.deepEqual(changes.opened, ['f00000000000'])
  assert.equal(by.b00000000000.history.at(-1).from, 'verified')
})

test('observe maps action-list findings with their click gap and split targets', () => {
  const r = {
    schemaVersion: 1,
    id: 'reporting.action-list',
    generatedAt: '',
    coverage: { status: 'complete', reasons: [] },
    data: {
      actions: [
        {
          type: 'quick-win',
          target: 'https://ex.com/a',
          score: 12.5,
          evidence: 'e1',
          action: 'Rewrite the title.',
        },
        {
          type: 'cannibalization',
          target: 'https://ex.com/a | https://ex.com/b',
          score: 4,
          evidence: 'e2',
          action: 'Merge.',
        },
      ],
    },
    findings: [
      {
        code: 'fix-quick-win',
        severity: 'review',
        url: 'https://ex.com/a',
        observation: 'e1',
        verify: 'v',
      },
      {
        code: 'fix-cannibalization',
        severity: 'review',
        url: 'https://ex.com/a | https://ex.com/b',
        observation: 'e2',
        verify: 'v',
      },
    ],
  }
  const o = observe(r)
  assert.equal(o.length, 2)
  assert.equal(o[0].evidence.metrics.clickGap, 12.5)
  assert.equal(o[0].change, 'Rewrite the title.')
  assert.deepEqual(o[1].urls, ['https://ex.com/a', 'https://ex.com/b'])
  assert.deepEqual(observe({ ...r, findings: [] }), [])
})

test('checkpoints are gated by elapsed days, and verdicts respect the noise guard', () => {
  assert.deepEqual(dueCheckpoints('2026-11-01', '2026-11-10'), [])
  assert.deepEqual(dueCheckpoints('2026-11-01', '2026-11-11'), [7])
  assert.deepEqual(dueCheckpoints('2026-11-01', '2027-02-02'), [7, 28, 56, 90])
  assert.equal(
    verdict({ clicks: 1, impressions: 50 }, { clicks: 9, impressions: 90 })
      .verdict,
    'not enough data',
  )
  assert.deepEqual(
    verdict(
      { clicks: 100, impressions: 2000 },
      { clicks: 120, impressions: 2000 },
    ),
    {
      metric: 'clicks',
      changePct: 20,
      verdict: 'improved',
    },
  )
  assert.equal(
    verdict(
      { clicks: 100, impressions: 2000 },
      { clicks: 90, impressions: 2000 },
    ).verdict,
    'no clear change',
  )
  assert.equal(
    verdict({ clicks: 5, impressions: 1000 }, { clicks: 5, impressions: 700 })
      .metric,
    'impressions',
  )
  const y = yearAdjust(
    { changePct: 20, metric: 'clicks' },
    { clicks: 100, impressions: 1000 },
    { clicks: 110, impressions: 1000 },
  )
  assert.equal(y.available, true)
  assert.equal(y.adjustedChangePts, 10)
  assert.equal(y.adjustedVerdict, 'no clear change')
  assert.equal(
    yearAdjust(
      { changePct: 20, metric: 'clicks' },
      { clicks: 0, impressions: 0 },
      { clicks: 0, impressions: 0 },
    ).available,
    false,
  )
})

test('toCsv quotes and neutralizes formula cells', () => {
  assert.equal(toCsv([{ a: 'x,y', b: '=SUM(1)' }]), 'a,b\n"x,y",\'=SUM(1)')
})

test('scheduleFiles prints launchd plists on macOS and crontab lines elsewhere', () => {
  const o = {
    project: 'acme',
    node: '/usr/bin/node',
    cli: '/opt/gwg/cli.js',
    home: '/Users/me',
    storeRoot: '/Users/me/.gwg-seo',
  }
  const mac = scheduleFiles({ ...o, platform: 'darwin' })
  assert.equal(mac.kind, 'launchd')
  assert.equal(
    mac.jobs[0].file.path,
    '/Users/me/Library/LaunchAgents/com.getwickedgrowth.gwg-seo.acme.weekly.plist',
  )
  assert.match(
    mac.jobs[0].file.content,
    /<key>Weekday<\/key><integer>1<\/integer>/,
  )
  assert.match(mac.jobs[1].file.content, /<string>daily<\/string>/)
  const linux = scheduleFiles({ ...o, platform: 'linux', weekday: 3, hour: 6 })
  assert.equal(linux.kind, 'cron')
  assert.equal(
    linux.jobs[0].cronLine,
    '0 6 * * 3 umask 077 && GWG_SEO_HOME=/Users/me/.gwg-seo /usr/bin/node /opt/gwg/cli.js schedule run --project acme --job weekly >> /Users/me/.gwg-seo/schedule-acme.log 2>&1 # gwg-seo acme weekly',
  )
  assert.match(linux.jobs[1].cronLine, /^0 5 \* \* \* /)
  assert.throws(
    () => scheduleFiles({ ...o, platform: 'linux', project: '../x' }),
    /saved project/,
  )
  assert.throws(
    () => scheduleFiles({ ...o, platform: 'linux', weekday: 9 }),
    /weekday/,
  )
})

test('renderReport csv picks the main rows of any report', () => {
  const r = {
    schemaVersion: 1,
    id: 'x',
    generatedAt: '',
    coverage: { status: 'complete', reasons: [] },
    data: { pages: [{ url: 'https://ex.com/', clicks: 3 }] },
    findings: [],
  }
  assert.equal(renderReport(r, 'csv'), 'url,clicks\nhttps://ex.com/,3')
  assert.equal(
    renderReport({ ...r, data: {} }, 'csv'),
    'code,severity,url,observation,verify',
  )
})

/* ------------------------------ reports ---------------------------- */

test('project.profile sets, views and validates', async () => {
  const set = await runReport(
    'project.profile',
    {
      project: 'acmegsc',
      action: 'set',
      goals: ['More demo requests'],
      offerings: [
        { name: 'Pipeline reports', priority: 50, pages: ['/guide'] },
      ],
      competitors: ['https://Rival.example/pricing'],
      conversionPages: [
        { match: `${base}/pricing`, value: 400, label: 'pricing' },
      ],
      highValuePages: [{ match: '/demo', value: 200 }],
      updateDates: [{ date: '2026-11-05', name: 'Example core update' }],
      format: 'markdown',
    },
    ctx('2026-12-01'),
  )
  assert.equal(set.data.saved, true)
  assert.deepEqual(set.data.profile.competitors, ['rival.example'])
  assert.match(
    set.data.rendered,
    /\| conversion \| http:\/\/127\.0\.0\.1:\d+\/pricing \| 400 \| pricing \|/,
  )
  const view = await runReport(
    'project.profile',
    { project: 'acmegsc' },
    ctx('2026-12-01'),
  )
  assert.deepEqual(view.data.profile.goals, ['More demo requests'])
  assert.equal(view.coverage.status, 'complete')
  const bare = await runReport(
    'project.profile',
    { project: 'acme' },
    ctx('2026-12-01'),
  )
  assert.match(bare.coverage.reasons.join(' '), /ranks by traffic/)
  await assert.rejects(
    runReport(
      'project.profile',
      { project: 'acme', action: 'set', competitors: ['not a domain'] },
      ctx('2026-12-01'),
    ),
    /not a domain/,
  )
  await assert.rejects(
    runReport('project.profile', { project: 'nobody' }, ctx('2026-12-01')),
    /not found/,
  )
  await assert.rejects(
    runReport('project.profile', { project: 'a/b' }, ctx('2026-12-01')),
    /INVALID|project/,
  )
})

test('project.baseline captures search totals, or the audit score without Search Console', async () => {
  const b = await runReport(
    'project.baseline',
    { project: 'acmegsc', format: 'csv' },
    ctx('2026-12-01'),
  )
  // 28-day window, all three pages: 400 + 100 + 10 clicks.
  assert.equal(b.data.baseline.search.totals.clicks, 510)
  assert.equal(b.data.baseline.search.totals.impressions, 10900)
  assert.deepEqual(
    b.data.baseline.search.conversionPages.map((p) => p.clicks),
    [100],
  )
  assert.match(b.data.rendered, /^url,clicks,impressions\n/)
  const web = await runReport(
    'project.baseline',
    { project: 'acme', maxPages: 5 },
    ctx('2026-12-01'),
  )
  assert.equal(typeof web.data.baseline.audit.score, 'number')
  assert.equal(web.data.baseline.search, undefined)
  await store.putProject({ name: 'gone', url: 'http://127.0.0.1:1/' })
  const none = await runReport(
    'project.baseline',
    { project: 'gone' },
    ctx('2026-12-01'),
  )
  assert.equal(none.coverage.status, 'unavailable')
  assert.equal(none.data.saved, false)
})

test('weekly audit changes require a later run with matching scope', async () => {
  const project = 'comparecheck'
  await store.putProject({ name: project, url: `${base}/` })
  const run = (id, day, options = {}) =>
    runReport(id, { project, ...options }, ctx(`2026-12-0${day}`))
  await run('project.baseline', 1, { maxPages: 5 })
  const initial = await run('reporting.progress', 2)
  assert.equal(initial.data.baseline.now, null)
  assert.equal(initial.data.baseline.change, null)
  assert.match(initial.data.summary, /no comparable follow-up audit/)
  await run('issues.sync', 3, { maxPages: 2 })
  assert.equal((await run('reporting.progress', 4)).data.baseline.change, null)
  await run('issues.sync', 5, { maxPages: 5 })
  assert.equal((await run('reporting.progress', 6)).data.baseline.change, 0)
})

let guideIssue
test('issues.sync opens issues, keeps dismissals and closes fixed findings', async () => {
  const first = await runReport(
    'issues.sync',
    { project: 'acme', maxPages: 5 },
    ctx('2026-11-01'),
  )
  assert.equal(first.data.sources[0].id, 'site.seo-audit')
  assert.ok(first.data.changes.opened.length >= 1)
  assert.match(first.coverage.reasons.join(' '), /No Search Console property/)
  const list = await runReport(
    'issues.list',
    { project: 'acme', status: ['open'] },
    ctx('2026-11-01'),
  )
  const desc = list.data.issues.find((i) => i.code === 'audit-descriptions')
  assert.ok(desc, 'missing description is an issue')
  assert.ok(desc.urls.includes(`${base}/guide`))
  guideIssue = desc.id
  const other = list.data.issues.find((i) => i.id !== desc.id)
  if (other)
    await runReport(
      'issues.update',
      {
        project: 'acme',
        id: other.id,
        action: 'dismiss',
        reason: 'intentional',
      },
      ctx('2026-11-01'),
    )
  const again = await runReport(
    'issues.sync',
    { project: 'acme', maxPages: 5 },
    ctx('2026-11-02'),
  )
  assert.equal(again.data.changes.opened.length, 0, 'no duplicates')
  if (other) {
    const dismissed = await runReport(
      'issues.list',
      { project: 'acme', status: ['dismissed'] },
      ctx('2026-11-02'),
    )
    assert.equal(dismissed.data.issues[0].id, other.id)
    assert.equal(dismissed.data.issues[0].reason, 'intentional')
  }
  // Fix the description: the finding disappears and the issue closes.
  state.guideDescription = true
  const fixed = await runReport(
    'issues.sync',
    { project: 'acme', maxPages: 5 },
    ctx('2026-11-03'),
  )
  assert.ok(fixed.data.changes.resolved.includes(guideIssue))
  state.guideDescription = false
})

test('issues.sync: a verified fix that comes back is a regression with an alert and webhook', async () => {
  await runReport(
    'project.profile',
    { project: 'acme', action: 'set', webhookUrl: `${base}/hook` },
    ctx('2026-11-04'),
  )
  // It reappeared above (guideDescription false again): resolved-observed reopens on next sync.
  await runReport(
    'issues.sync',
    { project: 'acme', maxPages: 5 },
    ctx('2026-11-04'),
  )
  await runReport(
    'issues.update',
    {
      project: 'acme',
      id: guideIssue,
      action: 'ship',
      date: '2026-11-04',
      note: 'added description',
    },
    ctx('2026-11-04'),
  )
  state.guideDescription = true
  const verified = await runReport(
    'issues.sync',
    { project: 'acme', maxPages: 5 },
    ctx('2026-11-05'),
  )
  assert.ok(verified.data.changes.verified.includes(guideIssue))
  state.guideDescription = false
  state.webhook = []
  const back = await runReport(
    'issues.sync',
    { project: 'acme', maxPages: 5, notify: true },
    ctx('2026-11-06'),
  )
  assert.deepEqual(back.data.changes.regressed, [guideIssue])
  assert.equal(back.findings[0].code, 'issue-regressed')
  assert.equal(back.data.webhook.delivered, true)
  assert.equal(state.webhook[0].type, 'gwg-seo.alerts')
  assert.equal(state.webhook[0].alerts[0].id, guideIssue)
  const alerts = JSON.parse(
    await readFile(join(dir, 'alerts-acme.json'), 'utf8'),
  )
  assert.equal(alerts.alerts.at(-1).type, 'regressed')
})

test('issues.list and issues.update validate input and empty ledgers', async () => {
  await store.putProject({ name: 'empty', url: `${base}/` })
  const empty = await runReport(
    'issues.list',
    { project: 'empty' },
    ctx('2026-11-06'),
  )
  assert.equal(empty.coverage.status, 'unavailable')
  await assert.rejects(
    runReport(
      'issues.list',
      { project: 'acme', status: ['done'] },
      ctx('2026-11-06'),
    ),
    /INVALID|status/,
  )
  await assert.rejects(
    runReport(
      'issues.update',
      { project: 'acme', id: guideIssue, action: 'dismiss' },
      ctx('2026-11-06'),
    ),
    /needs a reason/,
  )
  await assert.rejects(
    runReport(
      'issues.update',
      { project: 'acme', id: guideIssue, action: 'ship', date: '2026-12-30' },
      ctx('2026-11-06'),
    ),
    /future/,
  )
  await assert.rejects(
    runReport(
      'issues.update',
      { project: 'acme', id: 'abcdefabcdef', action: 'accept' },
      ctx('2026-11-06'),
    ),
    /not found/,
  )
  const csv = await runReport(
    'issues.list',
    { project: 'acme', format: 'csv' },
    ctx('2026-11-06'),
  )
  assert.match(
    csv.data.rendered,
    /^id,status,code,family,severity,urls,clicks,impressions,shippedAt,change\n/,
  )
})

test('issues.sync with Search Console attaches traffic, escalates conversion page index problems', async () => {
  gsc.inspect = { '/pricing': 'NEUTRAL' }
  const r = await runReport(
    'issues.sync',
    { project: 'acmegsc', maxPages: 5 },
    ctx('2026-11-01'),
  )
  const ids = r.data.sources.map((s) => s.id)
  assert.deepEqual(ids, [
    'site.seo-audit',
    'reporting.action-list',
    'index.inspect',
  ])
  const list = await runReport(
    'issues.list',
    { project: 'acmegsc' },
    ctx('2026-11-01'),
  )
  const idx = list.data.issues.find((i) => i.code === 'not-indexed')
  assert.equal(idx.severity, 'error')
  assert.deepEqual(idx.urls, [`${base}/pricing`])
  // traffic window ends 3 days before 2026-11-01
  assert.deepEqual(idx.traffic, {
    clicks: 100,
    impressions: 2000,
    startDate: '2026-10-02',
    endDate: '2026-10-29',
  })
  assert.ok(
    r.data.alerts.some(
      (a) => a.type === 'new-error' && a.code === 'not-indexed',
    ),
  )
  gsc.inspect = {}
})

test('issues.next gives today plus two alternates with a cited why', async () => {
  const r = await runReport(
    'issues.next',
    { project: 'acmegsc', format: 'csv' },
    ctx('2026-11-01'),
  )
  assert.ok(r.data.today)
  assert.ok(r.data.alternates.length <= 2)
  // pricing is a conversion page valued 400 and has an error-severity issue
  assert.equal(r.data.today.code, 'not-indexed')
  assert.match(r.data.today.why, /had 100 clicks and 2000 impressions/)
  assert.match(r.data.today.why, /valued at 400/)
  assert.match(r.data.summary, /^Work on this today: not-indexed/)
  assert.match(r.data.rendered, /^rank,id,code,urls,score/)
  const none = await runReport(
    'issues.next',
    { project: 'empty' },
    ctx('2026-11-01'),
  )
  assert.equal(none.coverage.status, 'unavailable')
  assert.equal(none.data.today, null)
  assert.match(none.data.summary, /No evidence to rank yet.*issues\.sync/)
  await assert.rejects(
    runReport(
      'issues.next',
      { project: 'acmegsc', alternates: 50 },
      ctx('2026-11-01'),
    ),
    /INVALID|alternates/,
  )
})

test('issues.outcomes waits for elapsed days, then measures with a year-over-year check', async () => {
  const list = await runReport(
    'issues.list',
    { project: 'acmegsc' },
    ctx('2026-11-01'),
  )
  const idx = list.data.issues.find((i) => i.code === 'not-indexed')
  await runReport(
    'issues.update',
    { project: 'acmegsc', id: idx.id, action: 'ship', date: '2026-11-01' },
    ctx('2026-11-01'),
  )
  const early = await runReport(
    'issues.outcomes',
    { project: 'acmegsc' },
    ctx('2026-11-10'),
  )
  const e = early.data.issues.find((i) => i.id === idx.id)
  assert.deepEqual(e.newCheckpoints, [])
  assert.deepEqual(e.nextCheckpoint, { day: 7, availableFrom: '2026-11-11' })
  gsc.inspect = {}
  const later = await runReport(
    'issues.outcomes',
    { project: 'acmegsc', format: 'markdown' },
    ctx('2026-12-02'),
  )
  const l = later.data.issues.find((i) => i.id === idx.id)
  assert.deepEqual(
    l.newCheckpoints.map((c) => c.day),
    [7, 28],
  )
  const c28 = l.newCheckpoints[1]
  assert.equal(c28.deployment.status, 'deployed')
  assert.equal(c28.search.metric, 'clicks')
  assert.equal(c28.search.beforeTotals.clicks, 100)
  assert.equal(c28.search.afterTotals.clicks, 200)
  assert.equal(c28.search.verdict, 'improved')
  assert.equal(c28.search.yearOverYear.available, false)
  assert.match(c28.search.yearOverYear.note, /no seasonal adjustment/)
  assert.match(c28.search.caveats[0], /Example core update, 2026-11-05/)
  assert.equal(l.status, 'verified')
  assert.match(later.data.rendered, /\| 28 \| deployed \| improved \|/)
  // Recorded checkpoints are not recomputed; a later run adds 56 only.
  gsc.lastYear = true
  const more = await runReport(
    'issues.outcomes',
    { project: 'acmegsc', ids: [idx.id] },
    ctx('2026-12-30'),
  )
  const m = more.data.issues[0]
  assert.deepEqual(
    m.newCheckpoints.map((c) => c.day),
    [56],
  )
  assert.equal(m.newCheckpoints[0].search.yearOverYear.available, true)
  assert.equal(m.newCheckpoints[0].search.yearOverYear.lastYearChangePct, 0)
  gsc.lastYear = false
})

test('issues.outcomes flags fixes that are not live and handles Search Console failure', async () => {
  // guideIssue on the web-only project is regressed; ship it again while the page is still broken.
  await runReport(
    'issues.update',
    { project: 'acme', id: guideIssue, action: 'ship', date: '2026-11-06' },
    ctx('2026-11-06'),
  )
  const r = await runReport(
    'issues.outcomes',
    { project: 'acme', maxPages: 5 },
    ctx('2026-11-20'),
  )
  const g = r.data.issues.find((i) => i.id === guideIssue)
  assert.equal(g.newCheckpoints[0].deployment.status, 'fix-not-deployed')
  assert.equal(
    g.newCheckpoints[0].searchNote,
    'No Search Console property on the project.',
  )
  assert.ok(
    r.findings.some(
      (f) => f.code === 'fix-not-deployed' && f.severity === 'error',
    ),
  )
  assert.equal(g.status, 'shipped')
  gsc.fail = true
  const failing = await runReport(
    'issues.outcomes',
    { project: 'acmegsc', record: false },
    ctx('2027-02-05'),
  )
  const f90 = failing.data.issues.find((i) => i.newCheckpoints.length)
  assert.deepEqual(
    f90.newCheckpoints.map((c) => c.day),
    [90],
  )
  assert.match(f90.newCheckpoints[0].searchNote, /could not be read/)
  gsc.fail = false
  const none = await runReport(
    'issues.outcomes',
    { project: 'empty' },
    ctx('2026-11-20'),
  )
  assert.equal(none.coverage.status, 'unavailable')
  await assert.rejects(
    runReport(
      'issues.outcomes',
      { project: 'acme', thresholdPct: 0 },
      ctx('2026-11-20'),
    ),
    /INVALID|thresholdPct/,
  )
})

test('reporting.progress summarizes the week and posts to the webhook', async () => {
  await runReport(
    'project.profile',
    { project: 'acmegsc', action: 'set', webhookUrl: `${base}/hook` },
    ctx('2026-12-02'),
  )
  state.webhook = []
  const r = await runReport(
    'reporting.progress',
    { project: 'acmegsc', days: 60, notify: true },
    ctx('2026-12-02'),
  )
  assert.ok(r.data.activity.opened >= 1)
  assert.equal(r.data.activity.shipped, 1)
  assert.equal(r.data.activity.verified, 1)
  assert.equal(r.data.baseline.kind, 'search')
  assert.equal(r.data.baseline.baseline.clicks, 510)
  assert.equal(r.data.baseline.clicksPct, null)
  assert.equal(r.data.baseline.impressionsPct, null)
  assert.match(r.coverage.reasons.join(' '), /overlaps/)
  assert.doesNotMatch(r.data.summary, /n\/a%/)
  assert.ok(r.data.next.length <= 3)
  assert.match(r.data.summary, /^Last 60 days for acmegsc: /)
  assert.equal(state.webhook[0].type, 'gwg-seo.progress')
  assert.equal(r.data.webhook.delivered, true)
  const empty = await runReport(
    'reporting.progress',
    { project: 'empty' },
    ctx('2026-12-02'),
  )
  assert.equal(empty.coverage.status, 'unavailable')
  await assert.rejects(
    runReport(
      'reporting.progress',
      { project: 'acme', days: 0 },
      ctx('2026-12-02'),
    ),
    /INVALID|days/,
  )
})

test('webhook: one retry on server error, refuses non-HTTPS without private access', async () => {
  state.webhook = []
  state.webhookStatus = 500
  const { postWebhook } = await import('../dist/index.js')
  const r = await postWebhook(
    `${base}/hook`,
    { a: 1 },
    { network: { allowPrivate: true } },
  )
  assert.deepEqual(r, {
    delivered: false,
    attempts: 2,
    status: 500,
    error: 'Webhook answered HTTP 500.',
  })
  assert.equal(state.webhook.length, 2)
  state.webhookStatus = 200
  const plain = await postWebhook(`${base}/hook`, { a: 1 }, {})
  assert.equal(plain.delivered, false)
  assert.match(plain.error, /HTTPS/)
  const priv = await postWebhook('https://127.0.0.1:1/hook', { a: 1 }, {})
  assert.match(priv.error, /private/)
})

test('scheduled jobs run the loop and collect alerts', async () => {
  const weekly = await runScheduledJob(
    'acme',
    'weekly',
    { ...ctx('2026-11-21'), store },
    runReport,
  )
  assert.deepEqual(
    weekly.steps.map((s) => s.report),
    ['issues.sync', 'issues.outcomes', 'reporting.progress'],
  )
  assert.ok(weekly.steps.every((s) => s.status !== 'failed'))
  assert.equal(weekly.alertsFile, join(dir, 'alerts-acme.json'))
  const daily = await runScheduledJob(
    'acme',
    'daily',
    { ...ctx('2026-11-21'), store },
    runReport,
  )
  assert.equal(daily.steps[0].status, 'skipped')
  await assert.rejects(
    runScheduledJob(
      'nobody',
      'daily',
      { ...ctx('2026-11-21'), store },
      runReport,
    ),
    /not found/,
  )
})

test('smaller audit samples cannot close a shipped issue or teach the ranker', async () => {
  const project = 'partialcheck'
  await store.putProject({ name: project, url: `${base}/` })
  state.guideDescription = false
  const first = await runReport(
    'issues.sync',
    { project, maxPages: 5 },
    ctx('2026-11-01'),
  )
  const id = issueId('site.seo-audit', 'audit-descriptions', `${base}/`)
  assert(first.data.changes.opened.includes(id))
  await runReport(
    'issues.update',
    { project, id, action: 'ship' },
    ctx('2026-11-01'),
  )
  state.guideDescription = true
  try {
    const missed = await runReport(
      'issues.sync',
      { project, maxPages: 1 },
      ctx('2026-11-03'),
    )
    assert(!missed.data.changes.verified.includes(id))
    const partial = await runReport(
      'issues.outcomes',
      { project, maxPages: 1 },
      ctx('2026-11-11'),
    )
    assert.equal(
      partial.data.issues[0].newCheckpoints[0].deployment.status,
      'not-checked',
    )
    assert.equal(partial.data.issues[0].status, 'shipped')
    assert.equal(partial.data.issues[0].nextCheckpoint.retry, true)
    const complete = await runReport(
      'issues.outcomes',
      { project, maxPages: 5 },
      ctx('2026-11-12'),
    )
    assert.equal(complete.data.issues[0].status, 'verified')
    const ledger = await store.read(`issue-${project}-${id}`)
    assert.equal(ledger.checkpoints.length, 1)
    assert.equal(ledger.checkpoints[0].day, 7)
  } finally {
    state.guideDescription = false
  }
})
test('zero baselines, incomplete samples and unsafe calendar dates cannot generate invented uplift', async () => {
  assert.equal(
    verdict({ clicks: 0, impressions: 500 }, { clicks: 60, impressions: 500 })
      .changePct,
    null,
  )
  assert.equal(
    verdict({ clicks: 30, impressions: 500 }, { clicks: 1, impressions: 2 })
      .verdict,
    'not enough data',
  )
  assert.equal(
    yearAdjust(
      { metric: 'clicks', changePct: 20 },
      { clicks: 50, impressions: 500 },
      { clicks: 0, impressions: 0 },
    ).available,
    false,
  )
  await assert.rejects(
    runReport(
      'issues.update',
      { project: 'acme', id: guideIssue, action: 'ship', date: '2026-02-31' },
      ctx('2026-11-03'),
    ),
    { code: 'INVALID_INPUT' },
  )
  const item = mk({
    id: '123456789abc',
    urls: ['https://ex.com/', 'https://ex.com/another'],
    status: 'shipped',
  })
  const merged = mergeLedger(
    [item],
    [],
    new Map([[item.source, new Set([item.urls[0]])]]),
    'p',
    '2026-12-01',
  )
  assert.equal(merged.issues[0].status, 'shipped')
  assert.equal(
    toCsv([{ '=header': '    =formula' }]),
    "'=header\n'    =formula",
  )
})
test('scheduled daily monitoring and weekly runs carry a fix through days 7, 28, 56 and 90, retry omissions and never double count', async () => {
  const project = 'pipelineweekly'
  await store.putProject({
    name: project,
    url: `${base}/`,
    searchConsoleSite: `${base}/`,
  })
  const params = {
    project,
    action: 'set',
    conversionPages: [{ match: '/pricing', value: 40 }],
  }
  await runReport('project.profile', params, ctx('2026-11-01'))
  let omit = false,
    stale = false
  const controlled = (day) => ({
    ...ctx(day),
    google: {
      accessToken: 'fixture',
      fetch: async (url, init) => {
        const body = JSON.parse(init.body)
        // The first report runs on November 1. The shared fixture's
        // November 9 crawl belongs only to the later verification.
        if (day === '2026-11-01' && url.includes('urlInspection')) {
          const baseline = await (await googleFetch(url, init)).json()
          baseline.inspectionResult.indexStatusResult.lastCrawlTime =
            '2026-11-01T06:00:00Z'
          return Response.json(baseline)
        }
        if (stale && url.includes('urlInspection'))
          return Response.json({
            inspectionResult: {
              indexStatusResult: {
                verdict: 'PASS',
                lastCrawlTime: '2026-10-31T12:00:00Z',
              },
            },
          })
        if (
          omit &&
          body.dimensions?.[0] === 'page' &&
          body.startDate === '2026-11-02'
        )
          return Response.json({
            rows: searchRows(body).filter(
              (r) => r.keys[0] !== `${base}/pricing`,
            ),
          })
        return googleFetch(url, init)
      },
    },
  })
  gsc.inspect = { '/pricing': 'NEUTRAL' }
  const report = await runScheduledJob(
    project,
    'daily',
    controlled('2026-11-01'),
    runReport,
  )
  assert.equal(report.alerts.length, 1)
  const id = issueId('index.inspect', 'not-indexed', `${base}/pricing`)
  await runReport(
    'issues.update',
    { project, id, action: 'ship', date: '2026-11-01' },
    ctx('2026-11-01'),
  )
  gsc.inspect = {}
  stale = true
  omit = true
  const missing = await runReport(
    'issues.outcomes',
    { project },
    controlled('2026-11-11'),
  )
  const cp = missing.data.issues[0].newCheckpoints[0]
  assert.equal(cp.deployment.status, 'not-checked')
  assert.equal(cp.retry, true)
  assert.equal(cp.search, undefined)
  assert.match(cp.searchNote, /omitted/)
  assert.equal(missing.data.issues[0].status, 'shipped')
  stale = false
  omit = false
  gsc.lastYear = true
  try {
    const seen = []
    for (const [date, n] of [
      ['2026-11-12', 7],
      ['2026-12-02', 28],
      ['2026-12-30', 56],
      ['2027-02-02', 90],
    ]) {
      const job = await runScheduledJob(
        project,
        'weekly',
        controlled(date),
        runReport,
      )
      assert(!job.steps.some((s) => s.status === 'failed'))
      const issue = await store.read(`issue-${project}-${id}`)
      seen.push(n)
      assert.equal(issue.status, 'verified')
      assert.deepEqual(
        issue.checkpoints.map((c) => c.day),
        seen,
      )
      const last = issue.checkpoints.at(-1)
      assert.equal(last.search.before.endDate, '2026-10-31')
      assert.equal(last.search.after.startDate, '2026-11-02')
      assert.equal(last.search.verdict, 'improved')
      assert.equal(last.search.yearOverYear.available, true)
    }
    const rerun = await runReport(
      'issues.outcomes',
      { project },
      controlled('2027-02-03'),
    )
    assert.deepEqual(rerun.data.issues[0].newCheckpoints, [])
    const ranked = await runReport(
      'issues.next',
      { project },
      ctx('2027-02-03'),
    )
    assert.equal(ranked.data.calibration['index-status'].outcomes, 1)
    const next = await runReport(
      'issues.update',
      { project, id, action: 'ship', date: '2027-02-04' },
      ctx('2027-02-04'),
    )
    assert.equal(next.data.issue.previousShipments[0].checkpoints.length, 4)
  } finally {
    gsc.lastYear = false
    gsc.inspect = {}
  }
})
test('no inference of deployment from traffic gains or disappearance from the action list', async () => {
  const project = 'onlysearch'
  await store.putProject({
    name: project,
    url: `${base}/`,
    searchConsoleSite: `${base}/`,
  })
  const issue = mk({
    id: 'bbbbbb000000',
    project,
    status: 'shipped',
    source: 'reporting.action-list',
    code: 'fix-quick-win',
    family: 'snippet',
    urls: [`${base}/pricing`],
    shippedAt: '2026-11-01',
  })
  await store.write(`issue-${project}-${issue.id}`, issue)
  const sync = await runReport(
    'issues.sync',
    { project, sources: ['reporting.action-list'] },
    ctx('2026-12-02'),
  )
  assert.deepEqual(sync.data.changes.verified, [])
  const r = await runReport('issues.outcomes', { project }, ctx('2026-12-02'))
  assert.equal(r.data.issues[0].newCheckpoints[1].search.verdict, 'improved')
  assert.equal(r.data.issues[0].status, 'shipped')
  assert.equal(
    (await runReport('issues.next', { project }, ctx('2026-12-02'))).data
      .pastOutcomes,
    0,
  )
})
test('scheduled webhook delivery needs separate opt-in, hides tokens, resets on destination change', async () => {
  const project = 'webhookauthorization'
  await store.putProject({
    name: project,
    url: `${base}/`,
    searchConsoleSite: `${base}/`,
  })
  const day = ctx('2026-11-01')
  const profile = {
    project,
    action: 'set',
    webhookUrl: `${base}/hook?token=abc`,
  }
  const saved = await runReport('project.profile', profile, day)
  assert.equal(saved.data.profile.webhookConfigured, true)
  assert(!JSON.stringify(saved).includes('token=abc'))
  const notifications = []
  const runner = async (_id, params) => {
    notifications.push(params.notify)
    return { coverage: { status: 'complete' }, findings: [], data: {} }
  }
  await runScheduledJob(project, 'daily', day, runner)
  await runReport(
    'project.profile',
    { ...profile, scheduledNotifications: true },
    day,
  )
  await runScheduledJob(project, 'daily', day, runner)
  await runReport(
    'project.profile',
    { ...profile, webhookUrl: `${base}/other` },
    day,
  )
  await runScheduledJob(project, 'daily', day, runner)
  assert.deepEqual(notifications, [false, true, false])
  await assert.rejects(
    runReport(
      'project.profile',
      { ...profile, webhookUrl: 'http://public.example/hook' },
      day,
    ),
    { code: 'INVALID_INPUT' },
  )
  const opts = {
    project,
    home: '/home/user',
    node: '/usr/bin/node',
    cli: '/opt/seo/cli.js',
    storeRoot: '/home/user/store &',
  }
  const launch = scheduleFiles({ ...opts, platform: 'darwin' })
  assert.match(launch.jobs[0].file.content, /GWG_SEO_HOME.*store &amp;/)
  assert.throws(() =>
    scheduleFiles({
      ...opts,
      platform: 'linux',
      storeRoot: '/home/user/unsafe\nline',
    }),
  )
  assert.throws(() =>
    scheduleFiles({ ...opts, platform: 'linux', cli: '/home/user/%' }),
  )
})
