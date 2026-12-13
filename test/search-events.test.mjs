import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

const site = 'https://store.test/'
const keep = `${site}keep?color=a+b.v2`
const missed = `${site}lost`
const day = '2026-11-10'
const impact = 'search.update-impact'
const movement = 'search.update-winners-losers'
const change = 'search.before-after'
const row = (key, clicks) => ({
  keys: [key],
  clicks,
  impressions: 1000,
  ctr: clicks / 1000,
  position: 4.5,
})
const dates = Array.from({ length: 7 }, (_, i) =>
  row(
    `2026-11-${String(i + 7).padStart(2, '0')}`,
    i < 3 ? 20 : i === 3 ? 999 : 10,
  ),
)

async function read(id, replies, options = {}) {
  const inputs =
    id === change
      ? { changeDate: day, urls: [keep, missed] }
      : { updateDate: day }
  return runReport(
    id,
    { site, days: 3, searchType: 'image', ...inputs, ...options },
    {
      now: new Date('2026-12-12T12:00:00Z'),
      fetch: async () => {
        throw Error('No external calls')
      },
      google: {
        accessToken: 'fixture',
        fetch: async (_url, init) => {
          const body = JSON.parse(init.body)
          assert.equal(body.type, 'image')
          const dim = body.dimensions[0]
          const before = body.endDate < day
          const fallback =
            dim === 'date'
              ? dates
              : dim === 'device'
                ? [row('MOBILE', before ? 60 : 30)]
                : [row(keep, before ? 60 : 30)]
          const response = replies?.(dim, before, body) ?? fallback
          if (response instanceof Response) return response
          return Response.json({
            rows: response.slice(body.startRow, body.startRow + body.rowLimit),
          })
        },
      },
    },
  )
}

test('impact drops every copy of a repeated day and rejects a malformed substitute', async () => {
  for (const [extra, missing, total] of [
    [row('2026-11-08', 500), ['2026-11-08', '2026-11-09'], 20],
    [row('2026-11-08X', 500), ['2026-11-09'], 40],
  ]) {
    const report = await read(impact, (dim) =>
      dim === 'date' ? dates.with(2, extra) : null,
    )
    assert.deepEqual(report.data.missingDays.before, missing)
    assert.equal(report.data.totals.before.clicks, total)
    assert.equal(report.data.totals.change, null)
    assert.equal(report.data.drivers, null)
    assert.deepEqual(report.data.devices, [])
    assert.deepEqual(report.findings, [])
    assert.match(
      report.coverage.reasons.join(' '),
      /Repeated, invalid or out-of-range/,
    )
  }
})

test('a rollout-only observation is unavailable and an observed zero remains valid', async () => {
  const during = await read(impact, (dim) =>
    dim === 'date' ? [dates[3]] : null,
  )
  assert.equal(during.coverage.status, 'unavailable')
  assert.equal(during.data.daily.length, 1)
  assert.deepEqual(during.data.devices, [])
  const zero = await read(impact, (dim) =>
    dim === 'date' ? dates.with(6, row('2026-11-13', 0)) : null,
  )
  assert.equal(zero.data.totals.change.clicks, -40)
  assert.equal(zero.data.daysObserved.after, 3)
  assert.equal(zero.findings[0].code, 'update-loss')
})

test('partial device evidence leaves good daily totals intact and never infers a missing device loss', async () => {
  const r = await read(impact, (dim, before) =>
    dim === 'device'
      ? before
        ? [
            row('MOBILE', 5),
            row('DESKTOP', 15),
            row('TABLET', 7),
            row('TABLET', 1),
            row('', 55),
          ]
        : [row('MOBILE', 0), row('TABLET', 2), row('', 1)]
      : null,
  )
  assert.deepEqual(r.data.devicesOneWindowOnly, ['DESKTOP', 'TABLET'])
  assert.deepEqual(
    r.data.devices.map((d) => [d.key, d.change.clicks]),
    [['MOBILE', -5]],
  )
  assert.equal(r.data.totals.change.clicksPct, -50)
  const failure = (status) =>
    read(impact, (dim, before) =>
      dim === 'device' && !before
        ? new Response('sensitive', { status })
        : null,
    )
  const partial = await failure(503)
  assert.equal(partial.data.totals.change.clicksPct, -50)
  assert.deepEqual(partial.data.deviceReadAvailable, {
    before: true,
    after: false,
  })
  assert.deepEqual(partial.data.devicesOneWindowOnly, [])
  assert.deepEqual(partial.data.devices, [])
  assert.doesNotMatch(JSON.stringify(partial), /sensitive/)
  await assert.rejects(failure(403), /HTTP 403/)
})

