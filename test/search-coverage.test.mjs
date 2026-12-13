import assert from 'node:assert/strict'
import test from 'node:test'
import { runReport } from '../dist/registry.js'
import {
  analyzeHourly,
  brandTermsRegex,
} from '../dist/reports/search-gsc-analysis.js'

const window = {
  site: 'sc-domain:example.com',
  startDate: '2026-11-16',
  endDate: '2026-11-22',
}
const row = (key, clicks = 10) => ({
  keys: Array.isArray(key) ? key : [key],
  clicks,
  impressions: 1000,
  ctr: clicks / 1000,
  position: 5,
})
const run = (name, rows, params = {}) =>
  runReport(
    `search.${name}`,
    { ...window, ...params },
    {
      now: new Date('2026-12-13T00:00:00Z'),
      google: {
        accessToken: 'fixture-only',
        fetch: async (_url, init) => {
          const reply = rows(JSON.parse(init.body))
          return reply instanceof Response
            ? reply
            : Response.json({ rows: reply })
        },
      },
    },
  )

test('native classification distinguishes an absent class from an observed zero', async () => {
  const split = (current, prior) =>
    run('branded-split', (b) =>
      b.dimensions[0] === 'brandedClassification'
        ? b.startDate === window.startDate
          ? current
          : prior
        : [],
    )
  const complete = [row('BRANDED', 80), row('NON_BRANDED', 50)]
  const missing = await split([row('BRANDED', 80)], complete)
  const t = missing.data.totals
  assert.equal(t.branded.current.clicks, 80)
  assert.equal(t.nonBranded.current, null)
  assert.equal(t.nonBranded.change, null)
  assert.equal(t.brandedShareOfClicks.current, null)
  assert.deepEqual(missing.findings, [])
  assert.match(
    missing.coverage.reasons.join(' '),
    /Missing classification rows in the current window/,
  )
  const previous = await split(complete, [row('NON_BRANDED', 50)])
  assert.equal(previous.data.totals.branded.previous, null)
  assert.equal(previous.data.totals.brandedShareOfClicks.previous, null)
  assert.equal(previous.data.totals.nonBranded.change.clicks, 0)
  const zero = await split(
    [row('BRANDED', 80), row('NON_BRANDED', 0)],
    complete,
  )
  assert.equal(zero.data.totals.nonBranded.current.clicks, 0)
  assert.equal(zero.data.totals.nonBranded.change.clicksPct, -100)
  assert.equal(zero.data.totals.brandedShareOfClicks.current, 1)
  const noClicks = await split(
    [row('BRANDED', 0), row('NON_BRANDED', 0)],
    complete,
  )
  assert.equal(noClicks.data.totals.brandedShareOfClicks.current, null)
})

test('brand term fallback skips empty terms, blank queries and unobserved groups', async () => {
  assert.equal(brandTermsRegex(['-', ' - -  ', '  ']), null)
  assert.equal(
    brandTermsRegex(['-', 'North Fleet']).test('dispatch software'),
    false,
  )
  assert.equal(brandTermsRegex(['-', 'North Fleet']).test('north-fleet'), true)
  const fallback = (brandTerms, rows) =>
    run('branded-split', (b) => (b.dimensions[0] === 'query' ? rows : []), {
      brandTerms,
    })
  const rows = [
    row(['', 'https://example.com/'], 500),
    row(['dispatch software', 'https://example.com/'], 16),
  ]
  const r = await fallback(['-', 'North Fleet'], rows)
  assert.equal(r.data.method, 'brand-terms')
  assert.equal(r.data.totals.branded.current, null)
  assert.equal(r.data.totals.nonBranded.current.clicks, 16)
  assert.equal(r.data.totals.brandedShareOfClicks.current, null)
  assert.equal((await fallback(['-'], rows)).coverage.status, 'unavailable')
  assert.equal(
    (await fallback(['North Fleet'], [])).coverage.status,
    'unavailable',
  )
})

