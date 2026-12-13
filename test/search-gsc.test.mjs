import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  analyzeHourly,
  brandTermsRegex,
  listReports,
  runReport,
  searchAnalytics,
} from '../dist/index.js'

const S = 'https://ex.com/'
const P = (path) => `https://ex.com${path}`
const NOW = new Date('2026-12-07T00:00:00Z') // window 2026-11-07..12-04, previous 10-10..11-06
const ctx = (fetch) => ({ google: { accessToken: 't', fetch }, now: NOW })
const row = (keys, clicks, impressions, position) => {
  const r = {
    keys,
    clicks,
    impressions,
    ctr: impressions ? clicks / impressions : 0,
  }
  if (position !== undefined) r.position = position
  return r
}
const respond = (body, rows) =>
  new Response(
    JSON.stringify(
      rows === undefined
        ? {}
        : { rows: rows.slice(body.startRow, body.startRow + body.rowLimit) },
    ),
    { status: 200 },
  )

test('the new Search Console reports are listed with Search Console as their requirement', () => {
  const all = listReports()
  for (const id of [
    'search.branded-split',
    'search.surfaces',
    'search.appearance',
    'search.hourly',
    'search.sitemaps',
  ]) {
    const r = all.find((x) => x.id === id)
    assert.ok(r, id)
    assert.deepEqual(r.requires, ['google-search-console'])
  }
  assert.equal(all.find((x) => x.id === 'search.sitemaps').category, 'index')
})

// ---------- search.branded-split ----------

const BRAND = {
  current: {
    cls: [
      row(['BRANDED'], 500, 2000, 1.5),
      row(['NON_BRANDED'], 160, 8000, 12),
    ],
    nbQueries: [
      row(['crm for startups'], 100, 3000, 8),
      row(['pipeline template'], 60, 5000, 14),
    ],
    nbPages: [
      row([P('/blog/crm')], 100, 3000, 8),
      row([P('/templates')], 60, 5000, 14),
    ],
    pages: [
      row([P('/')], 500, 2000, 1.5),
      row([P('/blog/crm')], 100, 3000, 8),
      row([P('/templates')], 60, 5000, 14),
    ],
  },
  previous: {
    cls: [
      row(['BRANDED'], 490, 1950, 1.6),
      row(['NON_BRANDED'], 240, 9000, 11),
    ],
    nbQueries: [
      row(['crm for startups'], 180, 4000, 6),
      row(['pipeline template'], 60, 5000, 15),
    ],
    nbPages: [
      row([P('/blog/crm')], 200, 4000, 6),
      row([P('/templates')], 40, 5000, 15),
    ],
    pages: [
      row([P('/')], 490, 1950, 1.6),
      row([P('/blog/crm')], 200, 4000, 6),
      row([P('/templates')], 40, 5000, 15),
    ],
  },
}
const QUERY_PAGE = {
  current: [
    row(['acme login', P('/')], 300, 1200, 1.2),
    row(['acme-crm pricing', P('/pricing')], 50, 400, 2),
    row(['crm for startups', P('/blog/crm')], 100, 3000, 8),
  ],
  previous: [
    row(['acme login', P('/')], 290, 1100, 1.3),
    row(['crm for startups', P('/blog/crm')], 80, 2800, 9),
  ],
}

function brandFetch(log, { classification = true } = {}) {
  return async (url, init) => {
    const body = JSON.parse(init.body)
    log.push(body)
    assert.match(String(url), /\/searchAnalytics\/query$/)
    const set = body.startDate >= '2026-11-07' ? 'current' : 'previous'
    const d = body.dimensions.join(',')
    const nb = body.dimensionFilterGroups?.[0]?.filters?.[0]
    if (d === 'brandedClassification')
      return respond(body, classification ? BRAND[set].cls : undefined)
    if (d === 'query,page') return respond(body, QUERY_PAGE[set])
    if (d === 'query' && nb?.expression === 'NON_BRANDED')
      return respond(body, BRAND[set].nbQueries)
    if (d === 'page' && nb?.expression === 'NON_BRANDED')
      return respond(body, BRAND[set].nbPages)
    if (d === 'page') return respond(body, BRAND[set].pages)
    throw new Error(`unexpected request ${d}`)
  }
}

