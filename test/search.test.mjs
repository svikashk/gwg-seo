import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import {
  LocalStore,
  listReports,
  reconcileAiChannel,
  runReport,
} from '../dist/index.js'

const S = 'https://ex.com/'
const P = (path) => `https://ex.com${path}`
// query, page, device, country, clicks, impressions, position, previousMultiplier
const seed = [
  ['crm software', P('/crm/'), 'DESKTOP', 'usa', 30, 600, 6, 1],
  ['crm tools', P('/crm/tools'), 'DESKTOP', 'usa', 36, 600, 6, 1],
  ['crm apps', P('/crm/apps'), 'MOBILE', 'gbr', 42, 600, 6, 1],
  ['crm for startups', P('/crm/startups'), 'MOBILE', 'usa', 3, 600, 6.2, 1],
  [
    'sales pipeline template',
    P('/blog/pipeline'),
    'DESKTOP',
    'usa',
    2,
    800,
    14,
    1,
  ],
  ['sales pipeline', P('/blog/pipeline'), 'DESKTOP', 'usa', 10, 500, 9, 1],
  ['sales pipeline', P('/blog/pipeline-guide'), 'MOBILE', 'usa', 8, 400, 11, 1],
  ['best crm reddit', P('/blog/best-crm'), 'MOBILE', 'usa', 1, 300, 15, 1],
  [
    'hubspot vs salesforce',
    P('/blog/hubspot-vs-salesforce'),
    'DESKTOP',
    'usa',
    20,
    400,
    4,
    1,
  ],
  ['plumber near me', P('/local/plumber'), 'MOBILE', 'usa', 5, 200, 8, 1],
  ['crm pricing', P('/pricing'), 'DESKTOP', 'usa', 40, 300, 2, 1],
  [
    'how to clean crm data',
    P('/blog/clean-data'),
    'DESKTOP',
    'usa',
    20,
    200,
    3,
    3,
  ],
  ['tool a', P('/tools/a'), 'DESKTOP', 'usa', 0, 50, 30, 1],
  ['tool b', P('/tools/b'), 'DESKTOP', 'usa', 0, 50, 31, 1],
  ['tool c', P('/tools/c'), 'DESKTOP', 'usa', 0, 50, 32, 1],
  ['tool d', P('/tools/d'), 'DESKTOP', 'usa', 0, 50, 29, 1],
  ['tool e', P('/tools/e'), 'DESKTOP', 'usa', 1, 50, 25, 1],
]
const DIMS = ['query', 'page', 'device', 'country']
const requests = []

function analytics(body) {
  const previous = body.endDate < '2026-11-07' || body.endDate < '2026-11-20'
  if (body.startDate < '2026-01-01') return []
  const filters = body.dimensionFilterGroups?.[0]?.filters ?? []
  const entries = seed
    .map((e) => ({
      query: e[0],
      page: e[1],
      device: e[2],
      country: e[3],
      clicks: previous ? e[4] * e[7] : e[4],
      impressions: e[5],
      position: e[6],
    }))
    .filter((e) =>
      filters.every((f) => {
        const v = e[f.dimension]
        if (f.operator === 'equals') return v === f.expression
        if (f.operator === 'includingRegex')
          return new RegExp(f.expression).test(v)
        return true
      }),
    )
  if (body.dimensions.includes('date')) {
    const out = []
    for (
      let d = new Date(`${body.startDate}T00:00:00Z`);
      d.toISOString().slice(0, 10) <= body.endDate;
      d = new Date(d.getTime() + 86400000)
    ) {
      const day = d.toISOString().slice(0, 10)
      const clicks =
        day === '2026-11-25'
          ? 400
          : (previous ? 120 : 100) + (d.getUTCDate() % 3)
      out.push({
        keys: [day],
        clicks,
        impressions: 1000,
        ctr: clicks / 1000,
        position: 8,
      })
    }
    return out
  }
  const groups = new Map()
  for (const e of entries) {
    const keys = body.dimensions.map((d) => e[d])
    const k = JSON.stringify(keys)
    const g = groups.get(k) ?? { keys, clicks: 0, impressions: 0, w: 0 }
    g.clicks += e.clicks
    g.impressions += e.impressions
    g.w += e.position * e.impressions
    groups.set(k, g)
  }
  return [...groups.values()]
    .map((g) => ({
      keys: g.keys,
      clicks: g.clicks,
      impressions: g.impressions,
      ctr: g.impressions ? g.clicks / g.impressions : 0,
      position: g.impressions ? g.w / g.impressions : 0,
    }))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
}

