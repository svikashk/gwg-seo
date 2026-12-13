import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { LocalStore, listReports, runReport } from '../dist/index.js'

const env = {
  DATAFORSEO_LOGIN: 'login@example.com',
  DATAFORSEO_PASSWORD: 'test-only-secret',
  BING_WEBMASTER_API_KEY: 'bing-test-key',
}
const basic = `Basic ${Buffer.from('login@example.com:test-only-secret').toString('base64')}`
let dir, store
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gwg-kw-'))
  store = new LocalStore(dir)
})
after(() => rm(dir, { recursive: true, force: true }))

const envelope = (result, cost = 0.01) => ({
  version: '0.1',
  status_code: 20000,
  status_message: 'Ok.',
  cost,
  tasks: [{ status_code: 20000, status_message: 'Ok.', cost, result }],
})
const kd = (keyword, volume, difficulty, intent = 'informational') => ({
  keyword,
  keyword_info: {
    search_volume: volume,
    cpc: 1.5,
    competition: 0.4,
    competition_level: 'MEDIUM',
  },
  keyword_properties: { keyword_difficulty: difficulty },
  search_intent_info: { main_intent: intent },
})
const serpResult = (keyword) => [
  {
    keyword,
    se_results_count: 1000,
    item_types: ['organic', 'people_also_ask'],
    items: [
      { type: 'people_also_ask', rank_group: 1, rank_absolute: 1 },
      {
        type: 'organic',
        rank_group: 2,
        rank_absolute: 3,
        domain: 'www.example.com',
        url: 'https://www.example.com/a',
        title: 'A',
        description: 'd',
      },
      {
        type: 'organic',
        rank_group: 1,
        rank_absolute: 2,
        domain: 'rival.com',
        url: 'https://rival.com/',
        title: 'R',
        description: 'd',
      },
    ],
  },
]
const dfsResponses = {
  'dataforseo_labs/google/keyword_ideas/live': () =>
    envelope([
      {
        total_count: 3,
        items: [
          kd('crm tools', 5000, 60),
          kd('best crm', 9000, 80, 'commercial'),
          kd('crm for startups', 800, 20),
        ],
      },
    ]),
  'keywords_data/google_ads/search_volume/live': () =>
    envelope([
      {
        keyword: 'crm',
        search_volume: 100000,
        cpc: 20,
        competition: 'HIGH',
        competition_index: 90,
        monthly_searches: [{ year: 2026, month: 10, search_volume: 99000 }],
      },
    ]),
  'dataforseo_labs/google/ranked_keywords/live': () =>
    envelope([
      {
        total_count: 500,
        items: [
          {
            keyword_data: kd('crm', 100000, 90),
            ranked_serp_element: {
              serp_item: {
                rank_group: 7,
                rank_absolute: 9,
                url: 'https://example.com/crm',
                etv: 1200,
              },
            },
          },
        ],
      },
    ]),
  'dataforseo_labs/google/domain_intersection/live': (task) =>
    envelope([
      {
        items: [
          {
            keyword_data: kd(`gap ${task.target1}`, 300, 30),
            first_domain_serp_element: {
              rank_group: 4,
              url: `https://${task.target1}/x`,
            },
            second_domain_serp_element: null,
          },
          {
            keyword_data: kd('shared gap', 700, 40),
            first_domain_serp_element: {
              rank_group: 2,
              url: `https://${task.target1}/y`,
            },
          },
        ],
      },
    ]),
  'dataforseo_labs/google/domain_rank_overview/live': () =>
    envelope([
      {
        items: [
          {
            metrics: {
              organic: { count: 1200, etv: 3400, pos_1: 10 },
              paid: { count: 3 },
            },
          },
        ],
      },
    ]),
  'dataforseo_labs/google/competitors_domain/live': () =>
    envelope([
      {
        items: [
          { domain: 'example.com', intersections: 1200 },
          {
            domain: 'rival.com',
            avg_position: 12,
            intersections: 300,
            full_domain_metrics: { organic: { etv: 900, count: 4000 } },
          },
        ],
      },
    ]),
  'serp/google/organic/live/advanced': (task) =>
    task.keyword === 'broken'
      ? {
          status_code: 20000,
          tasks: [{ status_code: 40501, status_message: 'Invalid Field' }],
        }
      : envelope(serpResult(task.keyword), 0.002),
  'dataforseo_labs/google/serp_competitors/live': () =>
    envelope([
      {
        items: [
          {
            domain: 'b.com',
            keywords_count: 2,
            avg_position: 5,
            visibility: 0.3,
            etv: 50,
          },
          {
            domain: 'a.com',
            keywords_count: 3,
            avg_position: 4,
            visibility: 0.5,
            etv: 90,
          },
        ],
      },
    ]),
}
const msDate = (day) => `/Date(${Date.parse(`${day}T00:00:00Z`)}-0700)/`
const bingResponses = {
  GetRankAndTrafficStats: [
    { Date: msDate('2026-11-02'), Clicks: 5, Impressions: 100 },
    { Date: msDate('2026-11-01'), Clicks: 3, Impressions: 50 },
  ],
  GetQueryStats: [
    {
      Query: 'crm',
      Clicks: 2,
      Impressions: 40,
      AvgImpressionPosition: 5,
      Date: msDate('2026-10-01'),
    },
    {
      Query: 'crm',
      Clicks: 3,
      Impressions: 60,
      AvgImpressionPosition: 10,
      Date: msDate('2026-10-08'),
    },
    { Query: 'other', Clicks: 1, Impressions: 5, AvgImpressionPosition: 2 },
  ],
  GetPageStats: [
    { Query: 'https://example.com/', Clicks: 8, Impressions: 150 },
  ],
  GetCrawlStats: [
    {
      Date: msDate('2026-11-02'),
      CrawledPages: 40,
      CrawlErrors: 2,
      InIndex: 30,
      Code4xx: 2,
      Code5xx: 0,
    },
  ],
  GetCrawlIssues: [
    {
      Url: 'https://example.com/missing',
      HttpCode: 404,
      Issues: 1,
      InLinks: 3,
    },
  ],
}