test('branded-split uses Google classification, totals both sides and flags a non-branded decline', async () => {
  const log = []
  const r = await runReport(
    'search.branded-split',
    { site: S },
    ctx(brandFetch(log)),
  )
  assert.equal(r.data.method, 'google-classification')
  assert.equal(r.data.window.startDate, '2026-11-07')
  assert.deepEqual(r.data.previousWindow, {
    startDate: '2026-10-10',
    endDate: '2026-11-06',
  })
  const t = r.data.totals
  assert.deepEqual(t.branded.current, {
    clicks: 500,
    impressions: 2000,
    ctr: 0.25,
    position: 1.5,
  })
  assert.equal(t.nonBranded.current.clicks, 160)
  assert.equal(t.nonBranded.change.clicksPct, -33.3)
  assert.equal(t.branded.change.clicksPct, 2)
  assert.equal(t.brandedShareOfClicks.current, 0.7576)
  assert.equal(t.brandedShareOfClicks.previous, 0.6712)
  assert.equal(r.data.topNonBrandedQueries[0].query, 'crm for startups')
  assert.equal(r.data.topNonBrandedQueries[0].clicksChange, -80)
  assert.equal(r.data.topNonBrandedPages[1].page, P('/templates'))
  assert.deepEqual(r.data.nonBrandedGrowthPages, [
    {
      page: P('/templates'),
      clicksChange: 20,
      nonBrandedClicksChange: 20,
      nonBrandedShareOfGrowth: 1,
    },
  ])
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ['non-branded-decline'],
  )
  assert.ok(r.findings[0].verify.length > 40)
  // Non-branded queries and pages are read with the native filter.
  assert.ok(
    log.some(
      (b) =>
        b.dimensions[0] === 'query' &&
        b.dimensionFilterGroups[0].filters[0].dimension ===
          'brandedClassification',
    ),
  )
  assert.ok(r.coverage.reasons.some((x) => /own brandedClassification/.test(x)))
})

test('branded-split trims windows that start before classification data and skips the comparison', async () => {
  const log = []
  const r = await runReport(
    'search.branded-split',
    { site: S, startDate: '2026-02-01', endDate: '2026-03-10' },
    ctx(brandFetch(log)),
  )
  assert.equal(r.data.window.startDate, '2026-02-21')
  assert.equal(r.data.window.days, 18)
  assert.equal(r.data.previousWindow, null)
  assert.equal(r.data.totals.nonBranded.change, null)
  assert.deepEqual(r.data.nonBrandedGrowthPages, [])
  assert.deepEqual(r.findings, [])
  assert.ok(log.every((b) => b.startDate >= '2026-02-21'))
  assert.ok(
    r.coverage.reasons.some((x) => /trimmed to start on 2026-02-21/.test(x)),
  )
})

test('branded-split falls back to brandTerms when Google returns no classification rows', async () => {
  const log = []
  const r = await runReport(
    'search.branded-split',
    { site: S, brandTerms: ['Acme CRM', 'acme'] },
    ctx(brandFetch(log, { classification: false })),
  )
  assert.equal(r.data.method, 'brand-terms')
  assert.equal(r.data.totals.branded.current.clicks, 350)
  assert.equal(r.data.totals.branded.current.impressions, 1600)
  assert.equal(r.data.totals.nonBranded.current.clicks, 100)
  assert.equal(r.data.totals.nonBranded.change.clicksPct, 25)
  assert.deepEqual(
    r.data.topNonBrandedQueries.map((q) => q.query),
    ['crm for startups'],
  )
  assert.ok(
    r.coverage.reasons.some((x) => /classified with your brandTerms/.test(x)),
  )
  assert.ok(log.some((b) => b.dimensions.join(',') === 'query,page'))
})