async function fakeFetch(url, init) {
  const body = init.body ? JSON.parse(init.body) : {}
  requests.push({ url: String(url), body })
  let data
  if (String(url).includes('/searchAnalytics/query')) {
    assert.ok(body.dimensions.every((d) => [...DIMS, 'date'].includes(d)))
    const all = String(url).includes('empty.com') ? [] : analytics(body)
    data = { rows: all.slice(body.startRow, body.startRow + body.rowLimit) }
  } else if (
    String(url).includes('analyticsdata') &&
    body.dimensionFilter.filter.fieldName === 'sessionDefaultChannelGroup'
  ) {
    assert.equal(body.dimensionFilter.filter.stringFilter.value, 'AI Assistant')
    const previous = body.dateRanges[0].endDate < '2026-11-09'
    const rows = (previous ? channelPrevious : channelRows).map(([s, n]) => ({
      dimensionValues: [{ value: s }],
      metricValues: [
        { value: String(n) },
        { value: String(n) },
        { value: '0' },
      ],
    }))
    data = { rows, rowCount: rows.length }
  } else if (String(url).includes('analyticsdata')) {
    const previous = body.dateRanges[0].endDate < '2026-11-09'
    const rows = [
      ['chatgpt.com', '/crm/', previous ? 4 : 10],
      ['perplexity.ai', '/blog/pipeline', 3],
      ['claude.ai', '/crm/', 2],
      ['google', '/', 500],
    ]
      .filter(([s]) =>
        new RegExp(body.dimensionFilter.filter.stringFilter.value, 'i').test(s),
      )
      .map(([s, p, n]) => ({
        dimensionValues: [{ value: s }, { value: p }],
        metricValues: [
          { value: String(n) },
          { value: String(n - 1) },
          { value: '1' },
        ],
      }))
    data = { rows, rowCount: rows.length }
  } else throw new Error(`unexpected ${url}`)
  return new Response(JSON.stringify(data), { status: 200 })
}

let channelRows = []
let channelPrevious = []
let dir, store, ctx
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gwg-search-'))
  store = new LocalStore(dir)
  ctx = {
    google: { accessToken: 't', fetch: fakeFetch },
    now: new Date('2026-12-07T00:00:00Z'),
    store,
  }
  await store.write('keywords-core', {
    name: 'core',
    keywords: ['crm software', 'sales pipeline', 'never seen keyword'],
    updatedAt: '2026-12-01',
  })
})
after(async () => {
  await rm(dir, { recursive: true, force: true })
})
const run = (id, params = {}) => runReport(id, { site: S, ...params }, ctx)

test('catalog lists every search and reporting report with requirements', () => {
  const ids = listReports()
    .filter((r) => r.category === 'search' || r.category === 'reporting')
    .map((r) => r.id)
  for (const id of [
    'search.overview',
    'search.quick-wins',
    'search.striking-distance',
    'search.page-two',
    'search.ctr-gaps',
    'search.cannibalization',
    'search.decay',
    'search.query-clusters',
    'search.query-pages',
    'search.page-queries',
    'search.refresh-queue',
    'search.daily-anomalies',
    'search.segment-trends',
    'search.before-after',
    'search.update-impact',
    'search.update-winners-losers',
    'search.local-queries',
    'search.forum-queries',
    'search.prompt-drafts',
    'search.template-performance',
    'search.rank-tracking',
    'search.ai-referrals',
    'reporting.action-list',
    'reporting.month-plan',
    'reporting.month-review',
    'reporting.summary',
  ])
    assert.ok(ids.includes(id), id)
})

