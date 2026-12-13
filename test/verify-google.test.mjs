import assert from 'node:assert/strict'
import { test } from 'node:test'
import { verifyGoogle } from '../scripts/verify-google.mjs'

const params = {
  site: 'sc-domain:fixture.invalid',
  property: '12345678',
  eventName: 'Exact_Booking',
}
const dates = { startDate: '2026-12-02', endDate: '2026-12-08' }
const privatePath = 'https://fixture.invalid/hidden'
const row = (dims, ...values) => ({
  dimensionValues: dims.map((value) => ({ value })),
  metricValues: values.map((value) => ({ value: String(value) })),
})
const discovery = {
  rows: [row(['page_view'], 500, 0), row([params.eventName], 12, 3.5)],
}
const preview = {
  rows: [
    row(['/secret', 'google', 'Organic Search'], 8, 2.25),
    row(['/booking', 'chatgpt.com', 'Referral'], 4, 1.25),
  ],
}
const exact = { rows: [row([params.eventName], 12, 3.5)] }

function search(body, sparse) {
  const make = (k) => ({
    keys: [k],
    clicks: 10,
    impressions: 100,
    position: 4,
    ctr: 0.1,
  })
  if (body.dimensions[0] === 'date') {
    const first = Date.parse(body.startDate)
    return {
      rows: Array.from({ length: sparse ? 6 : 7 }, (_, i) =>
        make(new Date(first + i * 86400000).toISOString().slice(0, 10)),
      ),
    }
  }
  return {
    rows: [make(body.dimensions[0] === 'page' ? privatePath : 'secret-query')],
  }
}
async function fixture(options = {}, eventName = params.eventName) {
  const calls = []
  const google = {
    accessToken: 'fixture-never-reveal',
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push(body)
      if (url.endsWith('/searchAnalytics/query')) {
        if (options.searchFailure)
          throw Object.assign(Error(privatePath), { code: privatePath })
        return Response.json(search(body, options.sparse))
      }
      if (url.endsWith('/index:inspect'))
        return Response.json({
          inspectionResult: { indexStatusResult: { verdict: 'PASS' } },
        })
      assert.ok(url.endsWith(':runReport'))
      const dims = body.dimensions.map((x) => x.name)
      if (dims[0] === 'sessionSource') return Response.json({})
      if (dims[0] === 'landingPagePlusQueryString')
        return Response.json(
          options.analytics ?? {
            rowCount: 1,
            rows: [row(['/private?test=1'], 10, 7, 2)],
          },
        )
      const key =
        dims[0] === 'landingPage'
          ? 'preview'
          : body.dimensionFilter
            ? 'exact'
            : 'discovery'
      if (options.rejectKeys && body.metrics.length === 2)
        return new Response(privatePath, { status: 400 })
      if (options.fail === key)
        return new Response(privatePath, { status: 403 })
      const reply = options[key] ?? { preview, discovery, exact }[key]
      const data = { rowCount: reply.rows?.length, ...reply }
      if (options.rejectKeys)
        return Response.json({
          ...data,
          rows: data.rows.map((r) => ({
            ...r,
            metricValues: [r.metricValues[0]],
          })),
        })
      return Response.json(data)
    },
  }
  const result = await verifyGoogle(
    { ...params, eventName },
    { now: new Date('2026-12-13T00:00:00Z'), google },
  )
  assert.doesNotMatch(
    JSON.stringify(result),
    /fixture|12345678|Exact_Booking|chatgpt|hidden|secret|page_view|private/,
  )
  return {
    ...result,
    calls,
    check: (id) => result.checks.find((r) => r.id === id),
    selected: result.checks.find(
      (r) => r.id === 'analytics.conversions.selected',
    ),
  }
}

