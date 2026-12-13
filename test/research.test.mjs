import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CrawlSession } from '../dist/crawl.js'
import {
  describeReport,
  LocalStore,
  listReports,
  runReport,
} from '../dist/index.js'

const env = {
  DATAFORSEO_LOGIN: 'fake',
  DATAFORSEO_PASSWORD: 'fixture',
  AHREFS_API_KEY: 'ahrefs-fixture',
}
const target = 'our.example',
  competitor = 'other.example',
  competitors = [competitor]
const keyword = 'best bike locks',
  keywords = [keyword, 'lock comparisons']
const placeId = 'ChIJTarget'
const grid = { keyword, placeId, latitude: 42, longitude: -73, radiusKm: 2 }
const dates = { startDate: '2025-01-01', endDate: '2025-03-31' }
const examples = {
  'keywords.ideas': { seeds: [keyword] },
  'keywords.volume': { keywords },
  'keywords.new-targets': { seeds: [keyword] },
  'keywords.domain-rankings': { domain: target },
  'keywords.competitor-only': { domain: target, competitors },
  'keywords.domain-summary': { domain: target },
  'keywords.serp': { keyword },
  'keywords.serp-domains': { keywords },
  'keywords.live-rank': { domain: target, keywords },
  'keywords.ai-overview': { target, keywords },
  'links.gap': { target, competitors },
  'links.lost': { target },
  'links.overview': { target },
  'links.referring-domains': { target },
  'links.anchors': { target },
  'competitors.top-pages': { target },
  'competitors.history': { target, competitors, ...dates },
  'competitors.monitor': { target, competitors, keywords },
  'keywords.serp-clusters': { keywords },
  'keywords.content-brief': { keyword },
  'local.maps-grid': grid,
  'local.business-profiles': { placeId, competitors: ['ChIJOther'] },
  'links.unlinked-mentions': { target, brand: 'Bike Locks' },
  'links.broken-opportunities': { competitor },
}
const ok = (items, cost = 0.002) =>
  Response.json({
    status_code: 20000,
    tasks: [{ status_code: 20000, cost, result: [{ items }] }],
  })
const taskError = (code = 40501) =>
  Response.json({
    status_code: 20000,
    tasks: [
      { status_code: code, status_message: 'never echo the secret fixture' },
    ],
  })
const organic = (url, rank_group = 1) => ({
  type: 'organic',
  url,
  domain: new URL(url).hostname,
  rank_group,
  rank_absolute: rank_group,
  title: 'Example',
})
function context(fn) {
  const calls = []
  const fetch = async (url, init) => {
    const task = init.body ? JSON.parse(init.body)[0] : undefined
    calls.push({ url, init, task })
    return fn({ url: new URL(url), init, task, n: calls.length })
  }
  return { fetch, calls, env, now: new Date('2026-11-30T00:00:00Z') }
}
const run = (id, ctx, extra = {}) =>
  runReport(id, { ...examples[id], ...extra, allowPaid: true }, ctx)

test('all paid research paths preview without credentials, side effects or implicit spend', async () => {
  let requests = 0
  const ctx = {
    env: {},
    fetch: async () => {
      requests++
      throw new Error('unexpected API call')
    },
  }
  for (const [id, input] of Object.entries(examples)) {
    assert(listReports().some((x) => x.id === id))
    assert(describeReport(id).inputSchema.properties.dryRun)
    const preview = await runReport(
      id,
      { ...input, dryRun: true, allowPaid: true },
      ctx,
    )
    assert(preview.data.estimatedUsdMax > 0, id)
    assert.equal(preview.data.dryRun, true)
    await assert.rejects(
      runReport(id, input, ctx),
      { code: 'PAID_CONFIRMATION' },
      id,
    )
  }
  for (const id of ['links.referring-domains', 'competitors.top-pages']) {
    const input = { provider: 'ahrefs', target }
    const plan = await runReport(id, { ...input, dryRun: true }, ctx)
    assert.equal(plan.data.estimatedUsdMax, null)
    assert(plan.data.estimatedAhrefsUnitsMax >= 50)
    await assert.rejects(runReport(id, input, ctx), {
      code: 'PAID_CONFIRMATION',
    })
    await assert.rejects(runReport(id, { ...input, allowPaid: true }, ctx), {
      code: 'CREDENTIAL_MISSING',
    })
  }
  assert.equal(requests, 0)
  assert.equal(
    (await run('local.maps-grid', ctx, { dryRun: true })).data.estimatedUsdMax,
    0.018,
  )
  assert.equal(
    (
      await run('keywords.serp', ctx, {
        dryRun: true,
        keyword: 'site:example.com locks',
        depth: 11,
      })
    ).data.estimatedUsdMax,
    0.02,
  )
  assert.equal(
    (await run('competitors.history', ctx, { dryRun: true })).data
      .estimatedUsdMax,
    0.1224,
  )
})