const calls = []
async function fakeFetch(input, options = {}) {
  const url = new URL(input)
  assert.equal(options.redirect, 'error')
  if (url.hostname === 'api.dataforseo.com') {
    assert.equal(options.headers.Authorization, basic)
    const path = url.pathname.replace('/v3/', '')
    const [task] = JSON.parse(options.body)
    calls.push({ provider: 'dfs', path, task })
    const handler = dfsResponses[path]
    if (!handler) return new Response('missing', { status: 404 })
    return Response.json(handler(task))
  }
  if (url.hostname === 'ssl.bing.com') {
    assert.equal(url.searchParams.get('apikey'), 'bing-test-key')
    assert.equal(url.searchParams.get('siteUrl'), 'https://example.com/')
    const method = url.pathname.split('/').pop()
    calls.push({ provider: 'bing', method })
    return Response.json({ d: bingResponses[method] })
  }
  if (url.hostname === 'www.googleapis.com') {
    const body = JSON.parse(options.body)
    calls.push({ provider: 'google', body })
    return Response.json({
      rows: [
        {
          keys: ['Crm Tools'],
          clicks: 1,
          impressions: 10,
          ctr: 0.1,
          position: 30,
        },
      ],
    })
  }
  throw new Error(`unexpected ${url}`)
}
const ctx = (extra = {}) => ({
  env,
  fetch: fakeFetch,
  store,
  google: { accessToken: 'test-only-token', fetch: fakeFetch },
  now: new Date('2026-12-01T00:00:00Z'),
  ...extra,
})

test('keyword reports are registered with categories and requirements', () => {
  const ids = Object.fromEntries(listReports().map((r) => [r.id, r]))
  for (const id of [
    'bing.overview',
    'keywords.lists',
    'keywords.ideas',
    'keywords.volume',
    'keywords.new-targets',
    'keywords.domain-rankings',
    'keywords.competitor-only',
    'keywords.domain-summary',
    'keywords.serp',
    'keywords.serp-domains',
    'keywords.live-rank',
  ])
    assert.ok(ids[id], id)
  assert.equal(ids['bing.overview'].category, 'search')
  assert.deepEqual(ids['bing.overview'].requires, ['bing-webmaster'])
  assert.deepEqual(ids['keywords.new-targets'].requires, [
    'dataforseo',
    'google-search-console',
  ])
})

