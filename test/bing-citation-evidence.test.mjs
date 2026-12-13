import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeBingCitations, runReport } from '../dist/index.js'

const check = (csv, extra = {}) =>
  runReport(
    'ai.bing-citations',
    { csv, ...extra },
    {
      env: {},
      fetch: async () => assert.fail('No live acquisition for private exports'),
    },
  )
const dated = 'Date,Page,Citations'
const day = (i) => `2026-11-${String(i).padStart(2, '0')}`
const pairs = (page, prior, last) =>
  Array.from({ length: 14 }, (_, i) =>
    [day(i + 1), page, i < 7 ? prior : last].join(','),
  )
const rows = pairs('/guide', 10, 5)
const csv = (...data) => [dated, ...data].join('\n')

test('Bing AI Performance separates observed zeroes, row-only evidence and unavailable counts', async () => {
  const empty = await check(csv('2026-11-01,/a,', '2026-11-02,/b,?'))
  assert.equal(empty.coverage.status, 'unavailable')
  assert.equal(empty.data.totalCitations, null)
  assert.equal(empty.data.rowEvidence.skipped, 2)
  const unknown = await check(
    'Page,Query,Day\n/a,term,11/1/2026\n/a,phrase,11/1/2026',
  )
  assert.equal(unknown.data.countBasis, 'rows')
  assert.equal(unknown.data.rowCount, 2)
  assert.equal(unknown.data.totalCitations, null)
  assert.equal(unknown.data.pagesCitedOnce, null)
  assert.equal(unknown.data.citedPages, null)
  for (const key of ['byPage', 'byDate', 'byQuery']) {
    assert.equal(unknown.data[key][0].citations, null)
    assert.equal(
      unknown.data[key].reduce((a, b) => a + b.rows, 0),
      2,
    )
  }
  assert.deepEqual(unknown.findings, [])
  const zero = await check(csv(...pairs('/empty', 0, 0)))
  assert.equal(zero.data.totalCitations, 0)
  assert.equal(zero.data.pages, 1)
  assert.equal(zero.data.citedPages, 0)
  assert.equal(zero.data.top5Share, null)
  assert.equal(zero.data.byPage[0].share, null)
  assert.deepEqual(zero.data.trend, {
    prior7: 0,
    last7: 0,
    changePct: null,
    lastDay: day(14),
  })
  assert.deepEqual(zero.findings, [])
})

test('Bing AI Performance withholds repeated and conflicting dated keys with evidence for the first source record', async () => {
  const result = await check(
    csv(...rows, rows[5], `${day(9)},/guide,55`, `${day(1)},/other,2`),
  )
  assert.deepEqual(result.data.rowEvidence, {
    accepted: 13,
    skipped: 0,
    excluded: 4,
    undated: 0,
    duplicates: 1,
    conflicts: 1,
    examples: [
      { record: 15, reason: 'repeated count', first: 6 },
      { record: 16, reason: 'conflicting count', first: 9 },
    ],
  })
  assert.deepEqual(result.data.missingDays, [day(6), day(9)])
  assert.equal(result.data.totalCitations, 92)
  assert.equal(result.data.trend, null)
  assert.equal(result.data.pageWeeks, null)
  assert.deepEqual(result.findings, [])
  const only = await check(csv(rows[0], rows[0]))
  assert.equal(only.coverage.status, 'unavailable')
  assert.equal(only.data.rowEvidence.excluded, 2)
  const different = await check(
    [`${dated},Grounding Query`, `${rows[0]},one`, `${rows[0]},two`].join('\n'),
  )
  assert.equal(different.data.totalCitations, 20)
  assert.equal(different.data.rowEvidence.excluded, 0)
})

