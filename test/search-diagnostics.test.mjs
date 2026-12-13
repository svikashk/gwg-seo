import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'
import { analyzeAiFeatures } from '../dist/reports/search-ai-analysis.js'
import {
  analyzeBrandedSplit,
  analyzeHourly,
} from '../dist/reports/search-gsc-analysis.js'

const site = 'https://shop.example/'
const now = new Date('2026-12-12T21:00:00Z')
const page = `${site}locks`
const second = `${site}keys`
const window = { startDate: '2026-11-01', endDate: '2026-11-07' }
const row = (key, clicks, impressions = 1000, position = 5) => ({
  keys: Array.isArray(key) ? key : [key],
  clicks,
  impressions,
  position,
  ctr: clicks / impressions,
})
function daily(request, metric) {
  const rows = []
  for (
    let d = Date.parse(request.startDate), i = 0;
    d <= Date.parse(request.endDate);
    d += 86400000, i++
  ) {
    const date = new Date(d).toISOString().slice(0, 10)
    const n = metric(date, i)
    if (n !== null) rows.push(row(date, n))
  }
  return rows
}
function run(id, input, respond, fetch) {
  return runReport(
    id,
    { site, ...input },
    {
      now,
      fetch:
        fetch ??
        (async () => {
          throw Error('No external requests')
        }),
      google: {
        accessToken: 'fixture',
        fetch: async (url, init) => {
          assert.match(String(url), /searchAnalytics\/query$/)
          const request = JSON.parse(init.body)
          const rows = respond(request)
          return rows instanceof Response
            ? rows
            : Response.json({
                rows: rows.slice(
                  request.startRow,
                  request.startRow + request.rowLimit,
                ),
              })
        },
      },
    },
  )
}

