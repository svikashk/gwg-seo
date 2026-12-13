import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ga4Rows } from '../dist/google.js'
import { analytics, searchConsole } from '../dist/index.js'

const dates = { startDate: '2026-10-01', endDate: '2026-10-07' }
const site = { site: 'sc-domain:example.com', ...dates }
const property = { property: '123456', ...dates }
const mock = (data) => ({
  accessToken: 'test-only',
  fetch: async () => Response.json(data),
})
const searchRow = (n) => ({
  keys: [`private-keyword-${n}`, 'https://example.com/'],
  clicks: 2,
  impressions: 100,
  ctr: 0.02,
  position: 4,
})
const privateFailure = (e) =>
  e.code === 'GOOGLE_RESPONSE' && !/private-|fixture-only/.test(e.message)
test('Search Console rejects out-of-range CTR and excludes repeated complete dimension tuples even across pages', async () => {
  const row = searchRow(1)
  await assert.rejects(
    searchConsole(site, mock({ rows: [{ ...row, ctr: 1.01 }] })),
    privateFailure,
  )
  const duplicate = await searchConsole(
    site,
    mock({ rows: [row, { ...row, clicks: 3, ctr: 0.03 }] }),
  )
  assert.equal(duplicate.coverage.status, 'partial')
  assert.deepEqual(duplicate.data.rows, [])
  const calls = []
  const partial = await searchConsole(
    { ...site, maxRows: 1001 },
    {
      accessToken: 'test-only',
      fetch: async (_, init) => {
        const request = JSON.parse(init.body)
        calls.push(request.startRow)
        return Response.json({
          rows: request.startRow
            ? [searchRow(988)]
            : Array.from({ length: 1000 }, (_, n) => searchRow(n)),
        })
      },
    },
  )
  assert.equal(partial.data.rows.length, 999)
  assert.equal(partial.coverage.status, 'partial')
  assert.match(
    partial.coverage.reasons.join(' '),
    /Excluded all 2 affected rows/,
  )
  assert.doesNotMatch(partial.coverage.reasons.join(' '), /private-keyword/)
  assert.ok(
    !partial.data.rows.some((row) => row.keys[0] === 'private-keyword-988'),
  )
  assert.deepEqual(calls, [0, 1000])
  const result = await searchConsole(
    site,
    mock({
      rows: [
        row,
        {
          ...row,
          keys: [row.keys[0], 'https://example.com/other'],
          ctr: 1,
          clicks: 100,
        },
      ],
    }),
  )
  assert.equal(result.data.rows.length, 2)
})

const request = {
  dateRanges: [dates],
  dimensions: [{ name: 'landingPagePlusQueryString' }],
  metrics: ['sessions', 'engagedSessions', 'keyEvents'].map((name) => ({
    name,
  })),
  limit: 10,
}
const landing = (path, ...values) => ({
  dimensionValues: [{ value: path }],
  metricValues: values.map((value) => ({ value })),
})
const row = landing('/private-path', '15', '9', '1.25')
const body = {
  dimensionHeaders: request.dimensions,
  metricHeaders: request.metrics,
  rows: [row],
  rowCount: 1,
}
test('raw and derived GA4 exports refuse mislabelled, duplicated, oversized and malformed observations', async () => {
  for (const change of [
    { metricHeaders: [...body.metricHeaders].reverse() },
    { dimensionHeaders: [{ name: 'sessionSource' }] },
    { rows: [row, row], rowCount: 2 },
    { rows: [landing('x'.repeat(4097), '10', '2', '0')] },
    { rows: [landing('/', '10', '2', '0x10')] },
    { rows: [landing('/', '10', '2', '0'.repeat(130))] },
    { metadata: { subjectToThresholding: 'false' } },
    { metadata: { samplingMetadatas: 'unknown' } },
    { rowCount: 0 },
  ]) {
    const ctx = mock({ ...body, ...change })
    await assert.rejects(analytics(property, ctx), privateFailure)
    await assert.rejects(
      ga4Rows(property.property, request, ctx),
      privateFailure,
    )
  }
  await assert.rejects(
    analytics(
      property,
      mock({ ...body, rows: [landing('/', '15', '9', '-1')] }),
    ),
    privateFailure,
  )
})
test('raw GA4 preserves fractional key events and treats an explicit other row as grouped even without metadata', async () => {
  const { data, coverage } = await analytics(property, mock(body))
  assert.deepEqual(data.rows[0], row)
  assert.equal(coverage.status, 'complete')
  const grouped = await analytics(
    property,
    mock({ ...body, rows: [landing('(other)', '15', '9', '0')] }),
  )
  assert.equal(grouped.coverage.status, 'partial')
  assert.match(grouped.coverage.reasons.join(' '), /\(other\)/)
  assert.equal(grouped.data.rows[0].metricValues[2].value, '0')
})