for (const id of [movement, change]) {
  test(`${id} withholds movements when the date series omits a day`, async () => {
    const r = await read(id, (dim) => (dim === 'date' ? dates.slice(1) : null))
    assert.deepEqual(r.data.daysObserved, { before: 2, after: 3 })
    assert.deepEqual(r.data.missingDays.before, ['2026-11-07'])
    assert.equal(r.data.matchedPages, 1)
    assert.equal(r.data.dailyComplete, false)
    assert.deepEqual(r.findings, [])
    if (id === movement) {
      assert.deepEqual(r.data.losers, [])
      assert.deepEqual(r.data.segments, [])
      assert.deepEqual(r.data.patterns.losers.bySegment, [])
    } else {
      assert.deepEqual(r.data.pages, [])
      assert.equal(r.data.totals.change, null)
    }
  })
  test(
    id +
      ' keeps matched sample separate from one-sided and capped page results',
    async () => {
      const r = await read(
        id,
        (dim, before) =>
          dim === 'page'
            ? before
              ? [row(keep, 50), row(missed, 31)]
              : [row(keep, 0)]
            : null,
        { maxRows: 2 },
      )
      assert.equal(r.data.rowsAtLimit, true)
      assert.equal(r.data.matchedPages, 1)
      assert.deepEqual(r.data.oneWindowOnly, [missed])
      assert.equal(r.data.totals.before.clicks, 50)
      assert.equal(r.data.totals.after.clicks, 0)
      assert.deepEqual(r.findings, [])
      assert.equal((r.data.pages ?? r.data.losers)[0].change.clicks, -50)
    },
  )
  test(`${id} excludes repeated page totals in a window from matched comparisons`, async () => {
    const r = await read(id, (dim, before) =>
      dim === 'page'
        ? before
          ? [row(keep, 50), row(missed, 31), row(missed, 18)]
          : [row(keep, 20), row(missed, 1)]
        : null,
    )
    assert.equal(r.data.matchedPages, 1)
    assert.equal(r.data.totals.before.clicks, 50)
    assert.deepEqual(r.data.oneWindowOnly, [missed])
    assert.match(r.coverage.reasons.join(' '), /repeated page keys/)
  })
}

test('before-after keeps identical date and page filters, including a long URL batch', async () => {
  const long = site + 'a'.repeat(3901)
  const calls = []
  const r = await read(
    change,
    (dim, before, body) => {
      const group = body.dimensionFilterGroups[0]
      assert.equal(group.groupType, 'and')
      const [regex, exact] = group.filters
      assert.equal(regex.expression, '^https://store')
      calls.push([dim, exact.operator])
      if (exact.operator === 'equals') assert.equal(exact.expression, long)
      else {
        assert.ok(new RegExp(exact.expression).test(keep))
        assert.ok(!new RegExp(exact.expression).test(`${keep}x`))
      }
      if (dim === 'page')
        return [
          row(exact.operator === 'equals' ? long : keep, before ? 30 : 20),
        ]
      return dates
    },
    { pageRegex: '^https://store', urls: [keep, long, keep] },
  )
  assert.deepEqual(r.data.filterBatches, { checked: 2, requested: 2 })
  assert.equal(r.data.matchedPages, 2)
  assert.equal(r.data.totals.change.clicks, -20)
  assert.equal(calls.length, 6)
  assert.equal(calls.filter((c) => c[0] === 'date').length, 2)
})

test('before-after identifies unchecked URL batches and excludes out-of-scope page evidence', async () => {
  const long = `${site}${'b'.repeat(3910)}`
  const r = await read(change, undefined, { urls: [keep, long], maxRows: 1 })
  assert.deepEqual(r.data.filterBatches, { checked: 1, requested: 2 })
  assert.deepEqual(r.data.uncheckedUrls, [long])
  assert.deepEqual(r.data.unseenUrls, [])
  const unexpected = await read(change, (d) =>
    d === 'page' ? [row(keep, 12), row('https://outside.test/', 100)] : null,
  )
  assert.equal(unexpected.data.matchedPages, 1)
  assert.equal(unexpected.data.totals.before.clicks, 12)
  assert.equal(unexpected.data.totals.change, null)
  assert.doesNotMatch(JSON.stringify(unexpected), /outside\.test/)
})
test('before-after refuses non-web or credentialed URL filters without making any requests', async () => {
  for (const url of [
    'ftp://example.test/',
    'https://user:secret@store.test/',
  ]) {
    let requests = 0
    await assert.rejects(
      read(
        change,
        () => {
          requests++
        },
        { urls: [url] },
      ),
      /without credentials/,
    )
    assert.equal(requests, 0)
  }
})

test('absent cohorts cannot display zero performance and the impact threshold uses raw counts', async () => {
  for (const id of [impact, movement, change]) {
    const r = await read(id, (dim) =>
      dim === (id === impact ? 'date' : 'page') ? [] : null,
    )
    assert.equal(r.coverage.status, 'unavailable')
    for (const key of ['before', 'after'])
      assert.deepEqual(r.data.totals[key], {
        clicks: null,
        impressions: null,
        ctr: null,
        position: null,
      })
  }
  for (const loss of [299, 300]) {
    const r = await read(impact, (dim) =>
      dim === 'date'
        ? dates.map(({ keys: [date] }, i) => ({
            ...row(date, i === 4 ? 1000 - loss : 1000),
            impressions: 2000,
          }))
        : null,
    )
    assert.equal(r.data.totals.change.clicksPct, -10)
    assert.deepEqual(
      r.findings.map((f) => f.code),
      loss === 300 ? ['update-loss'] : [],
    )
  }
})
