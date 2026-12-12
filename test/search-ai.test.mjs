import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listReports, runReport, searchConsoleAi } from '../dist/index.js'

const S = 'https://ex.com/'
const P = (path) => `https://ex.com${path}`
const NOW = new Date('2026-12-07T00:00:00Z') // window 2026-11-07..12-04, previous 10-10..11-06

// Per page, per window: AI [clicks, impressions] and overall [clicks, impressions].
const DATA = {
  current: {
    [P('/guide')]: { ai: [60, 1200], overall: [400, 9000] },
    [P('/pricing')]: { ai: [2, 900], overall: [150, 5000] }, // shown, rarely clicked
    [P('/compare')]: { ai: [3, 200], overall: [90, 3000] }, // was 600 impressions
    [P('/tiny')]: { ai: [0, 20], overall: [5, 200] }, // below minImpressions
  },
  previous: {
    [P('/guide')]: { ai: [55, 1100], overall: [380, 8800] },
    [P('/pricing')]: { ai: [3, 850], overall: [140, 4800] },
    [P('/compare')]: { ai: [12, 600], overall: [95, 3100] },
  },
}

function makeFetch(log, { empty = false, malformed = false } = {}) {
  return async (url, init) => {
    const body = JSON.parse(init.body)
    log.push(body)
    assert.match(String(url), /\/searchAnalytics\/query$/)
    if (empty && body.scope === 'generativeAi')
      return new Response(JSON.stringify({}), { status: 200 })
    const set = body.startDate >= '2026-11-07' ? DATA.current : DATA.previous
    let rows
    if (body.dimensions[0] === 'date') {
      rows = ['2026-11-07', '2026-11-08'].map((d, i) => ({
        keys: [d],
        clicks: 30 + i,
        impressions: 1000 + i * 10,
        ctr: (30 + i) / (1000 + i * 10),
      }))
    } else {
      rows = Object.entries(set).map(([page, v]) => {
        const [clicks, impressions] =
          body.scope === 'generativeAi' ? v.ai : v.overall
        const row = {
          keys: [page],
          clicks,
          impressions,
          ctr: impressions ? clicks / impressions : 0,
        }
        if (body.scope !== 'generativeAi') row.position = 7.5
        return row
      })
    }
    if (malformed)
      rows = [{ keys: [P('/x')], clicks: -1, impressions: 3, ctr: 0 }]
    return new Response(
      JSON.stringify({
        rows: rows.slice(body.startRow, body.startRow + body.rowLimit),
      }),
      { status: 200 },
    )
  }
}
const ctx = (fetch) => ({ google: { accessToken: 't', fetch }, now: NOW })

test('search.ai-features is listed with Search Console as its only requirement', () => {
  const r = listReports().find((x) => x.id === 'search.ai-features')
  assert.ok(r)
  assert.deepEqual(r.requires, ['google-search-console'])
})

test('queries the generativeAi scope without query or position, and compares with overall traffic', async () => {
  const log = []
  const r = await runReport(
    'search.ai-features',
    { site: S },
    ctx(makeFetch(log)),
  )
  const ai = log.filter((b) => b.scope === 'generativeAi')
  assert.equal(ai.length, 3) // current pages, previous pages, current daily
  assert.ok(
    ai.every((b) => !b.dimensions.includes('query') && b.type === 'web'),
  )
  assert.ok(
    log.some((b) => b.scope === undefined && b.dimensions[0] === 'page'),
  )
  assert.equal(r.data.window.startDate, '2026-11-07')
  assert.equal(r.data.totals.ai.impressions, 2320)
  assert.equal(r.data.totals.ai.clicks, 65)
  assert.equal(r.data.totals.overall.impressions, 17200)
  assert.equal(
    r.data.totals.aiShareOfImpressions,
    Math.round((2320 / 17200) * 10000) / 10000,
  )
  assert.equal(r.data.topPages[0].page, P('/guide'))
  assert.equal(
    r.data.topPages[0].aiShareOfImpressions,
    Math.round((1200 / 9000) * 10000) / 10000,
  )
  assert.equal(r.data.daily.length, 2)
  assert.ok(r.coverage.reasons.some((x) => /reported together/.test(x)))
  assert.ok(r.coverage.reasons.some((x) => /no query-level breakdown/.test(x)))
})