test('overview uses default windows and reports movers', async () => {
  const r = await run('search.overview')
  assert.equal(r.data.window.startDate, '2026-11-07')
  assert.equal(r.data.window.endDate, '2026-12-04')
  assert.equal(r.data.previousWindow.endDate, '2026-11-06')
  assert.equal(r.data.movers.pagesDown[0].key, P('/blog/clean-data'))
  assert.ok(r.data.totals.current.clicks > 0)
  assert.equal(r.coverage.status, 'complete')
  assert.deepEqual(r.coverage.reasons, r.coverage.notes)
  assert.match(r.coverage.notes.join(' '), /anonymized/)
})

test('quick wins, CTR gaps, and striking distance use the site curve', async () => {
  const q = await run('search.quick-wins')
  assert.ok(q.data.rows.some((r) => r.query === 'crm for startups'))
  assert.ok(q.data.ctrCurve.some((c) => c.position === 6))
  const g = await run('search.ctr-gaps', { factor: 0.5 })
  assert.equal(g.data.rows[0].query, 'crm for startups')
  const s = await run('search.striking-distance')
  assert.ok(s.data.rows.some((r) => r.query === 'sales pipeline template'))
  await assert.rejects(
    run('search.striking-distance', { minPosition: 20, maxPosition: 10 }),
    /minPosition/,
  )
})

test('second page, cannibalization, decay, clusters', async () => {
  const sp = await run('search.page-two', { minImpressions: 100 })
  assert.ok(sp.data.rows.some((r) => r.page === P('/blog/pipeline')))
  const c = await run('search.cannibalization')
  assert.equal(c.data.rows[0].query, 'sales pipeline')
  assert.equal(c.data.rows[0].pages.length, 2)
  const d = await run('search.decay', { yearAgo: true })
  assert.equal(d.data.rows[0].page, P('/blog/clean-data'))
  assert.ok(d.coverage.reasons.some((x) => /year-ago/.test(x)))
  const cl = await run('search.query-clusters', { exclude: ['tool'] })
  assert.ok(cl.data.rows.some((r) => r.cluster === 'crm'))
})

test('ranking pages, page opportunities, refresh priorities', async () => {
  const rp = await run('search.query-pages', { query: 'sales pipeline' })
  assert.equal(rp.data.rows[0].pages.length, 2)
  await assert.rejects(run('search.query-pages', {}), /exactly one/)
  await assert.rejects(
    run('search.query-pages', { queryRegex: '(' }),
    /regular expression/,
  )
  const po = await run('search.page-queries', {
    page: P('/blog/pipeline'),
  })
  assert.ok(po.data.strikingDistance.length >= 1)
  const rf = await run('search.refresh-queue')
  assert.ok(rf.data.rows[0].explanation.length > 0)
})

test('traffic anomaly flags the spike', async () => {
  const r = await run('search.daily-anomalies')
  assert.ok(r.data.anomalies.some((a) => a.date === '2026-11-25'))
  assert.equal(r.findings[0].code, 'traffic-spike')
})

