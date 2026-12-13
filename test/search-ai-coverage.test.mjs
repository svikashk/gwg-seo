import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from 'csv-parse/sync'
import {
  analyzeAiFeatures,
  briefReport,
  renderReport,
  runReport,
} from '../dist/index.js'

const site = 'sc-domain:shop.example'
const current = {
  startDate: '2026-11-07',
  endDate: '2026-11-08',
  site,
  filters: 'mobile',
}
const previous = { ...current, startDate: '2026-11-05', endDate: '2026-11-06' }
const periods = { current, previous, overall: current }
const page = (clicks, impressions, path = 'guide') => ({
  page: `https://shop.example/${path}`,
  clicks,
  impressions,
})
const rows = {
  ai: [page(5, 100)],
  previousAi: [page(10, 200)],
  overall: [page(25, 400), page(15, 100, 'elsewhere')],
}
const analyze = (extra = {}) =>
  analyzeAiFeatures({ ...rows, periods, ...extra })

test('AI shares divide supplied AI counts by inclusive Web totals, independent of display limit', () => {
  const a = analyze({ limit: 1 })
  assert.equal(a.totals.aiShareOfClicks, 0.125)
  assert.equal(a.totals.aiShareOfImpressions, 0.2)
  assert.equal(a.topPages[0].aiShareOfImpressions, 0.25)
  assert.equal(a.totals.aiClicksChangePct, -50)
  assert.equal(a.declining.length, 1)
  assert.equal(a.coverageDetails.webPages, 2)
  assert.deepEqual(a.warnings, [])
})

test('missing, shorter, overlapping, later and differently filtered prior ranges withhold comparisons', () => {
  for (const bad of [
    null,
    { ...previous, startDate: previous.endDate },
    { ...previous, startDate: '2026-11-06', endDate: '2026-11-07' },
    { ...previous, startDate: '2026-11-09', endDate: '2026-11-10' },
    { ...previous, site: 'sc-domain:different.example' },
    { ...previous, filters: undefined },
    { ...previous, searchType: 'discover' },
  ]) {
    const a = analyze({ periods: { ...periods, previous: bad } })
    assert.equal(a.totals.aiClicksChangePct, null)
    assert.equal(a.topPages[0].previousAi, null)
    assert.equal(a.unmatched.previousOnly, null)
    assert.deepEqual(a.declining, [])
    assert.equal(a.totals.aiShareOfImpressions, 0.2)
    assert.match(a.warnings.join(' '), /Prior window/)
  }
  const b = analyze({ periods: undefined })
  assert.equal(b.totals.aiClicksChangePct, -50)
  assert.match(b.warnings.join(' '), /not verified/)
})

test('Web periods must exactly match current AI dates, property, search type and filters', () => {
  for (const bad of [
    null,
    previous,
    { ...current, filters: 'desktop' },
    { ...current, site: 'sc-domain:another.example' },
    { ...current, searchType: 'image' },
  ]) {
    const a = analyze({ periods: { ...periods, overall: bad } })
    assert.equal(a.totals.aiShareOfClicks, null)
    assert.equal(a.topPages[0].aiShareOfImpressions, null)
    assert.equal(a.totals.aiClicksChangePct, -50)
    assert.match(a.warnings.join(' '), /Web window/)
  }
  assert.throws(
    () =>
      analyze({
        periods: { current: { ...current, startDate: '2026-02-30' } },
      }),
    /valid start/,
  )
  assert.throws(
    () =>
      analyze({ periods: { current: { ...current, searchType: 'discover' } } }),
    /Web Search/,
  )
})

test('missing, impossible or zero Web denominators leave shares unknown for affected metrics', () => {
  const incomplete = analyze({ ai: [...rows.ai, page(0, 200, 'absent')] })
  assert.equal(incomplete.coverageDetails.missingWeb, 1)
  assert.equal(incomplete.totals.aiShareOfImpressions, null)
  assert.equal(incomplete.topPages[0].aiShareOfImpressions, 0.25)
  const impossible = analyze({
    overall: [page(10, 80), page(40, 920, 'another')],
  })
  assert.equal(impossible.totals.aiShareOfClicks, 0.1)
  assert.equal(impossible.totals.aiShareOfImpressions, null)
  assert.equal(impossible.topPages[0].aiShareOfImpressions, null)
  assert.match(impossible.warnings.join(' '), /exceed/)
  const missing = analyze({ ai: [page(0, 0)], overall: [page(0, 0)] })
  assert.equal(missing.totals.aiShareOfClicks, null)
  assert.equal(missing.totals.aiShareOfImpressions, null)
  assert.equal(missing.topPages[0].ai.ctr, null)
})