test('forecast uses exact per-query filters, a holdout week and fully observed blocks. API failures preserve other results', async () => {
  const requests = []
  const r = await run(
    'search.forecast',
    {
      endDate: '2026-11-28',
      historyWeeks: 4,
      horizonWeeks: 2,
      queries: ['bike lock', 'spare key', 'failed', 'bike lock'],
    },
    (b) => {
      const filter = b.dimensionFilterGroups[0].filters[0]
      requests.push(filter)
      if (filter.expression === 'failed')
        return new Response('{}', { status: 500 })
      return daily(b, (_d, i) =>
        filter.expression === 'spare key' && i === 26
          ? null
          : (i % 7) + 1 + (i >= 21 ? 2 : 0),
      )
    },
  )
  assert.deepEqual(requests[0], {
    dimension: 'query',
    operator: 'equals',
    expression: 'bike lock',
  })
  assert.equal(requests.length, 3)
  const [first, missing] = r.data.results
  assert.equal(first.forecast.clicks, 56)
  assert.deepEqual(first.forecast.observedWeeklyRange, { low: 28, high: 42 })
  assert.equal(first.holdout.actualClicks, 42)
  assert.equal(first.holdout.predictedClicks, 28)
  assert.equal(first.holdout.dailyMeanAbsoluteError, 2)
  assert.deepEqual(missing.missing, ['2026-11-27'])
  assert.equal(missing.forecast, null)
  assert.equal(r.data.failures[0].target, 'failed')
  assert.equal(r.data.projection.startDate, '2026-11-29')
  assert.equal(r.data.projection.endDate, '2026-12-12')
})
test('page forecast can distinguish observed zero clicks from an entirely missing series', async () => {
  const a = await run('search.forecast', { pages: [page] }, (b) => {
    assert.deepEqual(b.dimensionFilterGroups[0].filters[0], {
      dimension: 'page',
      operator: 'equals',
      expression: page,
    })
    return daily(b, () => 0)
  })
  assert.equal(a.data.results[0].forecast.clicks, 0)
  const b = await run('search.forecast', { pages: [page] }, () => [])
  assert.equal(b.coverage.status, 'unavailable')
  assert.equal(b.data.results[0].forecast, null)
  await assert.rejects(
    run('search.forecast', { queries: ['locks'], pages: [page] }, () => []),
    /either/,
  )
})
test('decline attribution reconciles clicks and seasonal adjustment uses four observed windows', async () => {
  const respond = (b) => {
    if (b.startDate === window.startDate) return [row(page, 40, 800, 8)]
    if (b.startDate === '2026-10-25') return [row(page, 100), row(second, 80)]
    if (b.startDate === '2025-11-02') return [row(page, 50)]
    if (b.startDate === '2025-10-26') return [row(page, 100)]
    throw Error('Unexpected window')
  }
  const r = await run('search.decay', { ...window, yearAgo: true }, respond)
  const x = r.data.rows[0]
  assert.equal(x.drivers.impressionEffectClicks, -15)
  assert.equal(x.drivers.ctrEffectClicks, -45)
  assert.equal(x.seasonal.expectedClicks, 50)
  assert.equal(x.seasonal.residualClicks, -10)
  assert.equal(x.seasonal.residualPct, -20)
  assert.equal(r.data.unmatched.previousOnly, 1)
  assert.equal(r.data.total, 1)
  const partial = await run(
    'search.decay',
    { ...window, yearAgo: true },
    (b) =>
      b.startDate.startsWith('2025')
        ? new Response('{}', { status: 403 })
        : respond(b),
  )
  assert.equal(partial.data.rows[0].seasonal, null)
  assert.equal(partial.data.rows[0].lostClicks, 60)
  assert(partial.coverage.reasons.some((x) => /could not be read/.test(x)))
})
test('a true traffic drop from a flat baseline is distinct from missing dates', async () => {
  const r = await run(
    'search.daily-anomalies',
    { startDate: '2026-11-01', endDate: '2026-11-11', lookback: 7 },
    (b) =>
      daily(b, (_, i) => (i < 7 ? 100 : i === 7 ? 0 : i < 10 ? null : 100)),
  )
  assert.equal(r.data.anomalies.length, 1)
  assert.equal(r.data.anomalies[0].robustZ, null)
  assert.equal(r.data.anomalies[0].countDeviation, -10)
  assert.equal(r.data.series[8].value, null)
  assert.equal(r.data.gaps[0].days, 2)
  assert.deepEqual(
    r.findings.map((x) => x.code),
    ['traffic-drop', 'traffic-data-gap'],
  )
})
test('status feed selects a completed ranking update in Pacific time and removes the entire rollout', async () => {
  const incident = {
    id: 'fixture',
    service_name: 'Ranking',
    external_desc: 'Synthetic core update',
    begin: '2026-11-11T03:00:00Z',
    end: '2026-11-12T22:00:00Z',
  }
  const feed = async (url, opts) => {
    assert.equal(url, 'https://status.search.google.com/incidents.json')
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.headers, undefined)
    return Response.json([
      {
        ...incident,
        id: 'newer',
        service_name: 'Indexing',
        end: '2026-11-22T13:00:00Z',
      },
      { ...incident, id: 'active', end: null },
      {
        ...incident,
        id: 'planned',
        end: '2026-11-15T00:00:00Z',
        updates: [{ text: 'Preannounced rollout' }],
      },
      incident,
    ])
  }
  const respond = (b) =>
    b.dimensions[0] === 'device'
      ? [row('MOBILE', 10)]
      : daily(b, (date) =>
          date < '2026-11-10' ? 100 : date > '2026-11-12' ? 50 : 999,
        )
  const r = await run(
    'search.update-impact',
    { latestCompleted: true, days: 7 },
    respond,
    feed,
  )
  assert.equal(r.data.update.date, '2026-11-10')
  assert.equal(r.data.update.endDate, '2026-11-12')
  assert.equal(r.data.after.startDate, '2026-11-13')
  assert.equal(r.data.totals.change.clicksPct, -50)
  assert.equal(r.findings[0].code, 'update-loss')
  const partial = await run(
    'search.update-impact',
    { updateDate: '2026-11-10', updateEndDate: '2026-11-12', days: 7 },
    (b) => respond(b).slice(1),
  )
  assert.equal(partial.data.totals.change, null)
  assert.equal(partial.findings.length, 0)
  await assert.rejects(
    run('search.update-impact', { latestCompleted: true }, respond, async () =>
      Response.json([]),
    ),
    /completed Google ranking/,
  )
})
test('before-after escapes URL filters before the cap and excludes one-sided rows', async () => {
  const requested = `${page}?kind=a+b.v2`
  const filters = []
  const r = await run(
    'search.before-after',
    { changeDate: '2026-11-10', days: 7, urls: [requested, second] },
    (b) => {
      filters.push(b.dimensionFilterGroups[0].filters[0])
      if (b.dimensions[0] === 'date') return daily(b, () => 5)
      return b.startDate < '2026-11-10'
        ? [row(requested, 35), row(second, 55)]
        : [row(requested, 75)]
    },
  )
  assert.equal(filters.length, 3)
  assert.deepEqual(filters, [filters[0], filters[0], filters[0]])
  const expression = new RegExp(filters[0].expression)
  assert(expression.test(requested))
  assert(!expression.test(`${requested}1`))
  assert(!expression.test(requested.replace('a+b', 'ab')))
  assert.deepEqual(r.data.oneWindowOnly, [second])
  assert.equal(r.data.totals.change.clicks, 40)
})
test('commercial intent and category use whole phrases with first category priority', async () => {
  const r = await run(
    'search.segment-trends',
    {
      ...window,
      queryGroups: {
        brandTerms: ['Acme'],
        categories: [
          { name: 'bike', terms: ['bike locks'] },
          { name: 'locks', terms: ['locks'] },
        ],
      },
    },
    (b) => {
      if (b.dimensions[0] === 'query')
        return [
          row('ACME bike-locks pricing', 10),
          row('acmeology locks', 15),
          row('buyer notes', 2),
        ]
      return [row(b.dimensions[0] === 'page' ? page : 'other', 10)]
    },
  )
  const groups = r.data.querySegments
  assert.equal(groups.brand.current.find((x) => x.key === 'branded').clicks, 10)
  assert.equal(
    groups.intent.current.find((x) => x.key === 'commercial').clicks,
    10,
  )
  assert.equal(
    groups.category.current.find((x) => x.key === 'locks').clicks,
    15,
  )
  assert.equal(groups.category.current.find((x) => x.key === 'bike').clicks, 10)
})
test('conversion observations reorder action and month plans without claiming keyword conversions', async () => {
  const input = {
    ...window,
    conversions: {
      ...window,
      goal: 'trial',
      pages: [
        { url: page, organicSessions: 100, convertedSessions: 1 },
        { url: second, organicSessions: 100, convertedSessions: 20 },
      ],
    },
  }
  const respond = (b) =>
    b.dimensions[0] === 'query'
      ? []
      : b.startDate === window.startDate
        ? [row(page, 20), row(second, 10)]
        : [row(page, 100), row(second, 30)]
  const raw = await run('reporting.action-list', window, respond)
  const weighted = await run('reporting.action-list', input, respond)
  assert.equal(raw.data.actions[0].target, page)
  assert.equal(weighted.data.actions[0].target, second)
  assert.equal(weighted.data.actions[0].score, 20)
  assert.equal(weighted.data.actions[0].conversion.weightedScore, 4)
  assert.equal(weighted.data.actions[1].conversion.weightedScore, 0.8)
  const plan = await run('reporting.month-plan', input, respond)
  assert.equal(plan.data.weeks[0].actions[0].target, second)
  await assert.rejects(
    run('reporting.action-list', { ...input, endDate: '2026-11-10' }, respond),
    /exactly/,
  )
})
test('missing AI pages, branded rows and incomplete hourly data cannot produce false losses or gains', () => {
  const fresh = { page, impressions: 500, clicks: 8 }
  const ai = analyzeAiFeatures({
    ai: [fresh],
    previousAi: [{ ...fresh, page: second }],
    overall: [{ ...fresh, page: second }],
  })
  assert.equal(ai.declining.length, 0)
  assert.equal(ai.topPages[0].previousAi, null)
  assert.equal(ai.topPages[0].overall, null)
  const metrics = { clicks: 10, impressions: 200, ctr: 0.05, position: 4 }
  const sides = { branded: metrics, nonBranded: metrics }
  const unmatched = { current: [{ key: page, ...metrics }], previous: [] }
  const split = analyzeBrandedSplit({
    site,
    current: sides,
    previous: sides,
    allPages: unmatched,
    nonBrandedPages: unmatched,
    nonBrandedQueries: unmatched,
  })
  assert.equal(split.topNonBrandedPages[0].clicksChange, null)
  assert.deepEqual(split.nonBrandedGrowthPages, [])
  const sparse = analyzeHourly([
    { hour: '2026-11-01T00:00', clicks: 100, impressions: 1000 },
    { hour: '2026-11-08T23:00', clicks: 1, impressions: 10 },
  ])
  assert.equal(sparse.change, null)
  assert.deepEqual(sparse.findings, [])
})

