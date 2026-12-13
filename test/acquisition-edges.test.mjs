import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalStore, runReport } from '../dist/index.js'

const env = {
  BING_WEBMASTER_API_KEY: 'fixture',
  DATAFORSEO_LOGIN: 'fixture',
  DATAFORSEO_PASSWORD: 'fixture',
}
const now = new Date('2026-12-13T12:00:00Z')
const siteUrl = 'https://studio.example/'
const site = 'sc-domain:studio.example'
test.beforeEach((t) => {
  const blocked = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('External requests disabled')
  })
  t.after(() => assert.equal(blocked.mock.callCount(), 0))
})
function bing(id, input, fixture) {
  return runReport(`bing.${id}`, input, {
    now,
    env,
    fetch: async (endpoint) => {
      const url = new URL(endpoint)
      return Response.json({
        d: fixture(
          url.pathname.split('/').at(-1),
          Object.fromEntries(url.searchParams),
        ),
      })
    },
  })
}
function research(id, input, fixture, google) {
  return runReport(
    id,
    { ...input, allowPaid: true },
    {
      now,
      env,
      google,
      fetch: async (_, options) => {
        const [task] = JSON.parse(options.body)
        return Response.json({
          status_code: 20000,
          tasks: [{ status_code: 20000, cost: 0.03, ...fixture(task) }],
        })
      },
    },
  )
}
test('five weekly Bing buckets preserve an extreme middle observation without adding it to either half', async () => {
  const weeks = [10, 20, 1000000, 30, 60].map((n, i) => ({
    Date: new Date(Date.UTC(2026, 10, 1 + i * 7)).toISOString().slice(0, 10),
    Impressions: n,
  }))
  let calls = 0
  const r = await bing(
    'keywords',
    { keywords: ['Pottery   Class', 'pottery class'], related: false },
    () => {
      calls++
      return weeks.reverse()
    },
  )
  assert.equal(calls, 1)
  const [k] = r.data.keywords
  assert.equal(k.last12Weeks[2].impressions, 1000000)
  assert.deepEqual(k.trend12Weeks, {
    firstHalfImpressions: 30,
    secondHalfImpressions: 90,
    changePct: 200,
  })
  assert.match(r.coverage.reasons.join(' '), /middle week 2026-11-15/)
})
test('Bing WCF timestamps on either side of midnight use UTC days at the 90-day boundary', async () => {
  const urls = ['early', 'late'].map((p) => siteUrl + p)
  const r = await bing('index-check', { siteUrl, urls }, (_, params) => ({
    HttpStatus: 200,
    LastCrawledDate:
      params.url === urls[0]
        ? `/Date(${Date.parse('2026-09-15T00:01:00Z')}-0700)/`
        : `/Date(${Date.parse('2026-09-14T23:59:00Z')}+0530)/`,
  }))
  assert.deepEqual(
    r.data.urls.map((x) => [x.lastCrawled, x.daysSinceCrawl, x.indexed]),
    [
      ['2026-09-15', 89, null],
      ['2026-09-14', 90, null],
    ],
  )
  assert.deepEqual(
    r.findings.map((f) => f.url),
    [urls[1]],
  )
  assert.match(r.coverage.reasons.join(' '), /UTC calendar days/)
})
test('explicit and top Bing queries fold case and spaces before spending their lookup budget', async () => {
  const calls = []
  const fixture = (method, params) => {
    if (method === 'GetQueryStats')
      return [
        { Query: 'Clay   Class', Impressions: 5 },
        { Query: 'clay class', Impressions: 8 },
        { Query: 'Class!', Impressions: 12 },
        { Query: 'Other', Impressions: 10 },
      ]
    calls.push(params.query)
    return [
      { Query: siteUrl, Impressions: 10, Clicks: 1, AvgImpressionPosition: 4 },
    ]
  }
  for (const params of [
    { queries: [' Clay   Class ', 'clay class', 'Clay CLASS', 'Class!'] },
    { topQueries: 2 },
  ]) {
    calls.length = 0
    const r = await bing('query-pages', { siteUrl, ...params }, fixture)
    assert.deepEqual(calls, ['Clay Class', 'Class!'])
    assert.equal(r.data.summary.queries, 2)
    assert.deepEqual(
      r.data.queries.map((x) => x.query),
      calls,
    )
  }
  await assert.rejects(
    bing('query-pages', { siteUrl }, () => [{ Query: 'ok' }]),
    { code: 'BING_WEBMASTER_RESPONSE' },
  )
})
test('removing the last saved phrase leaves a reusable empty list across independent local stores', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-saved-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const list = 'pottery'
  const manage = (action, keywords) =>
    runReport(
      'keywords.lists',
      { action, list, keywords },
      { store: new LocalStore(dir) },
    )
  await manage('add', ['Clay   Class', 'clay class'])
  const removed = await manage('remove', ['CLAY CLASS'])
  assert.equal(removed.data.changed, 1)
  assert.deepEqual((await manage('show')).data.list.keywords, [])
  assert.equal((await manage('list')).data.lists[0].keywords, 0)
  await assert.rejects(
    runReport(
      'keywords.live-rank',
      { domain: 'studio.example', list, allowPaid: true },
      { env, store: new LocalStore(dir) },
    ),
    { code: 'INVALID_INPUT' },
  )
  assert.deepEqual((await manage('add', ['Firing'])).data.list.keywords, [
    'Firing',
  ])
})
test('a phrase outside a full 10,000-row Search Console exclusion sample is a lead, even with positive demand', async () => {
  let reads = 0,
    charges = 0
  const google = {
    accessToken: 'fixture',
    fetch: async (_, init) => {
      const { startRow, rowLimit } = JSON.parse(init.body)
      reads++
      return Response.json({
        rows: Array.from({ length: rowLimit }, (_, j) => ({
          keys: [j + startRow === 10000 ? 'pottery' : `class ${j + startRow}`],
          clicks: 1,
          ctr: 0.1,
          impressions: 10,
          position: 4,
        })),
      })
    },
  }
  const ideas = () => {
    charges++
    return {
      result: [
        {
          items: ['CLASS  12', 'pottery'].map((keyword) => ({
            keyword,
            keyword_info: { search_volume: 50 },
            keyword_properties: { keyword_difficulty: 30 },
          })),
        },
      ],
    }
  }
  const r = await research(
    'keywords.new-targets',
    { site, seeds: ['pottery'] },
    ideas,
    google,
  )
  assert.deepEqual([reads, charges], [10, 1])
  assert.deepEqual(r.data.exclusionSample, {
    status: 'partial',
    capped: true,
    returnedQueries: 10000,
    observedQueries: 10000,
  })
  assert.equal(r.data.excludedExisting, 1)
  assert.deepEqual(
    r.data.opportunities.map((x) => [x.keyword, x.priorVisibility]),
    [['pottery', 'not-in-sample']],
  )
  const direct = await research(
    'keywords.new-targets',
    { seeds: ['pottery'] },
    ideas,
  )
  assert.equal(direct.data.exclusionSample, null)
  assert.ok(
    direct.data.opportunities.every((o) => o.priorVisibility === 'unknown'),
  )
})
test('a volume batch keeps punctuation variants distinct and exposes a rejected charge without a retry', async () => {
  const keywords = ['Pottery   Class', 'pottery class', 'flower-pot', 'kiln?']
  let calls = 0
  const report = await research('keywords.volume', { keywords }, (task) => {
    calls++
    assert.deepEqual(task.keywords, ['Pottery Class', 'flower-pot', 'kiln?'])
    return {
      result: [
        { keyword: 'pottery class', search_volume: 20 },
        { keyword: 'flower pot', search_volume: 30 },
        { keyword: 'kiln?', search_volume: 0 },
      ],
    }
  })
  assert.equal(calls, 1)
  assert.deepEqual(report.data.missing, ['flower-pot'])
  assert.deepEqual(report.data.unmatched, ['flower pot'])
  assert.equal(report.data.keywords.at(-1).searchVolume, 0)
  await assert.rejects(
    research('keywords.volume', { keywords }, () => {
      calls++
      return {
        status_code: 40501,
        status_message: 'private task fixture',
        cost: 0.02,
      }
    }),
    (err) =>
      err.code === 'DATAFORSEO_TASK' &&
      err.cost === 0.02 &&
      !err.message.includes('private task'),
  )
  assert.equal(calls, 2)
})
test('anchor shares use returned mentions, preserve label boundaries and flag ambiguous short names', async () => {
  const anchors = [
    'Go',
    'Mango',
    'read more',
    'go.co.uk',
    'mango.co.uk',
    'blog.go.co.uk/guide',
    'go ahead',
  ]
  const fixture = () => ({
    result: [
      {
        total_count: 80,
        items: anchors.map((anchor) => ({
          anchor,
          backlinks: 3,
          referring_domains: 2,
        })),
      },
    ],
  })
  const target = 'go.co.uk'
  const missing = await research('links.anchors', { target }, fixture)
  assert.deepEqual(missing.data.brandTerms, [])
  assert.match(missing.coverage.reasons.join(' '), /No brand terms/)
  const r = await research(
    'links.anchors',
    { target, brandTerms: ['GO', 'go', '?'] },
    fixture,
  )
  assert.equal(r.data.sampledAnchorRows, 7)
  assert.equal(r.data.sampledDomainMentions, 14)
  assert.deepEqual(r.data.brandTerms, ['go'])
  assert.deepEqual(
    Object.fromEntries(r.data.anchors.map((a) => [a.anchor, a.type])),
    {
      Go: 'branded',
      Mango: 'other',
      'read more': 'generic',
      'go.co.uk': 'url',
      'mango.co.uk': 'other',
      'blog.go.co.uk/guide': 'url',
      'go ahead': 'branded',
    },
  )
  assert.equal(
    r.data.distribution.find((d) => d.type === 'branded').share,
    0.286,
  )
  assert.match(r.coverage.reasons.join(' '), /Short brand terms/)
})
const rank = (day, position, extra = {}) => ({
  id: 'search.rank-tracking',
  generatedAt: `${day}T09:00:00Z`,
  data: {
    site,
    searchType: 'web',
    provider: 'GSC',
    device: 'desktop',
    rows: [{ keyword: 'kiln', position }],
    ...extra,
  },
})
const weekly = (...items) =>
  runReport(
    'reporting.share-of-voice',
    { groups: [{ name: 'Lessons', keywords: ['kiln'] }] },
    {
      now,
      store: {
        ids: async () => Object.keys(items),
        read: async (key) => items[key],
      },
    },
  )