const daily = Array.from({ length: 14 }, (_, i) =>
  row(`2026-11-${String(i + 9).padStart(2, '0')}`, i < 7 ? 8 : 1),
)
test('duplicate or invalid days cannot stand in for missing surface observations', async () => {
  for (const replacement of [row('2026-11-20', 700), row('2026-11-21x', 700)]) {
    const rows = daily.with(12, replacement)
    const r = await run(
      'surfaces',
      (b) => (b.dimensions[0] === 'date' ? rows : []),
      { surfaces: ['web'] },
    )
    const surface = r.data.surfaces[0]
    assert.equal(surface.change, null)
    assert.equal(
      surface.daysObserved.current,
      replacement.keys[0] === '2026-11-20' ? 5 : 6,
    )
    assert.equal(surface.current.clicks, surface.daysObserved.current)
    assert.deepEqual(r.findings, [])
    assert.match(
      r.coverage.reasons.join(' '),
      /repeated, invalid or out-of-range/,
    )
  }
})

test('non-Web top-page HTTP 400 preserves daily data, while auth and Web request errors propagate', async () => {
  const surfaces = (failed, status) =>
    run(
      'surfaces',
      (b) =>
        b.dimensions[0] === 'date'
          ? daily
          : b.type === failed
            ? new Response('{}', { status })
            : [row('https://example.com/')],
      { surfaces: ['web', 'image'] },
    )
  const r = await surfaces('image', 400)
  assert.equal(r.data.surfaces[0].topPages.length, 1)
  assert.deepEqual(r.data.surfaces[1].topPages, [])
  assert.equal(r.data.surfaces[1].current.clicks, 7)
  assert.equal(r.data.surfaces[1].change.clicks, -49)
  assert.equal(r.data.requests, 4)
  assert.match(
    r.coverage.reasons.join(' '),
    /image: Google rejected the top-page breakdown/,
  )
  await assert.rejects(surfaces('web', 400), /HTTP 400/)
  await assert.rejects(surfaces('image', 403), /HTTP 403/)
})

test('hourly parsing rejects impossible dates, incomplete timestamps, sub-hour records and invalid offsets', () => {
  const invalid = [
    '2026-11-31T24:garbage',
    '2026-11-31T10:00',
    '2026-11-30T24:00',
    '2026-11-30T12:34',
    '2026-11-30T10:00:00-99:00',
    '2026-11-30T10:00junk',
  ]
  const valid = [
    '2026-11-29T03',
    '2026-11-29T04:00',
    '2026-11-29T05:00:00-08:00',
    '2026-11-29T06:00:00.000Z',
  ]
  const a = analyzeHourly(
    [...invalid, ...valid].map((hour) => ({ hour, clicks: 3, impressions: 4 })),
  )
  assert.equal(a.latestHour, valid.at(-1))
  assert.equal(a.skipped, invalid.length)
  assert.equal(a.latest24h.hoursWithData, 4)
  assert.equal(a.change, null)
  assert.deepEqual(a.findings, [])
})

test('surface shares reconcile on common dates without implying a missing day had zero traffic', async () => {
  const read = (missing) =>
    run(
      'surfaces',
      (b) => {
        if (b.dimensions[0] === 'page') return []
        const clicks = { web: 90, image: 12, discover: 10, webMultimodal: 3 }[
          b.type
        ]
        return daily.flatMap((r) =>
          r.keys[0] === '2026-11-21' && b.type === 'discover'
            ? missing
              ? []
              : [row(r.keys[0], 0)]
            : [row(r.keys[0], clicks)],
        )
      },
      { surfaces: ['web', 'image', 'discover', 'webMultimodal'] },
    )
  const partial = await read(true)
  const d = partial.data
  assert.equal(d.totalClicks, 774)
  assert.deepEqual(d.surfaces[2].gaps.current, {
    missingCount: 1,
    firstMissing: ['2026-11-21'],
  })
  assert.equal(d.surfaces[2].change, null)
  assert.equal(d.commonDays.days, 6)
  assert.equal(d.commonDays.totalClicks, 672)
  assert.deepEqual(
    d.commonDays.surfaces.map((x) => x.clicks),
    [540, 72, 60],
  )
  assert.equal(d.commonDays.surfaces[0].shareOfClicks, 0.8036)
  assert.equal(d.surfaces[0].shareOfClicks, 0.814)
  const zero = await read(false)
  assert.equal(zero.data.commonDays.days, 7)
  assert.equal(zero.data.commonDays.totalClicks, 774)
  assert.equal(zero.data.surfaces[2].change.clicks, -10)
  assert.equal(zero.data.surfaces[2].change.clicksPct, -14.3)
})

