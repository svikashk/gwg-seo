import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

const siteUrl = 'https://books.example/'
const guide = `${siteUrl}guide`
const other = `${siteUrl}other`
const press = 'https://press.example/'
const hidden = 'PRIVATE_API_FIXTURE'
async function check(id, params, respond) {
  const calls = []
  const result = await runReport(
    id,
    { siteUrl, ...params },
    {
      now: new Date('2026-12-13T00:00:00Z'),
      env: { BING_WEBMASTER_API_KEY: hidden },
      fetch: async (input) => {
        const u = new URL(input)
        const method = u.pathname.split('/').at(-1)
        const options = Object.fromEntries(u.searchParams)
        calls.push({ method, page: options.page })
        const d = respond(method, options)
        return d instanceof Response ? d : Response.json({ d })
      },
    },
  )
  assert.ok(!JSON.stringify(result).includes(hidden))
  return { ...result, calls }
}
test('Bing index checks isolate invalid, future and unreachable records without turning them into unindexed pages', async () => {
  const urls = [
    'ok',
    'bad',
    'future',
    'unknown',
    'offline',
    'empty',
    'status',
  ].map((k) => siteUrl + k)
  const result = await check('bing.index-check', { urls }, (_, p) => {
    switch (p.url.split('/').at(-1)) {
      case 'ok':
        return { HttpStatus: 200, LastCrawledDate: '2026-09-14' }
      case 'bad':
        return { HttpStatus: 600 }
      case 'future':
        return { LastCrawledDate: '2026-12-14' }
      case 'unknown':
        return { LastCrawledDate: '2026-02-29', DiscoveryDate: '2026-99-99' }
      case 'offline':
        throw Error(hidden)
      case 'status':
        return { HttpStatus: 404 }
      default:
        return null
    }
  })
  assert.deepEqual(result.data.summary, {
    checked: 7,
    knownToBing: 2,
    unknownToBing: 2,
    errorStatus: 1,
    staleCrawl: 1,
    failed: 3,
  })
  assert.deepEqual(
    result.data.urls.map((r) => r.daysSinceCrawl),
    [90, null, null, null],
  )
  assert.ok(result.data.urls.every((r) => r.indexed === null))
  assert.match(result.data.urls.at(-1).evidence, /without a crawl/)
})
test('Bing link pagination counts completed pages and distinguishes missing Count, zero, and unavailable status', async () => {
  const result = await check(
    'bing.backlinks',
    { maxPages: 1, checkTargets: true },
    (method) => {
      if (method === 'GetLinkCounts')
        return {
          TotalPages: 2,
          Links: [
            { Url: guide, Count: 0 },
            { Url: other },
            { Url: other, Count: -1 },
            { Url: other, Count: 1.5 },
          ],
        }
      if (method === 'GetUrlInfo') return { HttpStatus: '404' }
      return null
    },
  )
  assert.deepEqual(result.data.pagination, {
    pagesRead: 1,
    reportedPages: 2,
    skippedRows: 3,
  })
  assert.deepEqual(result.data.topLinkedPages, [
    { url: guide, inboundLinks: 0 },
  ])
  assert.deepEqual(result.data.checkedTargets, [
    { url: guide, httpStatus: null },
  ])
  assert.deepEqual(
    result.data.failures.map((f) => f.method),
    ['GetLinkCounts', 'GetUrlInfo'],
  )
  assert.deepEqual(result.findings, [])
  assert.match(result.coverage.reasons.join(' '), /Read 1 of 2/)
  assert.equal(result.calls.length, 3)
  await assert.rejects(
    check('bing.backlinks', {}, () => ({
      TotalPages: 1,
      Links: [{ Url: guide }],
    })),
    { code: 'BING_WEBMASTER_RESPONSE', message: /Count/ },
  )
})
test('Bing retains earlier count and detail pages across mixed server failures and incomplete link rows', async () => {
  const result = await check(
    'bing.backlinks',
    { maxPages: 3, linkPages: 3, checkTargets: true },
    (method, p) => {
      if (p.page === '1') return new Response(hidden, { status: 503 })
      if (method === 'GetLinkCounts')
        return { TotalPages: 3, Links: [{ Url: guide, Count: 10 }] }
      if (method === 'GetUrlLinks')
        return {
          TotalPages: 3,
          Details: [{ Url: press, AnchorText: 'Bikes' }, { Url: 'bad' }, null],
        }
      return { HttpStatus: 410 }
    },
  )
  assert.equal(result.calls.length, 5)
  assert.deepEqual(result.data.summary, {
    linkedPages: 1,
    inboundLinks: 10,
    sampledLinks: 1,
    referringDomains: 1,
  })
  assert.deepEqual(result.data.targets[0].sources, [
    { source: press, anchor: 'Bikes' },
  ])
  assert.equal(result.data.pagination.skippedRows, 2)
  assert.deepEqual(
    result.data.failures.map((f) => f.method),
    ['GetLinkCounts', 'GetUrlLinks'],
  )
  assert.equal(result.findings[0].code, 'bing-links-to-missing-page')
  assert.match(result.coverage.reasons.join(' '), /Read 1 of 3/)
})
test('Bing surfaces unexpected empty pages and caps displayed details without changing anchor share', async () => {
  const result = await check(
    'bing.backlinks',
    { maxRows: 1, linkPages: 2 },
    (method, p) => {
      if (method === 'GetLinkCounts')
        return { TotalPages: 1, Links: [{ Url: guide, Count: 4 }] }
      if (p.page === '1') return null
      return {
        TotalPages: 2,
        Details: [
          { Url: press, AnchorText: 'A' },
          { Url: `${press}a`, AnchorText: 'B' },
        ],
      }
    },
  )
  assert.equal(result.data.targets[0].sources.length, 1)
  assert.equal(result.data.anchorText[0].share, 0.5)
  assert.match(result.data.failures[0].error, /empty page/)
  assert.match(result.coverage.reasons.join(' '), /full detail sample/)
})
test('Bing withholds duplicate days and duplicate query-weeks, retaining legitimate decimal positions and other keys', async () => {
  const day = '2026-12-07'
  const r = { Clicks: 1, Impressions: 10, Date: day }
  const byMethod = {
    GetRankAndTrafficStats: [
      r,
      { ...r, Clicks: 2 },
      { ...r, Date: '2026-02-29' },
      { ...r, Date: '2026-12-08', Clicks: 0.5 },
      { ...r, Date: '2026-12-09' },
    ],
    GetQueryStats: [
      { ...r, Query: 'a' },
      { ...r, Query: 'a' },
      { ...r, Query: 'b', AvgImpressionPosition: 2.5 },
      { ...r, Query: '   ' },
    ],
    GetPageStats: [
      { ...r, Query: 'not a URL' },
      { ...r, Query: guide, AvgImpressionPosition: 7.4 },
    ],
    GetCrawlStats: [
      { Date: day, Code4xx: 3 },
      { Date: day, Code4xx: 0 },
      { Date: '2026-12-14', Code4xx: 1 },
      { Date: '2026-12-13', Code4xx: -2 },
    ],
    GetCrawlIssues: [
      {},
      { Url: 'bad', HttpCode: 404 },
      { Url: other, HttpCode: 410, InLinks: -1 },
    ],
  }
  const result = await check('bing.overview', {}, (m) => byMethod[m])
  assert.deepEqual(result.data.totals, {
    clicks: 1,
    impressions: 10,
    days: 1,
    ctr: 0.1,
  })
  assert.equal(result.data.topQueries.length, 1)
  assert.equal(result.data.topQueries[0].avgImpressionPosition, 2.5)
  assert.equal(result.data.topPages.length, 1)
  assert.equal(result.data.topPages[0].avgImpressionPosition, 7.4)
  assert.deepEqual(result.data.crawl, [])
  assert.deepEqual(result.data.crawlIssues, [
    { url: other, httpCode: 410, issues: null, inLinks: null },
  ])
  assert.deepEqual(result.findings, [])
  assert.match(result.coverage.reasons.join(' '), /Withheld 6 rows/)
})