test('paid reports refuse to run without allowPaid and before any request', async () => {
  const before = calls.length
  await assert.rejects(runReport('keywords.ideas', { seeds: ['crm'] }, ctx()), {
    code: 'PAID_CONFIRMATION',
  })
  await assert.rejects(
    runReport('keywords.serp', { keyword: 'crm', allowPaid: false }, ctx()),
    { code: 'PAID_CONFIRMATION' },
  )
  assert.equal(calls.length, before)
})

test('missing credentials and provider errors are machine-readable without secrets', async () => {
  await assert.rejects(
    runReport(
      'keywords.volume',
      { keywords: ['crm'], allowPaid: true },
      ctx({ env: {} }),
    ),
    (e) =>
      e.code === 'CREDENTIAL_MISSING' && /DATAFORSEO_LOGIN/.test(e.message),
  )
  await assert.rejects(
    runReport(
      'bing.overview',
      { siteUrl: 'https://example.com/' },
      ctx({ env: {} }),
    ),
    { code: 'CREDENTIAL_MISSING' },
  )
  const failing = async () => new Response('nope', { status: 401 })
  await assert.rejects(
    runReport(
      'keywords.domain-rankings',
      { domain: 'example.com', allowPaid: true },
      ctx({ fetch: failing }),
    ),
    (e) =>
      e.code === 'DATAFORSEO_API' &&
      /401/.test(e.message) &&
      !e.message.includes('test-only-secret'),
  )
  const badEnvelope = async () =>
    Response.json({ status_code: 40100, status_message: 'Not authorized' })
  await assert.rejects(
    runReport(
      'keywords.domain-rankings',
      { domain: 'example.com', allowPaid: true },
      ctx({ fetch: badEnvelope }),
    ),
    { code: 'DATAFORSEO_API' },
  )
})

test('keywords.ideas returns normalized ideas sorted by volume with cost', async () => {
  const r = await runReport(
    'keywords.ideas',
    { seeds: ['crm', 'CRM'], allowPaid: true, limit: 3 },
    ctx(),
  )
  assert.deepEqual(r.data.seeds, ['crm'])
  assert.equal(r.data.costUsd, 0.01)
  assert.equal(r.data.location_code, 2840)
  assert.deepEqual(
    r.data.keywords.map((k) => k.keyword),
    ['best crm', 'crm tools', 'crm for startups'],
  )
  assert.equal(r.data.keywords[0].intent, 'commercial')
  assert.equal(r.data.keywords[0].difficulty, 80)
  assert.equal(r.coverage.status, 'complete')
  assert.match(r.coverage.notes[0], /estimates/)
  const call = calls.findLast((c) => c.path?.includes('keyword_ideas'))
  assert.deepEqual(call.task.keywords, ['crm'])
})

test('keywords.volume reports volumes and keywords without data', async () => {
  const r = await runReport(
    'keywords.volume',
    {
      keywords: ['crm', 'unknown term'],
      allowPaid: true,
      locationCode: 2826,
      languageCode: 'EN',
    },
    ctx(),
  )
  assert.equal(r.data.keywords[0].searchVolume, 100000)
  assert.equal(r.data.keywords[0].monthlySearches[0].searchVolume, 99000)
  assert.deepEqual(r.data.missing, ['unknown term'])
  assert.equal(r.coverage.status, 'partial')
  assert.match(r.coverage.notes.join(' '), /rounded/)
  const call = calls.findLast((c) => c.path?.includes('search_volume'))
  assert.equal(call.task.location_code, 2826)
  assert.equal(call.task.language_code, 'en')
})

test('keywords.new-targets excludes Search Console queries and shows the score formula', async () => {
  const r = await runReport(
    'keywords.new-targets',
    {
      seeds: ['crm'],
      site: 'sc-domain:example.com',
      allowPaid: true,
      maxDifficulty: 70,
    },
    ctx(),
  )
  assert.equal(r.data.excludedExisting, 1)
  assert.deepEqual(
    r.data.opportunities.map((o) => o.keyword),
    ['crm for startups'],
  )
  assert.equal(r.data.opportunities[0].score, 640)
  assert.match(r.data.scoring.formula, /100 − difficulty/)
  assert.deepEqual(r.data.searchWindow, {
    startDate: '2026-08-31',
    endDate: '2026-11-28',
  })
  const g = calls.findLast((c) => c.provider === 'google')
  assert.deepEqual(g.body.dimensions, ['query'])
  const noSite = await runReport(
    'keywords.new-targets',
    { seeds: ['crm'], allowPaid: true },
    ctx(),
  )
  assert.deepEqual(
    noSite.data.opportunities.map((o) => [o.keyword, o.score]),
    [
      ['crm tools', 2000],
      ['best crm', 1800],
      ['crm for startups', 640],
    ],
  )
  assert.ok(noSite.coverage.reasons.some((x) => /No site provided/.test(x)))
})

