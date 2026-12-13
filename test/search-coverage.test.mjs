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