test('read-only fixture reconciles discovery, exact event, landing rows, fractional key events and channel sums', async () => {
  const r = await fixture()
  assert.equal(r.exitCode, 0)
  assert.equal(r.checks.length, 8)
  assert.equal(r.check('google.search').status, 'ok')
  assert.equal(r.check('index.inspect').rows, 1)
  assert.equal(r.check('search.overview').status, 'ok')
  assert.equal(r.check('search.decay').status, 'empty')
  assert.equal(r.check('search.ai-referrals').status, 'empty')
  assert.equal(r.check('analytics.conversions.discovery').rows, 2)
  assert.equal(r.selected.status, 'ok')
  assert.equal(r.selected.positiveKeyEvents, true)
  const eventReads = r.calls.filter((b) => b.metrics?.[0].name === 'eventCount')
  assert.deepEqual(
    eventReads.map((b) => b.dimensions.map((d) => d.name)),
    [
      ['eventName'],
      ['landingPage', 'sessionSource', 'sessionDefaultChannelGroup'],
      ['eventName'],
    ],
  )
  for (const read of eventReads) assert.deepEqual(read.dateRanges, [dates])
  assert.equal(eventReads[0].dimensionFilter, undefined)
  for (const read of eventReads.slice(1)) {
    assert.deepEqual(read.dimensionFilter.filter, {
      fieldName: 'eventName',
      stringFilter: {
        value: params.eventName,
        caseSensitive: true,
        matchType: 'EXACT',
      },
    })
  }
})

test('an omitted selection never chooses the highest-count event or makes a preview call', async () => {
  const r = await fixture({}, '')
  assert.equal(r.selected.status, 'skipped')
  assert.equal(
    r.calls.filter((b) => b.metrics?.[0].name === 'eventCount').length,
    1,
  )
})

test('complete but contradictory event and key-event totals fail the verifier', async () => {
  for (const options of [
    { exact: { rows: [row([params.eventName], 15, 3.5)] } },
    {
      preview: {
        rows: [row(['/private', 'google', 'Organic Search'], 13, 3.5)],
      },
    },
    { discovery: { rows: [row([params.eventName], 11, 3.5)] } },
  ]) {
    const r = await fixture(options)
    assert.equal(r.exitCode, 1)
    assert.equal(r.selected.reason, 'event-count')
  }
  const keys = await fixture({
    exact: { rows: [row([params.eventName], 12, 3.25)] },
  })
  assert.equal(keys.exitCode, 1)
  assert.equal(keys.selected.reason, 'key-events')
  const wrong = await fixture({
    exact: { rows: [row([params.eventName.toLowerCase()], 12, 3.5)] },
  })
  assert.equal(wrong.selected.status, 'failed')
})

test('missing, capped, thresholded, sampled and grouped evidence never passes as a reconciled total', async () => {
  for (const options of [
    { preview: { rows: preview.rows.slice(0, 1), rowCount: 2 } },
    { preview: { ...preview, rowCount: undefined } },
    { exact: { ...exact, rowCount: undefined } },
    { discovery: { ...discovery, rowCount: undefined } },
    { discovery: { ...discovery, metadata: { subjectToThresholding: true } } },
    { preview: { ...preview, metadata: { samplingMetadatas: [{}] } } },
    { exact: { ...exact, metadata: { dataLossFromOtherRow: true } } },
    { exact: { rows: [] } },
    { discovery: { rows: [row(['page_view'], 100, 0)] } },
    { preview: { rows: [] } },
    { rejectKeys: true },
  ]) {
    const r = await fixture(options)
    assert.equal(r.exitCode, 2)
    assert.equal(r.selected.status, 'incomplete')
    assert.equal(r.selected.positiveKeyEvents, undefined)
  }
})

test('observed zero key events stay distinct from a zero-occurrence selection', async () => {
  for (const count of [12, 0]) {
    const data = { rows: [row([params.eventName], count, 0)] }
    const r = await fixture({
      discovery: data,
      exact: data,
      preview: {
        rows: [row(['/secret', 'google', 'Organic Search'], count, 0)],
      },
    })
    assert.equal(r.selected.status, count ? 'ok' : 'incomplete')
    assert.equal(r.selected.positiveKeyEvents, count ? false : undefined)
  }
})

test('independent checks survive provider failures and partial Search Console dates without leaking identifiers', async () => {
  const failed = await fixture({ searchFailure: true })
  assert.equal(failed.exitCode, 1)
  assert.equal(failed.check('google.search').status, 'failed')
  assert.equal(failed.selected.status, 'ok')
  const partial = await fixture({
    sparse: true,
    analytics: { rows: [row(['/private'], 10, 7, 2)], rowCount: 200 },
  })
  assert.equal(partial.exitCode, 2)
  assert.equal(partial.check('search.overview').status, 'incomplete')
  assert.equal(partial.check('google.analytics').status, 'incomplete')
  assert.equal(partial.selected.status, 'ok')
  const denied = await fixture({ fail: 'exact' })
  assert.equal(denied.exitCode, 1)
  assert.equal(denied.selected.reason, 'api')
  assert.equal(denied.check('google.search').status, 'ok')
})