test('keywords.domain-rankings normalizes domain and reports truncation', async () => {
  const r = await runReport(
    'keywords.domain-rankings',
    { domain: 'https://www.Example.com/path', allowPaid: true },
    ctx(),
  )
  assert.equal(r.data.domain, 'example.com')
  assert.equal(r.data.keywords[0].position, 7)
  assert.equal(r.data.keywords[0].estimatedTraffic, 1200)
  assert.ok(r.coverage.reasons.some((x) => /1 of 500/.test(x)))
  await assert.rejects(
    runReport(
      'keywords.domain-rankings',
      { domain: 'not a domain', allowPaid: true },
      ctx(),
    ),
    { code: 'INVALID_DOMAIN' },
  )
})

test('keywords.competitor-only merges competitors and sums cost', async () => {
  const r = await runReport(
    'keywords.competitor-only',
    {
      domain: 'example.com',
      competitors: ['rival.com', 'other.com', 'example.com'],
      allowPaid: true,
    },
    ctx(),
  )
  assert.deepEqual(r.data.competitors, ['rival.com', 'other.com'])
  assert.equal(r.data.costUsd, 0.02)
  assert.equal(r.data.keywords[0].keyword, 'shared gap')
  assert.equal(r.data.keywords[0].competitorCount, 2)
  const call = calls.findLast((c) => c.path?.includes('domain_intersection'))
  assert.equal(call.task.target2, 'example.com')
  assert.equal(call.task.intersections, false)
})

test('keywords.domain-summary combines rank overview and competitors', async () => {
  const r = await runReport(
    'keywords.domain-summary',
    { domain: 'example.com', allowPaid: true },
    ctx(),
  )
  assert.equal(r.data.organic.keywords, 1200)
  assert.equal(r.data.organic.pos1, 10)
  assert.deepEqual(
    r.data.competitors.map((c) => c.domain),
    ['rival.com'],
  )
  assert.equal(r.data.costUsd, 0.02)
})

test('keywords.serp and keywords.serp-domains order results deterministically', async () => {
  const serp = await runReport(
    'keywords.serp',
    { keyword: 'crm', allowPaid: true, depth: 10 },
    ctx(),
  )
  assert.deepEqual(
    serp.data.organic.map((o) => o.domain),
    ['rival.com', 'www.example.com'],
  )
  assert.deepEqual(serp.data.features, ['organic', 'people_also_ask'])
  const comp = await runReport(
    'keywords.serp-domains',
    { keywords: ['crm', 'crm software'], allowPaid: true },
    ctx(),
  )
  assert.deepEqual(
    comp.data.domains.map((d) => d.domain),
    ['a.com', 'b.com'],
  )
})

test('keywords.lists manages lists in local storage', async () => {
  await assert.rejects(
    runReport('keywords.lists', { action: 'list' }, ctx({ store: undefined })),
    { code: 'STORE_REQUIRED' },
  )
  const added = await runReport(
    'keywords.lists',
    {
      action: 'add',
      list: 'core',
      keywords: ['CRM', 'crm', 'best  crm', 'broken'],
    },
    ctx(),
  )
  assert.deepEqual(added.data.list.keywords, ['CRM', 'best crm', 'broken'])
  const stored = await store.read('keywords-core')
  assert.deepEqual(stored.keywords, ['CRM', 'best crm', 'broken'])
  const removed = await runReport(
    'keywords.lists',
    { action: 'remove', list: 'core', keywords: ['BEST CRM'] },
    ctx(),
  )
  assert.deepEqual(removed.data.list.keywords, ['CRM', 'broken'])
  const listed = await runReport('keywords.lists', { action: 'list' }, ctx())
  assert.deepEqual(
    listed.data.lists.map((l) => [l.name, l.keywords]),
    [['core', 2]],
  )
  await assert.rejects(
    runReport('keywords.lists', { action: 'show', list: 'nope' }, ctx()),
    { code: 'LIST_MISSING' },
  )
  await assert.rejects(
    runReport(
      'keywords.lists',
      { action: 'add', list: 'Bad Name', keywords: ['x'] },
      ctx(),
    ),
    { code: 'INVALID_INPUT' },
  )
})