test('segments, measure change, update correlation and postmortem', async () => {
  const s = await run('search.segment-trends', {
    segments: [{ name: 'blog', pattern: '/blog/' }],
  })
  assert.ok(s.data.segments.some((x) => x.key === 'blog'))
  assert.ok(s.data.devices.length)
  const m = await run('search.before-after', {
    changeDate: '2026-11-30',
    urls: [P('/blog/clean-data'), P('/missing')],
  })
  assert.equal(m.data.after.days, 4)
  assert.deepEqual(m.data.unseenUrls, [P('/missing')])
  await assert.rejects(
    run('search.before-after', { changeDate: '2026-12-06', pageRegex: 'x' }),
    /No post-change data/,
  )
  const u = await run('search.update-impact', { updateDate: '2026-11-20' })
  assert.equal(u.data.before.endDate, '2026-11-19')
  assert.deepEqual(u.data.daysObserved, { before: 14, after: 14 })
  assert.equal(u.data.totals.before.clicks, 1413)
  assert.equal(u.data.totals.after.clicks, 1712)
  assert.equal(u.data.totals.change.clicksPct, 21.2)
  assert.deepEqual(
    u.findings.map((f) => f.code),
    ['update-gain'],
  )
  const pm = await run('search.update-winners-losers', {
    updateDate: '2026-11-20',
  })
  assert.ok(pm.data.losers.length + pm.data.winners.length > 0)
})

test('intent reports: local, community, ai prompts, pseo templates', async () => {
  const l = await run('search.local-queries', { places: ['boston'] })
  assert.ok(l.data.byModifier.some((x) => x.key === 'near me'))
  const c = await run('search.forum-queries')
  assert.ok(c.data.bySignal.some((x) => x.signal === 'reddit'))
  assert.ok(c.data.bySignal.some((x) => x.signal === 'comparison'))
  const a = await run('search.prompt-drafts')
  const all = a.data.byIntent.flatMap((x) => x.prompts)
  const vs = all.find((p) => p.query === 'hubspot vs salesforce')
  assert.equal(vs.intent, 'comparison')
  assert.match(vs.prompt, /^Compare hubspot and salesforce/)
  for (const p of all) assert.ok(!p.prompt.includes('—'))
  const t = await run('search.template-performance')
  const tools = t.data.templates.find((x) => x.template === '/tools/*')
  assert.equal(tools.pages, 5)
  assert.equal(tools.weak, true)
  assert.equal(t.findings[0].code, 'weak-template')
})

test('rank tracking reads saved lists, saves, and compares', async () => {
  const first = await run('search.rank-tracking', { list: 'core', save: true })
  const missing = first.data.rows.find(
    (r) => r.keyword === 'never seen keyword',
  )
  assert.equal(missing.observed, false)
  assert.equal(missing.position, null)
  assert.equal(first.data.comparedWith, null)
  const second = await run('search.rank-tracking', { list: 'core' })
  assert.equal(second.data.comparedWith, first.generatedAt)
  assert.equal(
    second.data.rows.find((r) => r.keyword === 'crm software').positionChange,
    0,
  )
  await assert.rejects(
    run('search.rank-tracking', { list: 'nope' }),
    /No saved keyword list/,
  )
})

test('reporting: top fixes, action plan, monthly report, narrative', async () => {
  const t = await run('reporting.action-list')
  assert.ok(t.data.actions.length > 0)
  assert.equal(t.data.actions[0].rank, 1)
  assert.ok(t.data.actions.every((a) => a.verify))
  const plan = await run('reporting.month-plan', { perWeek: 2 })
  assert.equal(plan.data.month, '2027-01')
  assert.equal(plan.data.weeks.length, 4)
  const m = await run('reporting.month-review')
  assert.equal(m.data.month, '2026-11')
  assert.ok(m.coverage.reasons.some((x) => /year-ago/.test(x)))
  const n = await run('reporting.summary')
  assert.match(n.data.text, /clicks/)
  assert.ok(!/—/.test(n.data.text))
  assert.ok(!/(unlock|leverage|supercharge|seamless)/i.test(n.data.text))
})