test('branded-split without classification rows or brandTerms is unavailable, not an error', async () => {
  const r = await runReport(
    'search.branded-split',
    { site: S },
    ctx(brandFetch([], { classification: false })),
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.equal(r.data.method, null)
  assert.ok(r.coverage.reasons.some((x) => /Pass brandTerms/.test(x)))
})

test('branded-split validates input and rejects malformed rows', async () => {
  await assert.rejects(
    runReport(
      'search.branded-split',
      { site: S, brandTerms: Array.from({ length: 26 }, (_, i) => `b${i}`) },
      ctx(brandFetch([])),
    ),
    /brandTerms/,
  )
  await assert.rejects(
    runReport(
      'search.branded-split',
      { site: S },
      ctx(async (_u, init) =>
        respond(JSON.parse(init.body), [
          { keys: ['BRANDED'], clicks: -1, impressions: 1, ctr: 0 },
        ]),
      ),
    ),
    /malformed row/,
  )
  const re = brandTermsRegex(['Acme CRM', 'a.b'])
  assert.ok(re.test('acme-crm login'))
  assert.ok(re.test('ACMECRM'))
  assert.ok(!re.test('axb tool'))
  assert.equal(brandTermsRegex(['  ']), null)
})

// ---------- search.surfaces ----------

const SURF = {
  web: { cur: [300, 6000, 9], prev: [280, 5800, 9.5] },
  image: { cur: [20, 2000, 15], prev: [25, 2100, 16] },
  discover: { cur: [40, 3000], prev: [100, 5000] },
  googleNews: { cur: [10, 400], prev: [8, 300] },
}
function surfaceFetch(log, { failType, failStatus = 400, empty = false } = {}) {
  return async (_url, init) => {
    const body = JSON.parse(init.body)
    log.push(body)
    if (body.type === failType)
      return new Response('{}', { status: failStatus })
    const s = empty ? undefined : SURF[body.type]
    if (!s) return respond(body, undefined)
    if (body.dimensions[0] === 'date')
      return respond(
        body,
        Array.from({ length: 56 }, (_, i) => {
          const date = new Date(Date.parse('2026-10-10') + 86400000 * i)
            .toISOString()
            .slice(0, 10)
          const [clicks, impressions, pos] = i < 28 ? s.prev : s.cur
          const portion = (n) => Math.floor(n / 28) + (i % 28 < n % 28 ? 1 : 0)
          return row([date], portion(clicks), portion(impressions), pos)
        }),
      )
    return respond(body, [row([P(`/${body.type}-top`)], ...s.cur)])
  }
}

test('surfaces totals each search type, shares clicks, and handles Discover rows without position', async () => {
  const log = []
  const r = await runReport(
    'search.surfaces',
    { site: S },
    ctx(surfaceFetch(log, { failType: 'webMultimodal' })),
  )
  const by = Object.fromEntries(r.data.surfaces.map((s) => [s.surface, s]))
  assert.equal(r.data.totalClicks, 370)
  assert.deepEqual(by.web.current, {
    clicks: 300,
    impressions: 6000,
    ctr: 0.05,
    position: 9,
  })
  assert.equal(by.web.previous.clicks, 280)
  assert.equal(by.web.shareOfClicks, 0.8108)
  assert.equal(by.discover.current.position, null)
  assert.equal(by.discover.hasQueryData, false)
  assert.equal(by.discover.change.clicksPct, -60)
  assert.equal(by.discover.topPages[0].position, null)
  assert.equal(by.googleNews.shareOfClicks, 0.027)
  assert.equal(by.video.current.clicks, 0)
  assert.equal(by.webMultimodal.available, false)
  assert.equal(by.webMultimodal.shareOfClicks, null)
  assert.ok(
    r.coverage.reasons.some((x) => /webMultimodal: Google rejected/.test(x)),
  )
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ['surface-clicks-drop'],
  )
  assert.match(r.findings[0].observation, /^Discover clicks fell 60%/)
  // One combined daily request per surface spans both windows.
  const daily = log.filter(
    (b) => b.type === 'web' && b.dimensions[0] === 'date',
  )
  assert.deepEqual(
    [daily[0].startDate, daily[0].endDate],
    ['2026-10-10', '2026-12-04'],
  )
  assert.ok(
    !log.some((b) => b.type === 'webMultimodal' && b.dimensions[0] === 'page'),
  )
})