test('keywords.live-rank checks a saved list and records failures', async () => {
  await runReport(
    'keywords.lists',
    { action: 'add', list: 'track', keywords: ['crm', 'broken'] },
    ctx(),
  )
  const r = await runReport(
    'keywords.live-rank',
    { domain: 'example.com', list: 'track', allowPaid: true },
    ctx(),
  )
  assert.equal(r.data.summary.checked, 1)
  assert.equal(r.data.keywords[0].position, 2)
  assert.equal(r.data.keywords[0].url, 'https://www.example.com/a')
  assert.equal(r.data.keywords[0].topResult, 'rival.com')
  assert.deepEqual(r.data.failures, [
    { keyword: 'broken', code: 'DATAFORSEO_TASK' },
  ])
  assert.equal(r.data.costUsd, 0.002)
  const miss = await runReport(
    'keywords.live-rank',
    { domain: 'absent.com', keywords: ['crm'], allowPaid: true },
    ctx(),
  )
  assert.equal(miss.findings[0].code, 'not-in-top-results')
  await assert.rejects(
    runReport(
      'keywords.live-rank',
      { domain: 'example.com', allowPaid: true },
      ctx(),
    ),
    { code: 'INVALID_INPUT' },
  )
})

test('bing.overview aggregates weekly buckets and flags crawl errors', async () => {
  const r = await runReport(
    'bing.overview',
    { siteUrl: 'https://example.com/', maxRows: 1 },
    ctx(),
  )
  assert.deepEqual(r.data.totals, {
    clicks: 8,
    impressions: 150,
    ctr: 0.0533,
    days: 2,
  })
  assert.equal(r.data.daily[0].date, '2026-11-01')
  assert.deepEqual(r.data.topQueries, [
    {
      key: 'crm',
      clicks: 5,
      impressions: 100,
      ctr: 0.05,
      avgImpressionPosition: 8,
    },
  ])
  assert.ok(r.coverage.reasons.some((x) => /Kept 1 of 2 queries/.test(x)))
  assert.equal(r.data.crawlIssues[0].httpCode, 404)
  assert.equal(r.findings[0].code, 'bing-crawl-errors')
  const empty = await runReport(
    'bing.overview',
    { siteUrl: 'https://example.com/' },
    ctx({
      fetch: async (input) => {
        assert.ok(new URL(input).searchParams.get('apikey'))
        return Response.json({ d: [] })
      },
    }),
  )
  assert.equal(empty.coverage.status, 'unavailable')
})

test('Bing keeps available sections and distinguishes an omitted metric from zero', async () => {
  const r = await runReport(
    'bing.overview',
    { siteUrl: 'https://example.com/' },
    ctx({
      fetch: async (url) => {
        const name = new URL(url).pathname.split('/').at(-1)
        if (name === 'GetRankAndTrafficStats')
          return new Response(null, { status: 503 })
        if (name === 'GetQueryStats') return Response.json({ d: [null] })
        if (name === 'GetPageStats')
          return Response.json({
            d: [5, -1].map((pos) => ({
              Query: 'https://example.com/',
              Clicks: 0,
              Impressions: 10,
              AvgImpressionPosition: pos,
            })),
          })
        if (name === 'GetCrawlStats')
          return Response.json({
            d: [{ Date: msDate('2026-12-01'), Code4xx: 1 }],
          })
        return Response.json({ d: [] })
      },
    }),
  )
  assert.deepEqual(r.data.failures, ['GetRankAndTrafficStats', 'GetQueryStats'])
  assert.equal(r.data.totals.clicks, null)
  assert.equal(r.data.topPages[0].avgImpressionPosition, null)
  assert.equal(r.data.topPages[0].clicks, 0)
  assert.equal(r.data.crawl[0].code5xx, null)
  assert.match(r.findings[0].observation, /unknown/)
  assert.equal(r.coverage.status, 'partial')
})
