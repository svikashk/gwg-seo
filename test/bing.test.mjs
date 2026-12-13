import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listReports, runReport, summarizeBingKeywords } from '../dist/index.js'

const env = { BING_WEBMASTER_API_KEY: 'bing-test-key' }
const SITE = 'https://acme.example/'
const msDate = (day) => `/Date(${Date.parse(`${day}T00:00:00Z`)}-0700)/`
const NEVER = '/Date(-62135596800000)/'

/** Fixture fetch: handler(method, params) returns the `d` value. */
function bing(handler) {
  const calls = []
  const fetch = async (input, options = {}) => {
    const url = new URL(input)
    assert.equal(options.redirect, 'error')
    assert.equal(url.hostname, 'ssl.bing.com')
    assert.equal(url.pathname.startsWith('/webmaster/api.svc/json/'), true)
    assert.equal(url.searchParams.get('apikey'), 'bing-test-key')
    const method = url.pathname.split('/').pop()
    const params = Object.fromEntries(
      [...url.searchParams].filter(([k]) => k !== 'apikey'),
    )
    calls.push({ method, params })
    const d = handler(method, params)
    if (d instanceof Response) return d
    return Response.json({ d })
  }
  return {
    calls,
    ctx: { env, fetch, now: new Date('2026-12-01T00:00:00Z') },
  }
}

const weeks = (start, values) =>
  values.map((v, i) => {
    const day = new Date(Date.parse(`${start}T00:00:00Z`) + i * 7 * 86400000)
    return {
      Date: msDate(day.toISOString().slice(0, 10)),
      Impressions: v,
      BroadImpressions: v * 2,
    }
  })

test('bing reports are registered with categories and requirements', () => {
  const ids = Object.fromEntries(listReports().map((r) => [r.id, r]))
  assert.equal(ids['bing.keywords'].category, 'keywords')
  assert.equal(ids['bing.index-check'].category, 'index')
  assert.equal(ids['bing.backlinks'].category, 'keywords')
  assert.equal(ids['bing.query-pages'].category, 'search')
  for (const id of [
    'bing.keywords',
    'bing.index-check',
    'bing.backlinks',
    'bing.query-pages',
  ])
    assert.deepEqual(ids[id].requires, ['bing-webmaster'])
})

test('bing.keywords: weekly history, 12-week trend, related sorted', async () => {
  // 13 weeks: the oldest (999) must fall outside the 12-week trend.
  const stats = weeks(
    '2026-08-30',
    [999, 10, 10, 10, 10, 10, 10, 20, 20, 20, 20, 20, 20],
  )
  const { calls, ctx } = bing((method) => {
    if (method === 'GetKeywordStats') return [...stats].reverse()
    if (method === 'GetRelatedKeywords')
      return [
        { Query: 'crm tools', Impressions: 50, BroadImpressions: 80 },
        { Query: 'Best CRM', Impressions: 90, BroadImpressions: 120 },
        { Query: 'crm software', Impressions: 500, BroadImpressions: 900 },
        { Query: 'crm apps', Impressions: 50, BroadImpressions: 95 },
      ]
  })
  const r = await runReport(
    'bing.keywords',
    { keywords: ['CRM Software'], limit: 2 },
    ctx,
  )
  assert.deepEqual(calls.map((c) => c.method).sort(), [
    'GetKeywordStats',
    'GetRelatedKeywords',
  ])
  const stat = calls.find((c) => c.method === 'GetKeywordStats')
  assert.deepEqual(stat.params, {
    q: 'crm software',
    country: 'us',
    language: 'en-US',
  })
  const rel = calls.find((c) => c.method === 'GetRelatedKeywords')
  assert.deepEqual(rel.params, {
    q: 'crm software',
    country: 'us',
    language: 'en-US',
    startDate: '2026-09-02',
    endDate: '2026-12-01',
  })
  const k = r.data.keywords[0]
  assert.equal(k.keyword, 'crm software')
  assert.equal(k.weeks, 13)
  assert.deepEqual(k.latestWeek, {
    date: '2026-11-22',
    impressions: 20,
    broadImpressions: 40,
  })
  assert.equal(k.last12Weeks.length, 12)
  assert.deepEqual(k.trend12Weeks, {
    firstHalfImpressions: 60,
    secondHalfImpressions: 120,
    changePct: 100,
  })
  assert.deepEqual(k.related, [
    { keyword: 'best crm', impressions: 90, broadImpressions: 120 },
    { keyword: 'crm apps', impressions: 50, broadImpressions: 95 },
  ])
  assert.equal(k.relatedTotal, 3)
  assert.ok(r.coverage.reasons.some((x) => /not Google search volume/.test(x)))
  assert.ok(r.coverage.reasons.some((x) => /Kept 2 of 3 related/.test(x)))
})