test('secondary failures keep billed overview, ranks, intersections and AI results, and stop on 429', async () => {
  for (const id of [
    'links.overview',
    'keywords.domain-summary',
    'keywords.live-rank',
    'keywords.ai-overview',
    'keywords.competitor-only',
    'keywords.serp-clusters',
  ]) {
    const ctx = context(({ n }) =>
      n === 1
        ? ok([organic('https://our.example/x')], 0.003456)
        : new Response('hidden', { status: 429 }),
    )
    const result = await run(
      id,
      ctx,
      id === 'keywords.competitor-only'
        ? { competitors: ['a.example', 'b.example', 'c.example'] }
        : id.startsWith('keywords.') && id !== 'keywords.domain-summary'
          ? { keywords: ['q', 'r', 's'] }
          : {},
    )
    assert.equal(ctx.calls.length, 2, id)
    assert.equal(result.data.costUsd, 0.003456, id)
    assert.equal(result.data.failures.length, 1, id)
    if (result.data.skipped) assert.equal(result.data.skipped.length, 1, id)
    assert(!JSON.stringify(result).includes('hidden'))
  }
})

test('domain pages and historical traffic preserve missing metrics, order months and never estimate missing domains', async () => {
  const ctx = context(({ url, task }) => {
    if (url.href.includes('historical_bulk')) {
      assert.deepEqual(task.targets, [target, competitor])
      return ok([
        {
          target,
          metrics: {
            organic: [
              { month: 3, year: 2025, etv: 8, count: 5 },
              { month: 1, year: 2025, etv: 10, count: null },
            ],
          },
        },
      ])
    }
    return ok([
      { page_address: 'https://our.example/unknown', metrics: {} },
      {
        page_address: 'https://our.example/guide',
        metrics: { organic: { etv: 200, count: 7 } },
      },
      { page_address: 'https://fakeour.example/' },
    ])
  })
  const historical = await run('competitors.history', ctx)
  assert.equal(historical.data.series[0].estimatedTrafficChange, -2)
  assert.equal(historical.data.series[0].months[0].keywords, null)
  assert.deepEqual(historical.data.missing, [competitor])
  const pages = await run('competitors.top-pages', ctx)
  assert.deepEqual(
    pages.data.pages.map((p) => p.estimatedTraffic),
    [200, null],
  )
  assert.equal(ctx.calls[0].init.redirect, 'error')
})

test('Ahrefs uses bearer headers, exact fields and reported units. Errors do not expose private response text.', async () => {
  const ctx = context(({ url, init }) => {
    assert.equal(url.host, 'api.ahrefs.com')
    assert.equal(init.headers.Authorization, 'Bearer ahrefs-fixture')
    assert.equal(init.redirect, 'error')
    assert(!url.href.includes(env.AHREFS_API_KEY))
    if (url.pathname.endsWith('/top-pages')) {
      assert.equal(url.searchParams.get('date'), '2026-11-30')
      return Response.json(
        {
          pages: [
            {
              url: 'https://our.example/locks',
              keywords: 6,
              sum_traffic: 143,
              top_keyword: 'lock',
            },
          ],
        },
        { headers: { 'x-api-units-cost-total-actual': '67' } },
      )
    }
    return Response.json({
      refdomains: [
        {
          domain: 'news.example',
          domain_rating: 82,
          links_to_target: 4,
          dofollow_links: 3,
        },
      ],
    })
  })
  const pages = await run('competitors.top-pages', ctx, { provider: 'ahrefs' })
  assert.equal(pages.data.ahrefsUnits, 67)
  assert.equal(pages.data.pages[0].estimatedTraffic, 143)
  const domains = await run('links.referring-domains', ctx, {
    provider: 'ahrefs',
  })
  assert.equal(domains.data.ahrefsUnits, null)
  assert.equal(domains.data.domains[0].nofollowShare, 0.25)
  await assert.rejects(
    run(
      'competitors.top-pages',
      context(() => new Response('ahrefs-fixture', { status: 403 })),
      { provider: 'ahrefs' },
    ),
    (e) => e.code === 'AHREFS_API' && !e.message.includes('ahrefs-fixture'),
  )
})

