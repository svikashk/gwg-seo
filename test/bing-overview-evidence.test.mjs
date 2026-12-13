import assert from 'node:assert/strict'
import { test } from 'node:test'
import { briefReport, runReport } from '../dist/index.js'

const siteUrl = 'https://bindery.example/'
const envelope = 'PRIVATE_PROVIDER_PAYLOAD'
const key = 'BING_FIXTURE_ONLY'
const first = '2026-11-29'
const next = '2026-11-30'
const latest = '2026-12-01'
const today = new Date('2026-12-13T12:00:00Z')
const traffic = { Date: first, Clicks: 1, Impressions: 5 }
const observed = { Date: first, Clicks: 0, Impressions: 0 }

async function run(answers, maxRows = 20) {
  const methods = []
  const result = await runReport(
    'bing.overview',
    { siteUrl, maxRows },
    {
      now: today,
      env: { BING_WEBMASTER_API_KEY: key },
      fetch: async (input) => {
        const method = new URL(input).pathname.split('/').at(-1)
        methods.push(method)
        const answer = Object.hasOwn(answers, method) ? answers[method] : []
        return answer instanceof Response
          ? answer
          : Response.json({ d: answer })
      },
    },
  )
  assert.equal(methods.length, 5)
  assert.deepEqual(
    methods.sort(),
    Object.keys(result.data.evidenceCoverage).sort(),
  )
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${key}|${envelope}`))
  return result
}

test('Bing overview separates measured zero, null, empty lists, invalid lists and transport failures in full and brief output', async () => {
  const result = await run({
    GetRankAndTrafficStats: [observed],
    GetQueryStats: null,
    GetPageStats: [],
    GetCrawlStats: { private: envelope },
    GetCrawlIssues: new Response(envelope, { status: 503 }),
  })
  assert.equal(result.coverage.status, 'partial')
  const { totals, evidenceCoverage, failures } = result.data
  assert.deepEqual(totals, { days: 1, clicks: 0, impressions: 0, ctr: null })
  assert.deepEqual(failures, ['GetCrawlStats', 'GetCrawlIssues'])
  assert.deepEqual(evidenceCoverage, {
    GetRankAndTrafficStats: {
      status: 'observed',
      received: 1,
      used: 1,
      shown: 1,
    },
    GetQueryStats: { status: 'missing', received: null, used: 0, shown: 0 },
    GetPageStats: { status: 'empty', received: 0, used: 0, shown: 0 },
    GetCrawlStats: { status: 'invalid', received: null, used: 0, shown: 0 },
    GetCrawlIssues: { status: 'failed', received: null, used: 0, shown: 0 },
  })
  const brief = briefReport(result)
  for (const field of ['window', 'totals', 'evidenceCoverage']) {
    assert.deepEqual(
      brief.evidence.find((x) => x.ref === `/data/${field}`)?.value,
      result.data[field],
    )
  }
})

test('Bing overview preserves useful observations beside malformed rows and counts only interior daily gaps', async () => {
  const result = await run({
    GetRankAndTrafficStats: [
      { Date: latest, Clicks: 7, Impressions: 35 },
      null,
      { Date: next, Clicks: 2 },
      traffic,
      false,
      { ...observed, Date: '2026-12-14' },
      { ...observed, Date: 'junk /Date(1795900800000+0000)/' },
    ],
    GetQueryStats: [
      [],
      { ...traffic, Query: 'book repair', AvgImpressionPosition: 4.4 },
    ],
    GetCrawlStats: [
      { Date: latest, Code4xx: 0, Code5xx: 0 },
      { Date: first, Code5xx: 1 },
    ],
    GetCrawlIssues: [
      null,
      { Url: siteUrl, Issues: 1, HttpCode: 0, InLinks: 0 },
    ],
  })
  const { totals, evidenceCoverage, window, topQueries, crawlIssues } =
    result.data
  assert.deepEqual(totals, { days: 2, clicks: 8, impressions: 40, ctr: 0.2 })
  assert.deepEqual(window.traffic, {
    firstDate: first,
    lastDate: latest,
    latestReportedDate: latest,
    dates: 2,
    missingDays: 1,
    undatedRows: 0,
  })
  assert.deepEqual(window.crawl, window.traffic)
  assert.deepEqual(evidenceCoverage.GetRankAndTrafficStats, {
    status: 'partial',
    received: 7,
    used: 2,
    shown: 2,
  })
  assert.equal(evidenceCoverage.GetCrawlStats.status, 'partial')
  assert.equal(evidenceCoverage.GetQueryStats.used, 1)
  assert.equal(topQueries[0].key, 'book repair')
  assert.deepEqual(crawlIssues, [
    { url: siteUrl, issues: 1, httpCode: null, inLinks: 0 },
  ])
  assert.match(result.coverage.reasons.join(' '), /Missing 1 daily traffic/)
  assert.equal(result.findings.length, 0)
})

test('Bing overview keeps weekly source dates distinct from ranked display limits and preserves missing position', async () => {
  const a = { ...traffic, Query: 'binding', AvgImpressionPosition: 3.5 }
  const b = {
    ...a,
    Date: '2026-12-06',
    Clicks: 4,
    Impressions: 15,
    AvgImpressionPosition: 6.5,
  }
  const result = await run(
    {
      GetRankAndTrafficStats: [traffic],
      GetQueryStats: [
        a,
        b,
        { ...a, Query: 'rebinding' },
        { ...a, Query: 'paper', Date: null },
      ],
      GetPageStats: [
        { ...a, Query: siteUrl },
        { ...b, Query: siteUrl, AvgImpressionPosition: null },
      ],
    },
    1,
  )
  const { evidenceCoverage, window, topQueries, topPages } = result.data
  assert.equal(window.traffic.dates, 1)
  assert.deepEqual(window.queries, {
    firstDate: first,
    lastDate: b.Date,
    latestReportedDate: b.Date,
    dates: 2,
    missingDays: null,
    undatedRows: 1,
  })
  assert.deepEqual(evidenceCoverage.GetQueryStats, {
    status: 'partial',
    received: 4,
    used: 4,
    shown: 1,
  })
  assert.deepEqual(evidenceCoverage.GetPageStats, {
    status: 'partial',
    received: 2,
    used: 2,
    shown: 1,
  })
  assert.deepEqual(topQueries, [
    {
      key: 'binding',
      clicks: 5,
      impressions: 20,
      avgImpressionPosition: 5.8,
      ctr: 0.25,
    },
  ])
  assert.equal(topPages[0].avgImpressionPosition, null)
  assert.equal(topPages[0].clicks, 5)
  assert.match(result.coverage.reasons.join(' '), /Included 1 undated/)
})

test('Bing overview withholds stale alerts when the newest crawl date is ambiguous or unusable', async () => {
  const prior = { Date: first, Code4xx: 12, Code5xx: 3 }
  for (const rows of [
    [
      { Date: latest, Code4xx: 0 },
      { Date: latest, Code4xx: 1 },
    ],
    [{ Date: latest, Code4xx: -1 }],
  ]) {
    const result = await run({ GetCrawlStats: [...rows, prior] })
    assert.equal(result.data.window.crawl.lastDate, first)
    assert.equal(result.data.window.crawl.latestReportedDate, latest)
    assert.equal(result.data.crawl[0].code4xx, 12)
    assert.deepEqual(result.findings, [])
    assert.match(result.coverage.reasons.join(' '), /No current alert/)
  }
  const usable = await run({
    GetCrawlStats: [prior, { Date: latest, Code5xx: 4 }],
  })
  assert.equal(usable.findings.length, 1)
  assert.match(usable.findings[0].observation, /2026-12-01.*unknown.*4/)
})

test('Bing overview distinguishes unavailable data from complete reads scoped to the delivered dates', async () => {
  const unusable = await run({
    GetRankAndTrafficStats: [{ Date: first, Clicks: 0 }],
    GetQueryStats: null,
  })
  assert.equal(unusable.coverage.status, 'unavailable')
  assert.equal(
    unusable.data.evidenceCoverage.GetRankAndTrafficStats.status,
    'invalid',
  )
  assert.equal(unusable.data.totals.clicks, null)
  assert.equal(unusable.data.window.traffic.missingDays, null)
  const complete = await run({
    GetRankAndTrafficStats: [traffic, { ...observed, Date: next }],
    GetPageStats: [{ ...traffic, Query: siteUrl, AvgImpressionPosition: 2 }],
    GetQueryStats: [{ ...observed, Query: 'journal' }],
    GetCrawlStats: [{ Date: first, Code4xx: 0, Code5xx: 0 }],
    GetCrawlIssues: [{ Url: siteUrl, HttpCode: 404 }],
  })
  assert.equal(complete.coverage.status, 'complete')
  assert.equal(complete.data.window.traffic.missingDays, 0)
  assert.equal(complete.data.topQueries[0].ctr, null)
  assert.match(complete.coverage.notes.join(' '), /Keep them separate/)
})

test('Bing overview rejects an absent response envelope and keeps a null value separate', async () => {
  const result = await run({
    GetRankAndTrafficStats: Response.json({ message: envelope }),
    GetQueryStats: null,
    GetPageStats: [{ ...traffic, Query: siteUrl }],
  })
  const { evidenceCoverage, totals, failures } = result.data
  assert.equal(evidenceCoverage.GetRankAndTrafficStats.status, 'invalid')
  assert.equal(evidenceCoverage.GetQueryStats.status, 'missing')
  assert.equal(totals.clicks, null)
  assert.deepEqual(failures, ['GetRankAndTrafficStats'])
  assert.equal(result.data.topPages[0].clicks, 1)
})

test('Bing overview withholds unsafe aggregates and rates without erasing source days or other keys', async () => {
  const huge = { Date: first, Clicks: 0, Impressions: Number.MAX_SAFE_INTEGER }
  const week = { ...traffic, Date: '2026-12-06' }
  const result = await run({
    GetRankAndTrafficStats: [huge, { ...traffic, Date: next }],
    GetQueryStats: [
      { ...huge, Query: 'oversized' },
      { ...week, Query: 'oversized' },
      { ...week, Query: 'normal', AvgImpressionPosition: 4 },
    ],
  })
  const { daily, totals, topQueries, evidenceCoverage } = result.data
  assert.equal(daily.length, 2)
  assert.deepEqual(totals, { clicks: 1, impressions: null, ctr: null, days: 2 })
  assert.deepEqual(
    topQueries.map((x) => x.key),
    ['normal'],
  )
  assert.equal(evidenceCoverage.GetRankAndTrafficStats.status, 'partial')
  assert.equal(evidenceCoverage.GetQueryStats.used, 1)
  assert.match(result.coverage.reasons.join(' '), /safe integer/)
})