test('service interruptions retain unaffected surfaces and page failures retain the daily read', async () => {
  for (const problem of [
    'HTTP 429',
    'HTTP 503',
    'GOOGLE_RESPONSE',
    'CONNECTION',
  ]) {
    const report = await run(
      'surfaces',
      (b) => {
        if (
          b.type === 'image' ||
          (b.type === 'web' && b.dimensions[0] === 'page')
        ) {
          if (problem === 'CONNECTION')
            throw new TypeError('private error marker')
          if (problem === 'GOOGLE_RESPONSE')
            return [{ private: 'private error marker' }]
          return new Response('private error marker', {
            status: Number(problem.slice(5)),
          })
        }
        return daily
      },
      { surfaces: ['image', 'web'] },
    )
    const d = report.data
    assert.equal(d.requests, 3)
    assert.deepEqual(
      d.failures.map((x) => [x.surface, x.read, x.code]),
      [
        ['image', 'daily', problem],
        ['web', 'pages', problem],
      ],
    )
    assert.equal(d.surfaces[0].current, null)
    assert.equal(d.surfaces[1].current.clicks, 7)
    assert.equal(d.surfaces[1].topPagesAvailable, false)
    assert.equal(d.commonDays.totalClicks, null)
    assert.deepEqual(
      d.commonDays.surfaces.map((s) => s.shareOfClicks),
      [null, null],
    )
    assert.equal(report.coverage.status, 'partial')
    assert.doesNotMatch(JSON.stringify(report), /private error marker/)
  }
  const empty = await run(
    'surfaces',
    () => new Response('{}', { status: 503 }),
    { surfaces: ['web'] },
  )
  assert.equal(empty.coverage.status, 'unavailable')
  const zeros = await run(
    'surfaces',
    (b) =>
      b.dimensions[0] === 'date'
        ? daily.map((r) => ({ ...r, clicks: 0, impressions: 0, ctr: 0 }))
        : [],
    { surfaces: ['web'] },
  )
  assert.equal(zeros.coverage.status, 'partial')
  assert.equal(zeros.data.commonDays.totalClicks, 0)
  assert.equal(zeros.data.commonDays.surfaces[0].shareOfClicks, null)
})

test('ambiguous hours cannot inflate totals or move the comparison endpoint', () => {
  const rows = Array.from({ length: 24 * 8 }, (_, i) => ({
    hour: new Date(Date.UTC(2026, 10, 2, i)).toISOString().slice(0, 13),
    clicks: 1,
    impressions: 5,
  }))
  const a = analyzeHourly([
    ...rows,
    { ...rows.at(-1), clicks: 800, impressions: 900 },
  ])
  assert.equal(a.change, null)
  assert.equal(a.latest24h.to, '2026-11-09T23:00')
  assert.equal(a.latest24h.clicks, 23)
  assert.equal(a.daily.at(-1).hours, 23)
  assert.deepEqual(a.repeatedHours, ['2026-11-09T23'])
  assert.deepEqual(a.missingHours.latest24h, a.repeatedHours)
  assert.equal(a.profile[23].days, 7)
  assert.equal(a.profile[23].avgClicks, 1)
  const b = analyzeHourly([...rows, rows[50]])
  assert.equal(b.change.clicks, 0)
  assert.deepEqual(b.missingHours.weekEarlier, [])
})

test('hourly rejects stale and unfinished clock labels with or without an offset', async () => {
  const r = await runReport(
    'search.hourly',
    { site: window.site },
    {
      now: new Date('2026-12-09T00:15:00Z'),
      google: {
        accessToken: 'fixture',
        fetch: async () =>
          Response.json({
            rows: [
              '2026-11-01T01',
              '2026-12-08T15',
              '2026-12-08T16',
              '2026-12-08T19',
              '2026-12-09T00',
            ].map((key) => row(key)),
          }),
      },
    },
  )
  assert.equal(r.data.latestHour, '2026-12-08T15')
  assert.equal(r.data.latest24h.hoursWithData, 1)
  assert.match(r.coverage.reasons.join(' '), /outside the requested/)
})