test('surfaces fails on non-400 Google errors and reports no data as unavailable', async () => {
  await assert.rejects(
    runReport(
      'search.surfaces',
      { site: S, surfaces: ['web', 'image'] },
      ctx(surfaceFetch([], { failType: 'image', failStatus: 403 })),
    ),
    /HTTP 403/,
  )
  const r = await runReport(
    'search.surfaces',
    { site: S, surfaces: ['web', 'discover'] },
    ctx(surfaceFetch([], { empty: true })),
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.equal(r.data.surfaces.length, 2)
  assert.deepEqual(r.findings, [])
  await assert.rejects(
    runReport(
      'search.surfaces',
      { site: S, surfaces: ['shopping'] },
      ctx(surfaceFetch([])),
    ),
    /surfaces/,
  )
})

// ---------- search.appearance ----------

const APPEAR = {
  current: [row(['REVIEW_SNIPPET'], 80, 3000, 4), row(['VIDEO'], 20, 400, 6)],
  previous: [
    row(['REVIEW_SNIPPET'], 85, 3100, 4.2),
    row(['PRODUCT_SNIPPETS'], 30, 1200, 5),
    row(['VIDEO'], 25, 1000, 6.5),
  ],
}
function appearanceFetch(log, { empty = false } = {}) {
  return async (_url, init) => {
    const body = JSON.parse(init.body)
    log.push(body)
    if (empty) return respond(body, undefined)
    const set = body.startDate >= '2026-11-07' ? 'current' : 'previous'
    if (body.dimensions[0] === 'searchAppearance')
      return respond(body, APPEAR[set])
    const f = body.dimensionFilterGroups[0].filters[0]
    return respond(body, [
      row([P(`/${f.expression.toLowerCase()}-1`)], 10, 400, 5),
      row([P(`/${f.expression.toLowerCase()}-2`)], 5, 300, 7),
    ])
  }
}

test('appearance reads appearances alone, then pages per appearance, and flags lost types', async () => {
  const log = []
  const r = await runReport(
    'search.appearance',
    { site: S },
    ctx(appearanceFetch(log)),
  )
  assert.deepEqual(
    r.data.appearances.map((a) => a.appearance),
    ['REVIEW_SNIPPET', 'VIDEO', 'PRODUCT_SNIPPETS'],
  )
  assert.equal(r.data.appearances[0].current.ctr, 0.0267)
  assert.equal(r.data.appearances[2].change, null)
  assert.deepEqual(r.data.unobserved, ['PRODUCT_SNIPPETS'])
  assert.equal(r.data.appearances[1].change.impressionsPct, -60)
  assert.deepEqual(r.data.lost, ['VIDEO'])
  assert.deepEqual(
    r.data.topPages.map((t) => t.appearance),
    ['REVIEW_SNIPPET', 'VIDEO'],
  )
  assert.equal(r.data.topPages[0].pages[0].page, P('/review_snippet-1'))
  assert.deepEqual(
    r.findings.map((f) => [f.code, f.observation.split(' ')[0]]),
    [['appearance-lost', 'VIDEO']],
  )
  const appearanceQueries = log.filter((b) =>
    b.dimensions.includes('searchAppearance'),
  )
  assert.equal(appearanceQueries.length, 2)
  assert.ok(appearanceQueries.every((b) => b.dimensions.length === 1))
  const pageQueries = log.filter((b) => b.dimensions[0] === 'page')
  assert.deepEqual(
    pageQueries.map((b) => b.dimensionFilterGroups[0].filters[0]),
    [
      {
        dimension: 'searchAppearance',
        operator: 'equals',
        expression: 'REVIEW_SNIPPET',
      },
      {
        dimension: 'searchAppearance',
        operator: 'equals',
        expression: 'VIDEO',
      },
    ],
  )
  assert.equal(r.data.requests, 4)
})

test('appearance with no rows is unavailable; searchAppearance cannot be grouped with other dimensions', async () => {
  const r = await runReport(
    'search.appearance',
    { site: S },
    ctx(appearanceFetch([], { empty: true })),
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.deepEqual(r.data.topPages, [])
  await assert.rejects(
    searchAnalytics(
      {
        site: S,
        startDate: '2026-11-01',
        endDate: '2026-11-02',
        dimensions: ['searchAppearance', 'page'],
      },
      { accessToken: 't', fetch: appearanceFetch([]) },
    ),
    /on its own/,
  )
  await assert.rejects(
    runReport(
      'search.appearance',
      { site: S, topAppearances: 11 },
      ctx(appearanceFetch([])),
    ),
    /topAppearances/,
  )
})

// ---------- search.hourly ----------

function hours(fromDay, days, clicksFor) {
  const out = []
  for (let d = 0; d < days; d++) {
    const date = new Date(Date.parse(`${fromDay}T00:00:00Z`) + d * 86_400_000)
      .toISOString()
      .slice(0, 10)
    for (let h = 0; h < 24; h++) {
      const hh = String(h).padStart(2, '0')
      out.push(row([`${date}T${hh}:00:00-08:00`], clicksFor(date, h), 20, 6))
    }
  }
  return out
}
function hourlyFetch(log, rows) {
  return async (_url, init) => {
    const body = JSON.parse(init.body)
    log.push(body)
    return respond(body, rows)
  }
}

test('hourly builds an hour-of-day profile and flags the latest 24 hours against a week earlier', async () => {
  const log = []
  const rows = hours('2026-11-28', 9, (date) => (date === '2026-12-06' ? 1 : 2))
  const r = await runReport(
    'search.hourly',
    { site: S },
    { ...ctx(hourlyFetch(log, rows)), now: new Date('2026-12-07T12:00:00Z') },
  )
  assert.equal(log.length, 1)
  assert.equal(log[0].dataState, 'hourly_all')
  assert.deepEqual(log[0].dimensions, ['hour'])
  assert.deepEqual(
    [log[0].startDate, log[0].endDate],
    ['2026-11-28', '2026-12-07'],
  )
  assert.equal(r.data.latestHour, '2026-12-06T23:00:00-08:00')
  assert.deepEqual(r.data.latest24h, {
    from: '2026-12-06T00:00',
    to: '2026-12-06T23:00',
    hoursWithData: 24,
    clicks: 24,
    impressions: 480,
  })
  assert.equal(r.data.weekEarlier.from, '2026-11-29T00:00')
  assert.equal(r.data.weekEarlier.clicks, 48)
  assert.equal(r.data.change.clicksPct, -50)
  assert.equal(r.data.change.impressionsPct, 0)
  assert.equal(r.data.profile.length, 24)
  assert.deepEqual(r.data.profile[0], {
    hourOfDay: 0,
    days: 9,
    clicks: 17,
    impressions: 180,
    avgClicks: 1.89,
    avgImpressions: 20,
  })
  assert.equal(r.data.daily.length, 9)
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ['fresh-traffic-drop'],
  )
  assert.ok(r.coverage.reasons.some((x) => /preliminary/.test(x)))
})

test('hourly without a full week of history skips the comparison; no rows is unavailable', async () => {
  const short = await runReport(
    'search.hourly',
    { site: S },
    ctx(
      hourlyFetch(
        [],
        hours('2026-12-04', 3, () => 2),
      ),
    ),
  )
  assert.equal(short.data.weekEarlier, null)
  assert.equal(short.data.change, null)
  assert.deepEqual(short.findings, [])
  assert.ok(
    short.coverage.reasons.some((x) =>
      /does not reach back a full week/.test(x),
    ),
  )
  const empty = await runReport(
    'search.hourly',
    { site: S },
    ctx(hourlyFetch([], [])),
  )
  assert.equal(empty.coverage.status, 'unavailable')
  assert.equal(empty.data.latest24h, null)
})

test('hourly rejects bad input and the hour dimension outside hourly_all; skips unknown hour keys', async () => {
  await assert.rejects(
    runReport('search.hourly', { site: S, days: 30 }, ctx(hourlyFetch([], []))),
    /days/,
  )
  await assert.rejects(
    searchAnalytics(
      {
        site: S,
        startDate: '2026-12-01',
        endDate: '2026-12-02',
        dimensions: ['hour'],
      },
      { accessToken: 't', fetch: hourlyFetch([], []) },
    ),
    /hourly_all/,
  )
  const a = analyzeHourly([
    { hour: 'yesterday', clicks: 1, impressions: 2 },
    { hour: '2026-12-01T05:00:00-08:00', clicks: 3, impressions: 9 },
  ])
  assert.equal(a.skipped, 1)
  assert.equal(a.profile[5].clicks, 3)
  assert.equal(a.weekEarlier, null)
})