test('Bing AI Performance rejects bad quoting, ambiguous surfaces, ambiguous counts and malformed records without echoing input', async () => {
  for (const bad of [
    'Page,Citations,Copilot Citations\n/a,2,2',
    'Date,Page,URL,Citations\n2026-11-01,/a,/other,7',
    'Date,Page,Date,Count\n2026-11-01,/a,2026-11-30,7',
    'Page,Citations\n"private-source,33',
    'Page,Citations\n"private-source"x,33',
  ]) {
    await assert.rejects(
      check(bad),
      (e) =>
        ['CSV_FORMAT', 'CSV_HEADERS'].includes(e.code) &&
        !e.message.includes('private-source'),
    )
  }
  const clipped = await check(
    csv(
      ...rows,
      '2026-11-01,/c,"1,2"',
      '2026-11-01,/d,5.3',
      '2026-11-01,/e,illegal,record',
      '2026-11-01,/f,-4',
      '2026-11-01,Total,1000',
      '2026-11-01,/g,9007199254740992',
    ),
  )
  assert.equal(clipped.data.totalCitations, 105)
  assert.equal(clipped.data.rowEvidence.skipped, 6)
  assert.equal(clipped.data.trend, null)
  assert.deepEqual(clipped.findings, [])
  await assert.rejects(
    check(csv(`${day(1)},/a,9007199254740991`, `${day(2)},/a,1`)),
    { code: 'CSV_NUMBER' },
  )
})

test('Bing AI Performance validates whole calendar fields and excludes grouped weeks from daily evidence', async () => {
  const dates = await check(
    csv(
      ...rows.slice(0, 11),
      '2026-11-12 to 2026-11-15,/guide,5',
      '11/13/2026f,/guide,5',
      '2026-11-14T26:33:12Z,/guide,5',
    ),
  )
  assert.equal(dates.data.rowEvidence.undated, 3)
  assert.equal(dates.data.totalCitations, 105)
  assert.equal(dates.data.byDate.length, 11)
  assert.equal(dates.data.trend, null)
  assert.deepEqual(dates.findings, [])
  for (const grouped of ['Week', 'Period']) {
    const result = await check(csv(...rows).replace('Date', grouped))
    assert.equal(result.data.totalCitations, 105)
    assert.equal(result.data.trend, null)
    assert.deepEqual(result.data.byDate, [])
  }
  const leap = analyzeBingCitations(
    'Date;Page;Citations\n2/29/2024;/help;1,000\n2024-03-01T00:01:23.321+01:00;/help;250\n2023-02-29;/help;20',
  )
  assert.equal(leap.data.byDate.length, 2)
  assert.equal(leap.data.firstDay, '2024-02-29')
  assert.equal(leap.data.lastDay, '2024-03-01')
  assert.equal(leap.data.totalCitations, 1270)
  assert.equal(leap.data.rowEvidence.undated, 1)
})

test('Bing AI Performance separates the export decline from weekly page evidence and orders by matched losses', async () => {
  const mixed = await check(
    csv(
      ...pairs('/top', 13, 13),
      ...pairs('/loss', 12, 0),
      ...pairs('/new', 0, 1).slice(7),
    ),
  )
  const d = mixed.data
  assert.equal(d.byPage[0].page, '/top')
  assert.deepEqual(d.pageWeeks, {
    comparable: 2,
    incomplete: 1,
    rows: [
      {
        page: '/loss',
        priorDays: 7,
        lastDays: 7,
        prior7: 84,
        last7: 0,
        change: -84,
        changePct: -100,
      },
      {
        page: '/top',
        priorDays: 7,
        lastDays: 7,
        prior7: 91,
        last7: 91,
        change: 0,
        changePct: 0,
      },
      {
        page: '/new',
        priorDays: 0,
        lastDays: 7,
        prior7: null,
        last7: 7,
        change: null,
        changePct: null,
      },
    ],
  })
  assert.equal(
    mixed.findings.find((f) => f.code === 'citations-declining').url,
    '/loss',
  )
  const sliced = await check(
    csv(...pairs('/top', 13, 13), ...pairs('/loss', 12, 0)),
    { limit: 1 },
  )
  assert.equal(sliced.data.pageWeeks.comparable, 2)
  assert.equal(sliced.data.pageWeeks.rows.length, 1)
  assert.equal(sliced.data.pageWeeks.rows[0].page, '/loss')
  const disjoint = await check(
    csv(
      ...pairs('/prior', 10, 0).slice(0, 7),
      ...pairs('/last', 0, 5).slice(7),
    ),
  )
  assert.equal(disjoint.data.trend.changePct, -50)
  assert.equal(disjoint.data.pageWeeks.comparable, 0)
  assert.equal(
    disjoint.findings.find((f) => f.code === 'citations-declining').url,
    '',
  )
  assert.match(disjoint.coverage.reasons.join(' '), /cannot isolate Copilot/)
})
