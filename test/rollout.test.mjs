import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from 'csv-parse/sync'
import {
  briefReport,
  compareReports,
  compareRollout,
  completedRankingEvents,
  renderReport,
  runReport,
} from '../dist/index.js'
import { acrossSurfaces, offline } from './offline-surfaces.mjs'

const id = 'search.update-impact',
  site = 'sc-domain:shop.example'
const date = (d) => '2026-11-' + String(d).padStart(2, '0')
const rows = Array.from({ length: 9 }, (_, i) => ({
  date: date(7 + i),
  clicks: i < 3 ? 20 : i >= 6 ? 10 : 997,
  impressions: i >= 3 && i < 6 ? 1000 : 100,
}))
const other = [
  { start: date(5), end: date(10), name: 'Theme' },
  { start: date(9), end: date(14), name: 'Catalog' },
  { start: date(15), end: date(16), name: 'Campaign' },
  { start: date(16), end: date(20), name: 'Later' },
]
const params = {
  site,
  updateDate: date(10),
  updateEndDate: date(12),
  days: 3,
  dailySample: rows,
  comparisonEvents: other,
}
const input = { start: date(10), end: date(12), days: 3, rows, events: other }
const csv = (r) => parse(renderReport(r, 'csv'), { columns: true })
test('saved rollout through CLI, MCP and Node keeps daily proof, overlap days, compact references and export boundaries', async (t) => {
  const run = await acrossSurfaces(t, await offline(t))
  const result = await run(id, params)
  const d = result.data
  assert.equal(d.source, 'daily-sample')
  assert.equal(d.calendar.source, 'provided')
  assert.deepEqual(
    d.calendar.overlaps.map((e) => [e.name, e.before, e.rollout, e.after]),
    [
      ['Theme', 3, 1, 0],
      ['Catalog', 1, 3, 2],
      ['Campaign', 0, 0, 1],
    ],
  )
  assert.deepEqual(d.windowComparison.delta, {
    clicks: -30,
    impressions: 0,
    clicksPct: -50,
    impressionsPct: 0,
    ctrPoints: -10,
  })
  assert.equal(d.totals.change.position, null)
  assert.equal(d.drivers, null)
  assert.deepEqual(d.deviceReadAvailable, { before: false, after: false })
  assert.equal(d.daily[0].position, null)
  assert.equal(d.windowComparison.rolloutRows, 3)
  assert.deepEqual(d.windowComparison.daily, compareRollout(input).daily)
  const out = csv(result)
  assert.equal(out.filter((x) => x.status === 'excluded').length, 3)
  assert.equal(out.find((x) => x.event === 'Catalog').rolloutDays, '3')
  assert.equal(
    out
      .filter((x) => x.status === 'observed')
      .reduce((n, x) => n + Number(x.clicks), 0),
    90,
  )
  for (const format of ['html', 'markdown'])
    assert.match(renderReport(result, format), /3 overlapping events/)
  const brief = briefReport(result)
  assert.equal(
    brief.evidence.find((e) => e.ref === '/data/windowComparison/delta').value
      .clicks,
    -30,
  )
  assert.equal(
    brief.evidence.find((e) => e.ref === '/data/calendar/overlaps/1/after')
      .value,
    2,
  )
  assert.ok(!JSON.stringify(brief).includes('Catalog'))
})
test('offline daily evidence withholds incomplete periods, reports real zero and protects prior denominators', async (t) => {
  const ctx = await offline(t)
  const missing = await runReport(
    id,
    { ...params, dailySample: rows.slice(1) },
    ctx,
  )
  assert.equal(missing.data.windowComparison.before.clicks, null)
  assert.equal(missing.data.totals.before.clicks, 40)
  assert.equal(missing.data.totals.change, null)
  assert.equal(csv(missing)[0].status, 'missing')
  assert.deepEqual(missing.findings, [])
  const without = rows.map((r, i) =>
    i < 3 ? { ...r, clicks: 0, impressions: 0 } : r,
  )
  const result = await runReport(
    id,
    { ...params, dailySample: without, comparisonEvents: undefined },
    ctx,
  )
  assert.deepEqual(result.data.windowComparison.delta, {
    clicks: 30,
    clicksPct: null,
    impressions: 300,
    impressionsPct: null,
    ctrPoints: null,
  })
  assert.equal(result.data.calendar.checked, false)
  assert.equal(result.data.totals.change, null)
  assert.deepEqual(result.findings, [])
  assert.equal(csv(result)[0].clicks, '0')
  const cap = compareRollout({ ...input, capped: true })
  assert.equal(cap.delta.clicks, null)
  assert.equal(cap.before.clicks, null)
  assert.equal(
    compareRollout({ ...input, rows: rows.filter((_, i) => i < 3 || i > 5) })
      .delta.clicks,
    -30,
  )
})
test('rollout input refuses duplicate events and dates, unsafe totals, reversed ranges, wrong selections and mixed live modes before any request', async (t) => {
  const ctx = await offline(t)
  for (const change of [
    { dailySample: [rows[0], rows[0]] },
    { dailySample: [{ ...rows[0], clicks: -1 }] },
    { comparisonEvents: [other[0], other[0]] },
    { latestCompleted: true },
    { updateEndDate: date(9) },
    {
      dailySample: rows.with(0, {
        ...rows[0],
        clicks: Number.MAX_SAFE_INTEGER,
      }),
    },
    { comparisonEvents: [{ ...other[0], start: date(11) }] },
  ]) {
    await assert.rejects(runReport(id, { ...params, ...change }, ctx), (e) =>
      ['INVALID_INPUT', 'INVALID_DATE'].includes(e.code),
    )
  }
  for (const edit of [
    { start: '2026-02-29' },
    { days: 61 },
    { start: '2025-02-28' },
    { events: [{ ...other[0], url: 'https://example.com/' }] },
    { selectedUrl: 'unknown' },
    { rows: [{ ...rows[0], impressions: '0' }] },
  ])
    assert.throws(() => compareRollout({ ...input, ...edit }))
})
test('calendar counts every intersecting day once per event on leap dates and through daylight saving', () => {
  const calendar = {
    start: '2024-02-29',
    end: '2024-03-10',
    days: 7,
    rows: [],
    events: [{ name: 'A', start: '2024-02-20', end: '2024-03-18' }],
  }
  const result = compareRollout(calendar)
  assert.equal(result.daily.length, 25)
  assert.equal(result.before.startDate, '2024-02-22')
  assert.equal(result.after.endDate, '2024-03-17')
  assert.deepEqual(
    result.overlaps.map((r) => [r.before, r.rollout, r.after]),
    [[7, 11, 7]],
  )
})
const incident = (id, begin, end) => ({
  id,
  begin,
  end,
  external_desc: id + ' ranking update',
  service_name: 'Ranking',
})
const main = incident('main', '2026-11-11T03:00:00Z', '2026-11-13T05:00:00Z')
const sibling = incident(
  'sibling',
  '2026-11-09T20:00:00Z',
  '2026-11-10T09:00:00Z',
)
const now = new Date('2026-11-25T20:00:00Z')
test('ranking calendar validates chronology within one Pacific day and finds a valid incident past 500 unrelated rows', () => {
  const feed = [
    ...Array.from({ length: 501 }, () => ({ service_name: 'Indexing' })),
    sibling,
    main,
    main,
    { ...main, id: 'reversed', begin: main.end, end: '2026-11-13T04:59:00Z' },
    { ...main, id: 'future', end: '2026-11-25T20:01:00Z' },
    { ...main, id: 'active', end: null },
    { ...main, id: 'badDATE', end: '2026-02-31T20:00:00Z' },
  ]
  const items = completedRankingEvents(feed, now)
  assert.deepEqual(
    items.map((e) => [e.name, e.start, e.end]),
    [
      ['main ranking update', date(10), date(12)],
      ['sibling ranking update', date(9), date(10)],
    ],
  )
  assert.throws(
    () =>
      completedRankingEvents([main, { ...main, begin: sibling.begin }], now),
    /Conflicting/,
  )
})
function google() {
  return {
    accessToken: 'mock',
    fetch: async (_, init) => {
      const b = JSON.parse(init.body),
        dim = b.dimensions[0],
        before = b.endDate < date(10)
      const row = (key, n) => ({
        keys: [key],
        clicks: n,
        impressions: 100,
        ctr: n / 100,
        position: 3,
      })
      const list =
        dim === 'date'
          ? rows
              .filter((r) => r.date >= b.startDate && r.date <= b.endDate)
              .map((r) => row(r.date, r.date < date(10) ? 20 : 10))
          : dim === 'device'
            ? [row('MOBILE', before ? 60 : 30)]
            : [
                row('https://shop.example/a', before ? 10 : 25),
                row('https://shop.example/b', before ? 20 : 5),
              ]
      return Response.json({ rows: list })
    },
  }
}
test('live-shaped ranking discovery excludes its own incident, checks overlap and never compares an upload against the connected property', async (t) => {
  const ctx = await offline(t)
  const connected = await runReport(
    id,
    { site, latestCompleted: true, days: 3 },
    {
      now,
      google: google(),
      fetch: async () => Response.json([sibling, main]),
    },
  )
  assert.equal(connected.data.calendar.source, 'google')
  assert.deepEqual(
    connected.data.calendar.overlaps.map((r) => [
      r.name,
      r.before,
      r.rollout,
      r.after,
    ]),
    [['sibling ranking update', 1, 1, 0]],
  )
  const sample = await runReport(id, params, ctx)
  assert.throws(
    () => compareReports(sample, connected),
    (e) => e.code === 'SCOPE_MISMATCH',
  )
  const shifted = await runReport(id, { ...params, updateDate: date(11) }, ctx)
  assert.throws(
    () => compareReports(sample, shifted),
    (e) => e.code === 'SCOPE_MISMATCH',
  )
  assert.doesNotThrow(() => compareReports(sample, sample))
})
test('Pacific cutoff shortens both windows across UTC midnight and page CSV retains winners and losers together', async () => {
  const { dailySample, ...options } = params
  for (const reportId of [id, 'search.update-winners-losers']) {
    const r = await runReport(reportId, options, {
      now: new Date('2026-11-18T02:00:00Z'),
      google: google(),
    })
    assert.deepEqual(
      [
        r.data.before.startDate,
        r.data.after.endDate,
        r.data.requestedDays,
        r.data.provisional,
        r.data.shortened,
      ],
      [date(8), date(14), 3, true, true],
    )
    assert.deepEqual(
      r.data.calendar.overlaps.map((e) => e.name),
      ['Theme', 'Catalog'],
    )
    const complete = await runReport(reportId, options, {
      now: new Date('2026-11-18T08:00:00Z'),
      google: google(),
    })
    assert.equal(complete.data.shortened, false)
    if (reportId !== id)
      assert.deepEqual(
        csv(complete).map((r) => [
          r.direction,
          r.clickChange,
          r.overlappingEvents,
        ]),
        [
          ['winner', '15', '3'],
          ['loser', '-15', '3'],
        ],
      )
  }
})

test('rollout verifier reconciles the two live-shaped reads with offline replay without returning properties, event names or pages', async () => {
  const { verifyRollout } = await import('../scripts/verify-rollout.mjs')
  const { dailySample, ...options } = params
  const report = await verifyRollout(options, { now, google: google() })
  assert.equal(report.windowsAligned, true)
  assert.equal(report.matchedPages, 2)
  assert.deepEqual(report.replay, {
    matchedEvidence: true,
    matchedDelta: true,
    withheldPositions: true,
    withheldDevices: true,
  })
  assert.doesNotMatch(
    JSON.stringify(report),
    /shop.example|Catalog|sc-domain|https:/,
  )
})