test('weekly visibility declines need matched sources, healthy samples and non-overlapping windows', async () => {
  const first = rank('2026-11-30', 1, {
    window: { startDate: '2026-11-20', endDate: '2026-11-26', days: 7 },
  })
  const next = (extra) =>
    rank('2026-12-07', 6, {
      window: { startDate: '2026-11-27', endDate: '2026-12-03', days: 7 },
      ...extra,
    })
  const good = await weekly(first, next())
  assert.deepEqual(
    good.data.groups[0].points.map((p) => p.score),
    [100, 75],
  )
  assert.equal(good.findings[0].code, 'share-of-voice-down')
  for (const extra of [
    { device: 'mobile' },
    { provider: 'different' },
    { sampleIncomplete: true },
    { window: { startDate: '2026-11-26', endDate: '2026-12-02', days: 7 } },
    { window: { startDate: '2026-11-28', endDate: '2026-12-03', days: 7 } },
    { window: { startDate: '2026-10-01', endDate: '2026-10-07', days: 7 } },
  ]) {
    const r = await weekly(first, next(extra))
    const point = r.data.groups[0].points.at(-1)
    assert.equal(point.score, 75)
    assert.equal(point.comparableToPrevious, false)
    assert.deepEqual(r.findings, [])
  }
})
test('a reported change of SERP device survives the live-rank report and prevents a false weekly alert', async () => {
  const domain = 'studio.example'
  const get = async (day, device, position) => {
    const r = await research(
      'keywords.live-rank',
      { keywords: ['kiln'], domain },
      () => ({
        result: [
          {
            device,
            items: [{ type: 'organic', rank_group: position, url: siteUrl }],
          },
        ],
      }),
    )
    assert.equal(r.data.keywords[0].device, device)
    return { ...r, generatedAt: `${day}T10:00:00Z` }
  }
  const a = await get('2026-11-30', 'desktop', 1)
  const b = await get('2026-12-07', 'mobile', 6)
  assert.deepEqual((await weekly(a, b)).findings, [])
  const c = await get('2026-12-07', 'desktop', 6)
  assert.equal((await weekly(a, c)).findings[0].code, 'share-of-voice-down')
})