test('surface gaps retain observed sums but suppress trends, and HTTP 400 on web stays diagnosable', async () => {
  const partial = await run(
    'search.surfaces',
    { ...window, surfaces: ['web'] },
    (b) =>
      b.dimensions[0] === 'date'
        ? daily(b, (_d, i) => (i < 7 ? 100 : i === 7 ? 4 : null))
        : [],
  )
  const surface = partial.data.surfaces[0]
  assert.equal(surface.current.clicks, 4)
  assert.equal(surface.daysObserved.current, 1)
  assert.equal(surface.change, null)
  assert.equal(partial.findings.length, 0)
  await assert.rejects(
    run(
      'search.surfaces',
      { ...window, surfaces: ['web'] },
      () => new Response('{}', { status: 400 }),
    ),
    /HTTP 400/,
  )
})

test('hourly excludes the active Pacific hour and uses the Pacific date at the UTC boundary', async () => {
  let requested
  const r = await runReport(
    'search.hourly',
    { site },
    {
      now: new Date('2026-12-09T00:15:00Z'),
      google: {
        accessToken: 'fixture',
        fetch: async (_url, init) => {
          requested = JSON.parse(init.body)
          return Response.json({
            rows: [
              row('2026-12-08T15:00:00-08:00', 30),
              row('2026-12-08T16:00:00-08:00', 2),
            ],
          })
        },
      },
    },
  )
  assert.equal(requested.endDate, '2026-12-08')
  assert.equal(r.data.latestHour, '2026-12-08T15:00:00-08:00')
  assert(r.coverage.reasons.some((x) => x.includes('unfinished')))
})

test('a partial overview cannot present a full-window traffic loss', async () => {
  const r = await run('search.overview', window, (b) =>
    b.dimensions[0] === 'date'
      ? daily(b, (d) => (d === '2026-11-02' ? null : 10))
      : [],
  )
  assert.deepEqual(r.data.daysObserved, { current: 6, previous: 7 })
  assert.equal(r.data.totals.change, null)
})