test('SERP overlap requires distinct shared pages. Supplied data stays local and live task errors stay separate.', async () => {
  const urls = [
    'https://a.example/1',
    'https://b.example/1',
    'https://c.example/1',
  ]
  const supplied = await runReport('keywords.serp-clusters', {
    rankings: [
      { keyword: 'a', urls },
      { keyword: 'b', urls: ['http://www.a.example/1/?x', ...urls.slice(1)] },
      { keyword: 'c', urls: [urls[0], urls[0], urls[0]] },
    ],
  })
  assert.deepEqual(supplied.data.unclustered, ['c'])
  assert.equal(supplied.data.clusters[0].sharedUrls.length, 3)
  const live = await run(
    'keywords.serp-clusters',
    context(({ n }) =>
      n === 2 ? taskError() : ok(urls.map((url, i) => organic(url, i + 1))),
    ),
    { keywords: ['a', 'b', 'c'] },
  )
  assert.equal(live.data.failures.length, 1)
  assert.equal(live.data.clusters[0].keywords.length, 2)
  assert(!JSON.stringify(live).includes('secret'))
})

async function fixture(t) {
  const server = createServer((req, res) => {
    if (req.url === '/robots.txt')
      return res.end('User-agent: *\nDisallow: /denied')
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(
      `<html><head><title>Guide</title></head><body><h1>Bike Locks</h1><h2>Weather resistance</h2><p>How to choose a secure lock in winter.</p>${req.url === '/b' ? '<a href="https://our.example/" rel="nofollow">existing</a>' : ''}</body></html>`,
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return `http://127.0.0.1:${server.address().port}`
}

test('brief observes actual fixture headings and question sources, excludes inaccessible pages', async (t) => {
  const base = await fixture(t)
  const ctx = context(() =>
    ok([
      organic(`${base}/a`),
      organic(`${base}/b`, 2),
      organic(`${base}/denied`, 3),
      {
        type: 'people_also_ask',
        items: [
          {
            title: 'Which lock?',
            expanded_element: [{ url: 'https://one.example/resource' }],
          },
        ],
      },
      { type: 'related_searches', items: ['lock guide'] },
      {
        type: 'ai_overview',
        references: [{ url: 'https://unverified.example' }],
      },
    ]),
  )
  const r = await run('keywords.content-brief', {
    ...ctx,
    network: { allowPrivate: true },
  })
  assert.deepEqual(r.data.commonHeadings[0].sources, [1, 2])
  assert.equal(
    r.data.peopleAlsoAsk[0].answerUrl,
    'https://one.example/resource',
  )
  assert.deepEqual(r.data.relatedSearches, ['lock guide'])
  assert.equal(r.data.aiOverview.references[0].domain, 'unverified.example')
  assert.equal(r.data.failures[0].code, 'ROBOTS_DISALLOWED')
  assert.equal(r.data.intent.intent, 'commercial')
})

test('unlinked HTML candidates exclude nofollow links, own pages and unknown pages', async (t) => {
  const base = await fixture(t)
  const params = {
    ...examples['links.unlinked-mentions'],
    urls: [`${base}/a`, `${base}/b`, `${base}/denied`, 'https://our.example/'],
  }
  const r = await runReport('links.unlinked-mentions', params, {
    network: { allowPrivate: true },
  })
  assert.deepEqual(r.data.candidates, [`${base}/a`])
  assert.equal(r.data.checked[1].state, 'linked')
  assert.equal(r.data.checked[2].state, 'unknown')
  const api = await run('links.unlinked-mentions', {
    ...context(() => ok([{ url: `${base}/a` }])),
    network: { allowPrivate: true },
  })
  assert.deepEqual(api.data.candidates, r.data.candidates)
})

test('a broken opportunity needs a matching source link and observed HTTP 404/410', async (t) => {
  const from = 'https://editor.example/blog',
    to = 'https://other.example/gone'
  const ctx = context(() =>
    ok([
      { url_from: from, url_to: to },
      { url_from: from, url_to: 'https://other.example/missing' },
      { url_from: from, url_to: 'https://other.example/live' },
    ]),
  )
  t.mock.method(CrawlSession.prototype, 'page', async (url) =>
    url === from
      ? {
          status: 200,
          links: [{ url: to }, { url: 'https://other.example/live' }],
        }
      : { url, status: url === to ? 410 : 200 },
  )
  const r = await run('links.broken-opportunities', ctx)
  assert.equal(r.data.confirmedCount, 1)
  assert.equal(r.data.checked[1].state, 'source-link-unconfirmed')
  assert.equal(r.data.checked[2].state, 'recovered')
  assert.equal(r.findings.length, 1)
})

test('link intersect counts only actual rival coverage', async () => {
  const ctx = context(() =>
    ok([
      {
        domain_intersection: {
          1: { target: 'news.example', backlinks: 1 },
          2: { target: 'news.example', backlinks: 3 },
        },
      },
      {
        domain_intersection: { 1: { domain: 'review.example', backlinks: 1 } },
      },
    ]),
  )
  const r = await run('links.gap', ctx, {
    competitors: [competitor, 'third.example'],
    minCompetitors: 2,
  })
  assert.equal(r.data.domains.length, 1)
  assert.equal(r.data.domains[0].domain, 'news.example')
  assert.equal(ctx.calls[0].task.intersection_mode, 'partial')
})

test('Maps excludes ads and unknowns. A hard rate limit stops additional points and preserves billed successes.', async () => {
  const ctx = context(({ n }) =>
    n === 1
      ? ok([
          { type: 'maps_paid_item', rank_group: 1, place_id: placeId },
          { type: 'maps_search', rank_group: 1, place_id: 'other' },
        ])
      : n === 2
        ? ok([{ type: 'maps_search', rank_group: 3, place_id: placeId }])
        : n === 3
          ? ok([])
          : taskError(40202),
  )
  const r = await run('local.maps-grid', ctx)
  assert.equal(ctx.calls.length, 4)
  assert.equal(r.data.measured, 2)
  assert.equal(r.data.meanRankWhenFound, 3)
  assert.equal(r.data.found, 1)
  assert.equal(r.data.skipped.length, 5)
  assert.equal(r.data.costUsd, 0.006)
  const full = context(() => ok([]))
  const unknown = await run('local.maps-grid', full)
  assert.equal(unknown.coverage.status, 'unavailable')
  assert.equal(full.calls[4].task.location_coordinate, '42,-73,15z')
})

test('profile benchmarking skips mismatched place IDs and preserves zero reviews', async () => {
  const ctx = context(({ task }) =>
    ok([
      {
        place_id:
          task.keyword === 'place_id:wrong'
            ? 'not-requested'
            : task.keyword.slice(9),
        rating: {
          value: 4.2,
          votes_count: task.keyword === 'place_id:ChIJTarget' ? 0 : 35,
        },
      },
    ]),
  )
  const r = await run('local.business-profiles', ctx, {
    competitors: ['ChIJOther', 'wrong'],
  })
  assert.equal(r.data.profiles[1].reviewDifferenceFromTarget, 35)
  assert.equal(r.data.profiles[2].matched, false)
  assert.equal(r.data.profiles[2].reviews, null)
})

test('monitor preserves a prior query after provider failure and compares rank and content by stable URL', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-research-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const store = new LocalStore(dir)
  let phase = 0
  t.mock.method(CrawlSession.prototype, 'page', async () => ({
    status: 200,
    text: `Body ${phase}`,
    truncated: [],
  }))
  const ctx = context(({ n }) =>
    n === 4
      ? taskError()
      : ok([
          organic('https://our.example/url', 4 - phase),
          organic('https://other.example/url', 5),
        ]),
  )
  const runOnce = () => run('competitors.monitor', { ...ctx, store })
  const first = await runOnce()
  assert(first.data.savedBaseline)
  phase = 1
  const second = await runOnce()
  assert.equal(second.data.observations.length, 2)
  assert(second.data.observations[0].bodyChanged)
  phase = 2
  const third = await runOnce()
  const row = third.data.observations.find(
    (x) => x.keyword === keywords[1] && x.domain === target,
  )
  assert.equal(row.rankGain, 2)
  assert.equal(row.previous.position, 4)
})