test('bing.keywords: no data is unavailable; related:false skips the call', async () => {
  const { calls, ctx } = bing(() => null)
  const r = await runReport(
    'bing.keywords',
    {
      keywords: ['zzq widget'],
      related: false,
      country: 'GB',
      language: 'en-GB',
    },
    ctx,
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.deepEqual(calls, [
    {
      method: 'GetKeywordStats',
      params: { q: 'zzq widget', country: 'gb', language: 'en-GB' },
    },
  ])
  assert.equal(r.data.keywords[0].trend12Weeks, null)
})

test('bing.keywords: validation and malformed rows', async () => {
  const { ctx } = bing(() => [
    { Date: msDate('2026-11-01'), Impressions: 'lots' },
  ])
  await assert.rejects(
    runReport(
      'bing.keywords',
      { keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) },
      ctx,
    ),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(runReport('bing.keywords', { keywords: ['crm'] }, ctx), {
    code: 'BING_WEBMASTER_RESPONSE',
    message: /GetKeywordStats.*Impressions is not a number/,
  })
  const notList = bing(() => ({ oops: true }))
  await assert.rejects(
    runReport('bing.keywords', { keywords: ['crm'] }, notList.ctx),
    { code: 'BING_WEBMASTER_RESPONSE', message: /expected a list/ },
  )
})

test('summarizeBingKeywords is pure and reusable', () => {
  const out = summarizeBingKeywords(
    { crm: weeks('2026-11-01', [5, 7]) },
    { crm: [{ Query: 'crm', Impressions: 1 }] },
  )
  assert.equal(out[0].weeks, 2)
  assert.equal(out[0].trend12Weeks, null)
  assert.deepEqual(out[0].related, [])
})

test('bing.index-check: crawl facts, stale and error findings', async () => {
  const info = {
    'https://acme.example/ok': {
      Url: 'https://acme.example/ok',
      HttpStatus: 200,
      LastCrawledDate: msDate('2026-11-20'),
      DiscoveryDate: msDate('2026-01-05'),
      DocumentSize: 34567,
      AnchorCount: 12,
      IsPage: true,
    },
    'https://acme.example/gone': {
      Url: 'https://acme.example/gone',
      HttpStatus: 404,
      LastCrawledDate: msDate('2026-08-01'),
      DiscoveryDate: msDate('2025-03-01'),
      DocumentSize: 0,
      AnchorCount: 0,
      IsPage: true,
    },
    'https://acme.example/new': null,
    'https://acme.example/empty': {
      HttpStatus: 0,
      LastCrawledDate: NEVER,
      DiscoveryDate: NEVER,
    },
  }
  const { calls, ctx } = bing((method, params) => {
    assert.equal(method, 'GetUrlInfo')
    return info[params.url]
  })
  const r = await runReport(
    'bing.index-check',
    { siteUrl: SITE, urls: Object.keys(info) },
    ctx,
  )
  assert.deepEqual(calls[0], {
    method: 'GetUrlInfo',
    params: { siteUrl: SITE, url: 'https://acme.example/ok' },
  })
  assert.deepEqual(r.data.summary, {
    checked: 4,
    knownToBing: 2,
    unknownToBing: 2,
    errorStatus: 1,
    staleCrawl: 1,
    failed: 0,
  })
  const ok = r.data.urls[0]
  assert.equal(ok.daysSinceCrawl, 11)
  assert.equal(ok.discovered, '2026-01-05')
  assert.equal(ok.documentSize, 34567)
  assert.equal(ok.anchorCount, 12)
  assert.equal(ok.indexed, null)
  assert.match(ok.evidence, /does not prove/)
  assert.equal(r.data.urls[3].lastCrawled, null)
  assert.deepEqual(
    r.findings.map((f) => [f.code, f.url]),
    [
      ['bing-crawl-error-status', 'https://acme.example/gone'],
      ['bing-not-crawled-recently', 'https://acme.example/gone'],
    ],
  )
  assert.match(r.findings[1].observation, /122 days/)
})

test('bing.index-check: nothing known is unavailable; API errors per URL', async () => {
  const { ctx } = bing((_m, params) =>
    params.url.endsWith('/bad') ? new Response('no', { status: 400 }) : null,
  )
  const r = await runReport(
    'bing.index-check',
    {
      siteUrl: SITE,
      urls: ['https://acme.example/a', 'https://acme.example/bad'],
    },
    ctx,
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.equal(r.data.failures.length, 1)
  assert.equal(r.data.failures[0].url, 'https://acme.example/bad')
})

test('bing.index-check: malformed responses and input limits', async () => {
  const { ctx } = bing(() => [{ HttpStatus: 200 }])
  await assert.rejects(
    runReport('bing.index-check', { siteUrl: SITE, urls: [`${SITE}a`] }, ctx),
    {
      code: 'BING_WEBMASTER_RESPONSE',
      message: /GetUrlInfo.*expected an object/,
    },
  )
  const bad = bing(() => ({ HttpStatus: '200' }))
  await assert.rejects(
    runReport(
      'bing.index-check',
      { siteUrl: SITE, urls: [`${SITE}a`] },
      bad.ctx,
    ),
    { code: 'BING_WEBMASTER_RESPONSE', message: /HttpStatus/ },
  )
  await assert.rejects(
    runReport(
      'bing.index-check',
      {
        siteUrl: SITE,
        urls: Array.from({ length: 51 }, (_, i) => `${SITE}${i}`),
      },
      ctx,
    ),
    { code: 'INVALID_INPUT' },
  )
})

const A = 'https://acme.example/pricing'
const B = 'https://acme.example/old-guide'
const C = 'https://acme.example/about'
test('bing.backlinks: pages, referring domains, anchors, missing target', async () => {
  const { calls, ctx } = bing((method, params) => {
    if (method === 'GetLinkCounts')
      return params.page === '0'
        ? {
            Links: [
              { Url: B, Count: 3 },
              { Url: A, Count: 5 },
            ],
            TotalPages: 2,
          }
        : { Links: [{ Url: C, Count: 1 }], TotalPages: 2 }
    if (method === 'GetUrlLinks') {
      if (params.link === A)
        return {
          Details: [
            {
              AnchorText: 'Acme CRM',
              Url: 'https://blog.widgets.example/post',
            },
            { AnchorText: 'acme crm ', Url: 'https://www.news.example/x' },
            { AnchorText: 'pricing', Url: 'https://blog.widgets.example/two' },
          ],
          TotalPages: 1,
        }
      return {
        Details: [{ AnchorText: '', Url: 'https://blog.widgets.example/old' }],
        TotalPages: 4,
      }
    }
    if (method === 'GetUrlInfo')
      return {
        HttpStatus: params.url === B ? 404 : 200,
        LastCrawledDate: msDate('2026-11-01'),
      }
  })
  const r = await runReport(
    'bing.backlinks',
    { siteUrl: SITE, topTargets: 2, checkTargets: true },
    ctx,
  )
  assert.deepEqual(
    calls.filter((c) => c.method === 'GetLinkCounts').map((c) => c.params),
    [
      { siteUrl: SITE, page: '0' },
      { siteUrl: SITE, page: '1' },
    ],
  )
  assert.deepEqual(
    calls.filter((c) => c.method === 'GetUrlLinks').map((c) => c.params),
    [
      { siteUrl: SITE, link: A, page: '0' },
      { siteUrl: SITE, link: B, page: '0' },
    ],
  )
  assert.deepEqual(r.data.summary, {
    linkedPages: 3,
    inboundLinks: 9,
    sampledLinks: 4,
    referringDomains: 2,
  })
  assert.deepEqual(r.data.topLinkedPages[0], { url: A, inboundLinks: 5 })
  assert.deepEqual(r.data.topReferringDomains, [
    { domain: 'blog.widgets.example', links: 3, targets: 2 },
    { domain: 'news.example', links: 1, targets: 1 },
  ])
  assert.deepEqual(r.data.anchorText[0], {
    anchor: 'acme crm',
    links: 2,
    share: 0.5,
  })
  assert.deepEqual(
    r.findings.map((f) => [f.code, f.url]),
    [['bing-links-to-missing-page', B]],
  )
  assert.ok(r.coverage.reasons.some((x) => /capped at 1 result page/.test(x)))
})

test('bing.backlinks: no links is unavailable without detail calls', async () => {
  const { calls, ctx } = bing(() => null)
  const r = await runReport('bing.backlinks', { siteUrl: SITE }, ctx)
  assert.equal(r.coverage.status, 'unavailable')
  assert.deepEqual(
    calls.map((c) => c.method),
    ['GetLinkCounts'],
  )
  assert.deepEqual(r.findings, [])
})

test('bing.backlinks: malformed link rows and input limits', async () => {
  const { ctx } = bing(() => ({ Links: [{ Count: 2 }], TotalPages: 1 }))
  await assert.rejects(runReport('bing.backlinks', { siteUrl: SITE }, ctx), {
    code: 'BING_WEBMASTER_RESPONSE',
    message: /GetLinkCounts.*no Url/,
  })
  const notList = bing(() => ({ Links: 'x', TotalPages: 1 }))
  await assert.rejects(
    runReport('bing.backlinks', { siteUrl: SITE }, notList.ctx),
    {
      code: 'BING_WEBMASTER_RESPONSE',
    },
  )
  await assert.rejects(
    runReport('bing.backlinks', { siteUrl: SITE, topTargets: 26 }, ctx),
    { code: 'INVALID_INPUT' },
  )
})

test('bing.query-pages: top queries, per-page shares, split finding', async () => {
  const { calls, ctx } = bing((method, params) => {
    if (method === 'GetQueryStats')
      return [
        { Query: 'acme pricing', Impressions: 300, Date: msDate('2026-11-01') },
        { Query: 'acme pricing', Impressions: 100, Date: msDate('2026-11-08') },
        { Query: 'acme login', Impressions: 200 },
        { Query: 'acme jobs', Impressions: 10 },
      ]
    if (method === 'GetQueryPageStats')
      return params.query === 'acme pricing'
        ? [
            {
              Query: A,
              Clicks: 10,
              Impressions: 120,
              AvgImpressionPosition: 2,
            },
            { Query: A, Clicks: 2, Impressions: 80, AvgImpressionPosition: 4 },
            { Query: C, Clicks: 1, Impressions: 100, AvgImpressionPosition: 6 },
            { Query: B, Clicks: 0, Impressions: 20, AvgImpressionPosition: 9 },
          ]
        : [
            {
              Url: `${SITE}login`,
              Clicks: 50,
              Impressions: 200,
              AvgImpressionPosition: 1,
            },
          ]
  })
  const r = await runReport(
    'bing.query-pages',
    { siteUrl: SITE, topQueries: 2 },
    ctx,
  )
  assert.deepEqual(calls[0], {
    method: 'GetQueryStats',
    params: { siteUrl: SITE },
  })
  assert.deepEqual(
    calls.slice(1).map((c) => c.params),
    [
      { siteUrl: SITE, query: 'acme pricing' },
      { siteUrl: SITE, query: 'acme login' },
    ],
  )
  const q = r.data.queries[0]
  assert.equal(q.impressions, 320)
  assert.equal(q.clicks, 13)
  assert.deepEqual(q.pages[0], {
    url: A,
    clicks: 12,
    impressions: 200,
    share: 0.625,
    ctr: 0.06,
    avgImpressionPosition: 2.8,
  })
  assert.equal(q.pages[1].share, 0.3125)
  assert.equal(q.split, true)
  assert.equal(r.data.queries[1].split, false)
  assert.deepEqual(r.data.summary, { queries: 2, withData: 2, split: 1 })
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ['bing-query-split'],
  )
  assert.match(r.findings[0].observation, /63%.*31%/)
})

test('bing.query-pages: explicit queries with no data are unavailable', async () => {
  const { calls, ctx } = bing(() => [])
  const r = await runReport(
    'bing.query-pages',
    { siteUrl: SITE, queries: ['acme widgets', 'acme widgets'] },
    ctx,
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.deepEqual(calls, [
    {
      method: 'GetQueryPageStats',
      params: { siteUrl: SITE, query: 'acme widgets' },
    },
  ])
})

test('bing.query-pages: malformed rows and input limits', async () => {
  const { ctx } = bing(() => [{ Query: 'not a url', Impressions: 5 }])
  await assert.rejects(
    runReport('bing.query-pages', { siteUrl: SITE, queries: ['acme'] }, ctx),
    { code: 'BING_WEBMASTER_RESPONSE', message: /no page URL/ },
  )
  await assert.rejects(
    runReport(
      'bing.query-pages',
      { siteUrl: SITE, queries: Array.from({ length: 21 }, (_, i) => `q${i}`) },
      ctx,
    ),
    { code: 'INVALID_INPUT' },
  )
})

test('bing.keywords preserves history or suggestions when another method fails', async () => {
  const series = weeks(
    '2026-08-30',
    [900, 20, 25, 30, 25, 30, 20, 30, 35, 40, 45, 50, 40],
  )
  const { ctx } = bing((method, { q }) => {
    if (q === 'seed trays')
      return method === 'GetKeywordStats'
        ? series
        : new Response('private provider response', { status: 503 })
    if (q === 'peat-free plugs')
      return method === 'GetKeywordStats'
        ? [{ Date: 'invalid', Impressions: 2 }]
        : [{ Query: 'plugs', Impressions: 10 }]
    if (q === 'garden tools')
      return method === 'GetKeywordStats' ? series : [{ Impressions: 5 }]
    if (q === 'supplies') throw Error('private network detail')
    return []
  })
  const r = await runReport(
    'bing.keywords',
    { keywords: ['seed trays', 'peat-free plugs', 'garden tools', 'supplies'] },
    ctx,
  )
  assert.equal(r.coverage.status, 'partial')
  assert.equal(r.data.failures.length, 4)
  assert.match(r.data.failures[0].error, /GetRelatedKeywords.*503/)
  assert.match(r.data.failures[1].error, /GetKeywordStats.*Date/)
  assert.match(r.data.failures[2].error, /GetRelatedKeywords.*Query/)
  assert.match(r.data.failures[3].error, /GetKeywordStats.*GetRelatedKeywords/)
  assert.doesNotMatch(
    JSON.stringify(r),
    /private provider|private network|bing-test-key/,
  )
  const [seeds, plugs, tools] = r.data.keywords
  assert.equal(r.data.keywords.length, 3)
  assert.equal(seeds.weeks, 13)
  assert.equal(seeds.trend12Weeks.changePct, 60)
  assert.deepEqual(seeds.related, [])
  assert.equal(plugs.latestWeek, null)
  assert.equal(plugs.trend12Weeks, null)
  assert.equal(plugs.related[0].keyword, 'plugs')
  assert.equal(tools.weeks, 13)
})

test('bing.keywords preserves unusual seed names and propagates total network and credential failure', async () => {
  const terms = ['__proto__', 'constructor', 'toString']
  const { ctx } = bing(() => weeks('2026-11-01', [1]))
  const r = await runReport(
    'bing.keywords',
    { keywords: terms, related: false },
    ctx,
  )
  assert.deepEqual(
    r.data.keywords.map((s) => s.keyword),
    ['__proto__', 'constructor', 'tostring'],
  )
  assert.equal(
    summarizeBingKeywords({ constructor: weeks('2026-11-01', [1]) })[0].weeks,
    1,
  )
  const input = { keywords: ['seed trays'] }
  const net = bing(() => {
    throw Error('private network detail')
  })
  await assert.rejects(runReport('bing.keywords', input, net.ctx), {
    code: 'BING_WEBMASTER_NETWORK',
  })
  await assert.rejects(
    runReport('bing.keywords', input, {
      env: {},
      fetch: () => assert.fail('no credentials'),
    }),
    { code: 'CREDENTIAL_MISSING' },
  )
})
test('bing.query-pages skips an unusable query as a unit while keeping healthy queries and split evidence', async () => {
  const page = (suffix, Impressions, Clicks) => ({
    Page: SITE + suffix,
    Impressions,
    Clicks,
  })
  const { ctx } = bing((_method, { query }) => {
    if (query === 'sizes') return [page('guide', 80, 8), page('product', 20, 1)]
    if (query === 'samples')
      return [page('samples', 12, 2), { Clicks: 2, Impressions: 6 }]
    if (query === 'network') throw Error('private transport data')
    return new Response('private body', { status: 503 })
  })
  const r = await runReport(
    'bing.query-pages',
    { siteUrl: SITE, queries: ['sizes', 'samples', 'network', 'beds'] },
    ctx,
  )
  assert.equal(r.coverage.status, 'partial')
  assert.deepEqual(r.data.summary, { queries: 1, withData: 1, split: 1 })
  assert.equal(r.data.queries[0].impressions, 100)
  assert.deepEqual(
    r.data.failures.map((f) => f.query),
    ['samples', 'network', 'beds'],
  )
  assert.doesNotMatch(
    JSON.stringify(r),
    /private body|private transport|bing-test-key/,
  )
})
test('bing.query-pages distinguishes zero clicks, zero impressions and an undefined share', async () => {
  const { ctx } = bing((_method, { query }) => [
    { Url: `${SITE}guide`, Clicks: 0, Impressions: query === 'some' ? 45 : 0 },
    { Url: `${SITE}archive`, Clicks: 0, Impressions: 0 },
  ])
  const r = await runReport(
    'bing.query-pages',
    { siteUrl: SITE, queries: ['none', 'some'] },
    ctx,
  )
  const [none, some] = r.data.queries
  assert.deepEqual(
    none.pages.map((p) => [p.share, p.ctr]),
    [
      [null, null],
      [null, null],
    ],
  )
  assert.deepEqual(
    some.pages.map((p) => [p.share, p.ctr]),
    [
      [1, 0],
      [0, null],
    ],
  )
  assert.equal(r.findings.length, 0)
  assert.ok(r.coverage.reasons.some((s) => s.includes('no impressions')))
})