test('flags pages shown in AI answers but rarely clicked, and declining pages', async () => {
  const r = await runReport(
    'search.ai-features',
    { site: S },
    ctx(makeFetch([])),
  )
  // Judged pages (>=50 AI impressions): guide 5%, pricing 0.22%, compare 1.5%; median 1.5%.
  assert.deepEqual(
    r.data.shownNotClicked.map((x) => x.page),
    [P('/pricing')],
  )
  assert.equal(
    r.data.shownNotClicked[0].missedClicks,
    Math.round(900 * 0.015 - 2),
  )
  assert.deepEqual(
    r.data.declining.map((x) => x.page),
    [P('/compare')],
  )
  assert.equal(r.data.declining[0].aiImpressionsChangePct, -66.7)
  const codes = r.findings.map((f) => f.code).sort()
  assert.deepEqual(codes, ['ai-shown-not-clicked', 'ai-traffic-declining'])
  assert.ok(r.findings.every((f) => f.verify.length > 20))
  assert.ok(!r.data.shownNotClicked.some((x) => x.page === P('/tiny')))
})

test('trims windows that start before generative AI data exists and skips the comparison', async () => {
  const log = []
  const r = await runReport(
    'search.ai-features',
    { site: S, startDate: '2026-05-01', endDate: '2026-05-31' },
    ctx(makeFetch(log)),
  )
  assert.equal(r.data.window.startDate, '2026-05-18')
  assert.equal(r.data.previousWindow, null)
  assert.deepEqual(r.data.declining, [])
  assert.ok(r.coverage.reasons.some((x) => /trimmed/.test(x)))
  assert.ok(log.every((b) => b.startDate >= '2026-05-18'))
})

test('no AI rows is reported as unavailable, not as an error', async () => {
  const r = await runReport(
    'search.ai-features',
    { site: S },
    ctx(makeFetch([], { empty: true })),
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.deepEqual(r.data.topPages, [])
  assert.ok(r.coverage.reasons.some((x) => /no AI feature rows/.test(x)))
})

test('searchConsoleAi rejects query dimensions and malformed rows', async () => {
  await assert.rejects(
    searchConsoleAi(
      {
        site: S,
        startDate: '2026-11-01',
        endDate: '2026-11-02',
        dimensions: ['query'],
      },
      { accessToken: 't', fetch: makeFetch([]) },
    ),
    /no query/,
  )
  await assert.rejects(
    searchConsoleAi(
      {
        site: S,
        startDate: '2026-11-08',
        endDate: '2026-11-10',
        dimensions: ['page'],
      },
      { accessToken: 't', fetch: makeFetch([], { malformed: true }) },
    ),
    /malformed generative AI row/,
  )
})

test('analyzeAiFeatures works on export rows alone (no previous period, no overall data)', async () => {
  const { analyzeAiFeatures } = await import('../dist/index.js')
  const a = analyzeAiFeatures({
    ai: [
      { page: P('/guide'), clicks: 60, impressions: 1200 },
      { page: P('/pricing'), clicks: 2, impressions: 900 },
      { page: P('/compare'), clicks: 3, impressions: 200 },
    ],
  })
  assert.equal(a.totals.ai.impressions, 2300)
  assert.equal(a.totals.overall, null)
  assert.equal(a.totals.aiShareOfImpressions, null)
  assert.equal(a.topPages[0].aiShareOfImpressions, null)
  assert.deepEqual(a.declining, [])
  assert.deepEqual(
    a.shownNotClicked.map((x) => x.page),
    [P('/pricing')],
  )
  assert.equal(a.findings.length, 1)
})

test('analyzeAiFeatures merges duplicate page rows and compares an exported previous period', async () => {
  const { analyzeAiFeatures } = await import('../dist/index.js')
  const a = analyzeAiFeatures({
    ai: [
      { page: P('/a'), clicks: 10, impressions: 300 },
      { page: P('/a'), clicks: 5, impressions: 100 },
    ],
    previousAi: [{ page: P('/a'), clicks: 40, impressions: 900 }],
    overall: [{ page: P('/a'), clicks: 100, impressions: 4000 }],
  })
  assert.equal(a.topPages[0].ai.impressions, 400)
  assert.equal(a.topPages[0].aiShareOfImpressions, 0.1)
  assert.equal(a.declining[0].aiClicksChangePct, -62.5)
})