test('independent row caps and disjoint page sets suppress affected totals and retain matched pages', () => {
  for (const key of ['ai', 'previousAi', 'overall']) {
    const a = analyze({ capped: { [key]: true } })
    assert.equal(a.totals.aiClicksChangePct, key === 'overall' ? -50 : null)
    assert.equal(a.totals.aiShareOfClicks, key === 'previousAi' ? 0.125 : null)
    assert.equal(a.topPages[0].aiClicksChangePct, -50)
    assert.equal(a.coverageDetails.capped[key], true)
    assert.match(a.warnings.join(' '), /row cap/)
  }
  const a = analyze({
    ai: [...rows.ai, page(1, 200, 'new')],
    previousAi: [...rows.previousAi, page(60, 1000, 'old')],
  })
  assert.deepEqual(a.unmatched, { currentOnly: 1, previousOnly: 1 })
  assert.equal(a.totals.aiImpressionsChangePct, null)
  assert.equal(a.declining.length, 1)
  assert.equal(a.declining[0].page, rows.ai[0].page)
})

test('missing page counts, observed zeros and rare nonzero rates have different meanings', () => {
  const empty = analyzeAiFeatures({ ai: [] })
  assert.deepEqual(empty.totals.ai, {
    clicks: null,
    impressions: null,
    ctr: null,
  })
  assert.equal(empty.coverageDetails.webPages, null)
  assert.equal(empty.coverageDetails.previousPages, null)
  const tiny = analyze({ ai: [page(0, 49)] })
  assert.equal(tiny.medianPageAiCtr, null)
  assert.equal(tiny.medianIsZero, false)
  assert.equal(tiny.totals.ai.ctr, 0)
  const zero = analyze({ ai: [page(0, 50)] })
  assert.equal(zero.medianPageAiCtr, 0)
  assert.equal(zero.medianIsZero, true)
  const low = analyze({ ai: [page(1, 100000)] })
  assert.equal(low.medianPageAiCtr, 0.00001)
  for (const value of [-1, null, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => analyze({ ai: [page(value, 100)] }), /whole/)
})

test('decline and low CTR thresholds operate on raw counts before display rounding', () => {
  const run = (ai, prior) =>
    analyze({ ai: [ai], previousAi: [prior] }).declining.length
  assert.equal(run(page(5, 7001), page(5, 10000)), 0)
  assert.equal(run(page(5, 7000), page(5, 10000)), 1)
  assert.equal(run(page(4, 100), page(8, 100)), 0)
  assert.equal(run(page(5, 100), page(10, 100)), 1)
  assert.equal(run(page(0, 20), page(10, 49)), 0)
  assert.equal(run(page(7001, 30000), page(10000, 30000)), 0)
  const a = analyze({
    ai: [
      page(1999, 100000, 'near'),
      page(2, 100, 'exact'),
      page(4, 100, 'median'),
      page(5, 100, 'high'),
      page(6, 100, 'best'),
    ],
  })
  assert.deepEqual(
    a.shownNotClicked.map((x) => x.page),
    [page(0, 0, 'near').page],
  )
})

test('sparse property series has coverage gaps without fabricated dates or a total change', () => {
  const day = { date: current.startDate, clicks: 0, impressions: 0 }
  const a = analyze({ daily: [day] })
  assert.deepEqual(a.daily, [{ ...day, ctr: null }])
  assert.equal(a.coverageDetails.missingDays, 1)
  assert.equal(a.totals.aiClicksChangePct, null)
  assert.throws(() => analyze({ daily: [day, day] }), /distinct/)
  assert.throws(
    () => analyze({ daily: [{ ...day, date: previous.endDate }] }),
    /within/,
  )
})

const dates = { startDate: current.startDate, endDate: current.endDate }
const raw = (key, clicks = 5, impressions = 100) => ({
  keys: [key],
  clicks,
  impressions,
  ctr: clicks / impressions,
  position: 4,
})
const fixture = (changes = {}, log = [], params = {}) =>
  runReport(
    'search.ai-features',
    { site, ...dates, ...params },
    {
      now: new Date('2026-12-07T00:00:00Z'),
      google: {
        accessToken: 'fixture',
        fetch: async (url, init) => {
          const body = JSON.parse(init.body)
          log.push({ url: String(url), body })
          const key =
            body.scope !== 'generativeAi'
              ? 'overall'
              : body.dimensions[0] === 'date'
                ? 'daily'
                : body.startDate === previous.startDate
                  ? 'previous'
                  : 'current'
          const path = rows.ai[0].page
          const values =
            changes[key] ??
            {
              current: [raw(path)],
              previous: [raw(path, 20, 400)],
              overall: [raw(path, 40, 500)],
              daily: [raw(current.startDate), raw(current.endDate)],
            }[key]
          if (typeof values === 'number')
            return new Response('secret-debug-detail', { status: values })
          return Response.json({ rows: values })
        },
      },
    },
  )

test('report uses final Web Search data and equally long previous periods, without GA4 calls', async () => {
  const log = []
  const a = await fixture({}, log)
  assert.equal(log.length, 4)
  assert.ok(
    log.every(
      ({ url, body }) =>
        url.endsWith('/searchAnalytics/query') &&
        body.type === 'web' &&
        body.dataState === 'final',
    ),
  )
  assert.deepEqual(a.data.previousWindow, {
    startDate: previous.startDate,
    endDate: previous.endDate,
  })
  assert.equal(a.data.totals.aiClicksChangePct, -75)
  assert.match(a.coverage.reasons.join(' '), /GA4/)
  const capped = await fixture({}, [], { maxRows: 1 })
  assert.equal(capped.data.totals.aiClicksChangePct, null)
  assert.equal(capped.data.totals.aiShareOfClicks, null)
  assert.equal(capped.data.topPages[0].aiShareOfImpressions, 0.2)
  assert.deepEqual(capped.data.coverageDetails.capped, {
    ai: true,
    previousAi: true,
    overall: true,
  })
})

test('a malformed or unavailable optional series leaves current AI page counts usable', async () => {
  const partial = await fixture({
    overall: 403,
    previous: 503,
    daily: [raw('2026-02-30')],
  })
  assert.equal(partial.coverage.status, 'partial')
  assert.equal(partial.data.totals.ai.clicks, 5)
  assert.equal(partial.data.totals.overall, null)
  assert.equal(partial.data.totals.previousAi, null)
  assert.equal(partial.data.coverageDetails.webPages, null)
  assert.equal(partial.data.coverageDetails.previousPages, null)
  assert.equal(partial.data.coverageDetails.missingDays, null)
  assert.equal(partial.data.requests, 2)
  assert.deepEqual(partial.data.failedSources.sort(), [
    'Daily AI series',
    'Overall Web pages',
    'Previous AI pages',
  ])
  assert.doesNotMatch(JSON.stringify(partial), /secret-debug-detail/)
  const invalid = await fixture({
    overall: [raw('', 50)],
    previous: [raw('path', 1.5)],
    daily: [raw(current.startDate), raw(current.startDate)],
  })
  assert.equal(invalid.data.failedSources.length, 3)
  assert.equal(invalid.data.topPages[0].ai.impressions, 100)
  const noWeb = await fixture({ overall: 429 })
  assert.equal(noWeb.data.declining.length, 1)
  assert.equal(noWeb.data.totals.aiShareOfImpressions, null)
})

test('invalid, unavailable or unsettled periods avoid unnecessary requests', async () => {
  const log = []
  for (const change of [
    { startDate: '2026-02-30' },
    { endDate: '2026-12-08' },
    { startDate: '2026-05-02', endDate: '2026-05-17' },
  ]) {
    await assert.rejects(fixture({}, log, change), { code: 'INVALID_DATE' })
  }
  assert.equal(log.length, 0)
  const empty = await fixture({ current: [] }, log)
  assert.equal(log.length, 1)
  assert.equal(empty.coverage.status, 'unavailable')
  assert.equal(empty.data.totals.ai.clicks, null)
  const recent = await fixture({ daily: [] }, [], {
    startDate: '2026-12-05',
    endDate: '2026-12-06',
  })
  assert.equal(recent.data.previousWindow, null)
  assert.equal(recent.data.requests, 3)
  assert.match(recent.coverage.reasons.join(' '), /may not be final/)
})

test('very long URLs preserve full totals and pre-display list sizes within output limits', async () => {
  const long = Array.from({ length: 500 }, (_, i) =>
    raw(page(0, 0, i + 'x'.repeat(3999)).page),
  )
  const r = await fixture({ current: long, previous: [], overall: [] }, [], {
    limit: 1000,
  })
  assert.ok(Buffer.byteLength(JSON.stringify(r, null, 2)) < 2_000_000)
  assert.equal(r.data.totals.ai.clicks, 2500)
  assert.equal(r.data.coverageDetails.listed.topPages, 500)
  assert.ok(r.data.topPages.length > 0 && r.data.topPages.length < 500)
  assert.match(r.coverage.reasons.join(' '), /output limit/)
})

test('matched cohorts compare only the URL intersection before display limits and flag selection bias', () => {
  const a = analyze({
    ai: [
      page(3, 90),
      page(2, 10),
      page(10, 200, 'pricing'),
      page(100, 700, 'new'),
    ],
    previousAi: [page(10, 200), page(20, 300, 'pricing'), page(3, 500, 'old')],
    limit: 1,
  })
  assert.equal(a.topPages.length, 1)
  assert.equal(a.totals.aiClicksChangePct, null)
  const m = a.matchedPages
  assert.equal(m.pages, 2)
  assert.equal(m.current.clicks, 15)
  assert.equal(m.previous.clicks, 30)
  assert.equal(m.clicksChangePct, -50)
  assert.equal(m.impressionsChangePct, -40)
  assert.equal(m.previousImpressionShare, 0.5)
  assert.equal(m.currentImpressionShare, 0.3)
  assert.match(m.scope, /bias/)
  assert.equal(
    analyze({ previousAi: [page(0, 0)] }).matchedPages.clicksChangePct,
    null,
  )
  for (const options of [
    { previousAi: [page(3, 15, 'other')] },
    { daily: [] },
    { daily: null },
    { capped: { previousAi: true } },
    { capped: { ai: true } },
    { periods: { current } },
  ]) {
    assert.equal(analyze(options).matchedPages, null)
  }
})

test('the live verifier reproduces matched sums without retaining page names', async () => {
  const { verifyAiPages } = await import('../scripts/verify-ai-pages.mjs')
  const r = await verifyAiPages(site, {
    now: new Date('2026-12-13T00:00:00Z'),
    google: {
      accessToken: 'fixture',
      fetch: async (_url, init) => {
        const q = JSON.parse(init.body)
        const earlier = q.startDate === '2026-10-14'
        const ai = q.scope === 'generativeAi'
        let values
        if (q.dimensions[0] === 'date')
          values = Array.from({ length: 28 }, (_, i) =>
            raw(
              new Date(Date.parse(q.startDate) + i * 86400000)
                .toISOString()
                .slice(0, 10),
            ),
          )
        else
          values = [
            raw('https://example.org/hidden', earlier ? 1 : 2, 10),
            raw(
              `https://example.org/${earlier ? 'yesterday' : 'today'}`,
              3,
              10,
            ),
          ]
        if (ai) for (const row of values) delete row.position
        return Response.json({ rows: values })
      },
    },
  })
  assert.equal(r.status, 'ok')
  assert.equal(r.matched, 1)
  assert.equal(r.exportedPages, 3)
  assert.equal(r.exactExport, true)
  assert.equal(r.aggregateChange, false)
  assert.doesNotMatch(JSON.stringify(r), /hidden|fixture|example.org/)
})

test('AI page evidence preserves all 71 observed addresses and full ranks independently of the display slice', () => {
  const ai = Array.from({ length: 70 }, (_, i) =>
    page(i < 35 ? 30 : 0, 100, 'p' + String(i).padStart(2, '0')),
  )
  const previousAi = [
    ...ai.map((r) => ({ ...r, clicks: 60, impressions: 200 })),
    page(4, 55, 'retired'),
  ]
  const a = analyze({ ai, previousAi, overall: ai, exportPages: true })
  assert.equal(a.topPages.length, 25)
  assert.equal(a.declining.length, 25)
  assert.deepEqual(a.coverageDetails.listed, {
    topPages: 70,
    shownNotClicked: 35,
    declining: 70,
  })
  assert.equal(a.pageEvidence.length, 71)
  assert.equal(a.pageEvidence.filter((r) => r.declineRank).length, 70)
  assert.equal(
    a.pageEvidence.filter((r) => r.flag === 'shown-not-clicked|declining')
      .length,
    35,
  )
  assert.deepEqual(
    a.pageEvidence.map((r) => r.page),
    [...ai.map((r) => r.page), previousAi.at(-1).page],
  )
  const tail = a.pageEvidence[69],
    old = a.pageEvidence[70]
  assert.deepEqual(
    [tail.aiClicks, tail.clickRank, tail.shownRank, tail.aiShareOfImpressions],
    [0, 70, 35, 1],
  )
  assert.deepEqual(
    [
      old.aiClicks,
      old.previousAiClicks,
      old.flag,
      old.clickRank,
      old.periodStatus,
    ],
    [null, 4, '', null, 'previous-only'],
  )
  const short = analyze({
    ai,
    previousAi,
    overall: ai,
    exportPages: true,
    limit: 1,
  })
  assert.deepEqual(short.pageEvidence, a.pageEvidence)
  assert.equal(analyze({ ai, previousAi }).pageEvidence, undefined)
})
test('AI export cannot join a different property, infer missing clicks or turn a failed comparison into a loss', async () => {
  const mismatch = analyze({
    periods: { ...periods, previous: { ...previous, site: 'other' } },
    exportPages: true,
  })
  assert.deepEqual(
    [
      mismatch.pageEvidence[0].periodStatus,
      mismatch.pageEvidence[0].previousAiClicks,
    ],
    ['current', null],
  )
  const r = await fixture({ previous: 503, overall: 503 }, [], {
    exportPages: true,
  })
  const [first] = parse(renderReport(r, 'csv'), { columns: true })
  assert.equal(first.periodStatus, 'current')
  assert.equal(first.aiShareOfImpressions, '')
  assert.equal(first.previousAiClicks, '')
  assert.match(first.failedSources, /Previous AI pages/)
  assert.equal(first.declineRank, '')
  const cents = analyze({ ai: [page(0, 0, 'fresh')], exportPages: true })
  assert.equal(cents.pageEvidence[0].periodStatus, 'current-only')
  assert.equal(cents.pageEvidence[0].aiCtr, null)
  const capped = await fixture({}, [], { maxRows: 1, exportPages: true })
  assert.ok(
    parse(renderReport(capped, 'csv'), { columns: true }).every(
      (x) => x.aiCapped === 'true' && x.previousCapped === 'true',
    ),
  )
  const log = []
  await assert.rejects(
    fixture({}, log, { pageCursor: '1.' + 'a'.repeat(64) }),
    /exportPages/,
  )
  assert.equal(log.length, 0)
})
test('AI report export batches respect two megabytes, reproduce every page and reject changed evidence', async () => {
  const long = Array.from({ length: 501 }, (_, i) =>
    raw(page(0, 0, i + 'x'.repeat(3880)).page),
  )
  const input = { current: long, previous: [], overall: [] }
  const options = { exportPages: true, limit: 1000 }
  let pageCursor, firstCursor
  const urls = []
  do {
    const r = await fixture(input, [], { ...options, pageCursor })
    const e = r.data.pageExport
    assert.ok(Buffer.byteLength(renderReport(r, 'json')) < 2000000)
    assert.equal(e.offset, urls.length)
    assert.equal(e.total, long.length)
    const csv = parse(renderReport(r, 'csv'), { columns: true })
    assert.equal(csv.length, e.returned)
    assert.ok(csv.every((x) => x.nextCursor === (e.nextCursor ?? '')))
    urls.push(...csv.map((x) => x.page))
    assert.ok(
      briefReport(r).evidence.some(
        (x) => x.ref === '/data/pageExport' && x.value.total === 501,
      ),
    )
    assert.match(renderReport(r, 'markdown'), /AI page export/)
    pageCursor = e.nextCursor
    firstCursor ??= pageCursor
    assert.ok(urls.length <= 501)
  } while (pageCursor)
  assert.ok(firstCursor)
  assert.deepEqual(urls, long.map((r) => r.keys[0]).sort())
  const changed = {
    ...input,
    current: long.with(500, { ...long[500], clicks: 9 }),
  }
  await assert.rejects(
    fixture(changed, [], { ...options, pageCursor: firstCursor }),
    { code: 'SCOPE_MISMATCH' },
  )
  await assert.rejects(
    fixture(input, [], {
      ...options,
      minImpressions: 51,
      pageCursor: firstCursor,
    }),
    { code: 'SCOPE_MISMATCH' },
  )
})

test('a repeated primary Google AI page halts an export and repeated prior rows invalidate only the comparison', async () => {
  const duplicates = [
    raw('https://example.org/one'),
    raw('https://example.org/one', 20),
  ]
  await assert.rejects(
    fixture({ current: duplicates }, [], { exportPages: true }),
    /duplicate AI page keys/,
  )
  const r = await fixture({ previous: duplicates }, [], { exportPages: true })
  assert.equal(r.data.pageEvidence.length, 1)
  assert.equal(r.data.pageEvidence[0].previousAiClicks, null)
  assert.deepEqual(r.data.failedSources, ['Previous AI pages'])
  assert.equal(r.data.totals.aiClicksChangePct, null)
})