test('AI referrals count assistant sessions versus the previous window', async () => {
  const r = await runReport('search.ai-referrals', { property: '123' }, ctx)
  const gpt = r.data.byAssistant.find((x) => x.assistant === 'ChatGPT')
  assert.equal(gpt.sessions, 10)
  assert.equal(gpt.previousSessions, 4)
  assert.equal(r.data.window.endDate, '2026-12-06')
  assert.ok(!r.data.byAssistant.some((x) => x.assistant === 'google'))
  assert.equal(r.coverage.status, 'partial')
  assert.equal(r.data.channel.available, false)
  assert.equal(r.data.channel.sessions, 0)
  assert.equal(r.data.reconciliation.sourceListSessions, 15)
  assert.ok(
    r.coverage.reasons.some((x) => /no "AI Assistant" channel rows/.test(x)),
  )
})

test('AI referrals reconcile the source list with the GA4 AI Assistant channel', async () => {
  channelRows = [
    ['chatgpt.com', 9],
    ['perplexity.ai', 3],
    ['newbot.example', 2],
  ]
  channelPrevious = [['chatgpt.com', 5]]
  try {
    const r = await runReport('search.ai-referrals', { property: '123' }, ctx)
    assert.equal(r.data.byAssistant[0].sessions, 10)
    const ch = r.data.channel
    assert.equal(ch.name, 'AI Assistant')
    assert.equal(ch.available, true)
    assert.equal(ch.sessions, 14)
    assert.equal(ch.previousSessions, 5)
    assert.equal(ch.sessionsChange, 9)
    assert.deepEqual(
      ch.bySource.map((x) => [x.source, x.sessions, x.inSourceList]),
      [
        ['chatgpt.com', 9, true],
        ['perplexity.ai', 3, true],
        ['newbot.example', 2, false],
      ],
    )
    const rec = r.data.reconciliation
    assert.equal(rec.sourceListSessions, 15)
    assert.equal(rec.channelSessions, 14)
    assert.equal(rec.difference, 1)
    assert.deepEqual(rec.sourcesInBoth, ['chatgpt.com', 'perplexity.ai'])
    assert.deepEqual(rec.onlyInSourceList, [
      { source: 'claude.ai', assistant: 'Claude', sessions: 2 },
    ])
    assert.deepEqual(rec.onlyInChannel, [
      { source: 'newbot.example', sessions: 2 },
    ])
    assert.match(rec.line, /Only in the GA4 channel: newbot\.example/)
    assert.ok(!r.coverage.reasons.some((x) => /no "AI Assistant"/.test(x)))
  } finally {
    channelRows = []
    channelPrevious = []
  }
})

test('AI channel reconciliation tolerates malformed GA4 values', () => {
  const { channel, reconciliation } = reconcileAiChannel(
    [{ sessionSource: 'ChatGPT.com', sessions: 'x' }],
    [{ sessionSource: 'chatgpt.com', sessions: 4, keyEvents: 'NaN' }],
  )
  assert.equal(channel.sessions, 4)
  assert.equal(channel.keyEvents, 0)
  assert.equal(channel.previousSessions, 0)
  assert.equal(reconciliation.sourceListSessions, 0)
  assert.deepEqual(reconciliation.sourcesInBoth, ['chatgpt.com'])
})

test('validation, empty properties, and row-limit coverage', async () => {
  await assert.rejects(
    run('search.overview', { extra: 1 }),
    /INVALID|Unrecognized|unrecognized/,
  )
  await assert.rejects(
    run('search.overview', { startDate: '2026-12-01', endDate: '2026-11-01' }),
    /startDate/,
  )
  const empty = await runReport(
    'search.quick-wins',
    { site: 'sc-domain:empty.com' },
    ctx,
  )
  assert.equal(empty.coverage.status, 'unavailable')
  const capped = await run('search.query-clusters', {
    maxRows: 2,
    minQueries: 1,
  })
  assert.equal(capped.coverage.status, 'partial')
  assert.ok(capped.coverage.reasons.some((x) => /Row limit/.test(x)))
  assert.ok(requests.length > 20)
})
