import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'csv-parse/sync'
import { briefReport, renderReport } from '../dist/index.js'
import { describeReport, runReport } from '../dist/registry.js'
import { conversionEvents } from '../dist/reports/conversions.js'
import { LocalStore } from '../dist/store.js'

const id = 'analytics.conversions'
const property = '123456'
const eventName = 'demo_submit'
const project = 'demo'
const now = new Date('2026-12-13T01:30:00.000Z')
const expectedWindow = { startDate: '2026-11-13', endDate: '2026-12-10' }
function row(dims, ...values) {
  return {
    dimensionValues: dims.map((value) => ({ value })),
    metricValues: values.map((v) => ({ value: String(v) })),
  }
}
function fixture(...responses) {
  const calls = []
  const google = {
    accessToken: 'fixture-only',
    fetch: async (url, options) => {
      assert.match(
        url,
        /^https:\/\/analyticsdata\.googleapis\.com\/v1beta\/properties\/\d+:runReport$/,
      )
      assert.equal(options.method, 'POST')
      assert.equal(options.redirect, 'error')
      calls.push({ url, body: JSON.parse(options.body) })
      const reply = responses.shift()
      assert.ok(reply, 'Unexpected GA4 call')
      return reply instanceof Response ? reply : Response.json(reply)
    },
  }
  return { calls, google, now }
}
async function local(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-conversions-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new LocalStore(dir)
  await store.putProject({
    name: project,
    url: 'https://example.com/',
    analyticsProperty: property,
    conversionEvent: eventName,
    conversionLabel: 'Booked demo',
  })
  return store
}
const discover = {
  rowCount: 3,
  rows: [
    row(['demo_submit'], 12, 10),
    row(['page_view'], 845, 0),
    row(['sign_up'], 19, 0),
  ],
}
const events = [
  { name: 'page_view', count: 845, keyEvents: 0 },
  { name: 'sign_up', count: 19, keyEvents: 0 },
  { name: 'demo_submit', count: 12, keyEvents: 10 },
]
const preview = {
  rowCount: 4,
  rows: [
    row(['/pricing', 'google', 'Organic Search'], 6, 5),
    row(['/demo', 'chatgpt.com', 'Referral'], 3, 3),
    row(['/pricing', 'newsletter', 'Email'], 2, 1),
    row(['/article', '(not set)', 'AI Assistant'], 1, 1),
  ],
}

test('conversion discovery lists choices for a stable 28-day window and never selects the most frequent or key event', async () => {
  const ctx = fixture(discover, discover)
  const result = await runReport(id, { property }, ctx)
  assert.deepEqual(describeReport(id).requires, ['google-analytics'])
  assert.equal(result.coverage.status, 'complete')
  assert.equal(result.data.mode, 'discovery')
  assert.equal(result.data.selectionSource, null)
  assert.equal(result.data.eventName, null)
  assert.equal(result.data.label, null)
  assert.equal(result.data.observed, true)
  assert.deepEqual(result.data.events, events)
  assert.deepEqual(result.data.totals, { count: null, keyEvents: null })
  assert.deepEqual(await conversionEvents(property, ctx), events)
  assert.equal(ctx.calls.length, 2)
  for (const { body } of ctx.calls) {
    assert.deepEqual(body.dateRanges, [expectedWindow])
    assert.deepEqual(body.dimensions, [{ name: 'eventName' }])
    assert.deepEqual(body.metrics, [
      { name: 'eventCount' },
      { name: 'keyEvents' },
    ])
    assert.deepEqual(body.orderBys[0], {
      metric: { metricName: 'eventCount' },
      desc: true,
    })
    assert.equal(body.dimensionFilter, undefined)
    assert.equal(body.limit, 500)
  }
})

test('event preview uses a case-sensitive exact filter and returns mutually exclusive channel counts', async () => {
  const ctx = fixture(preview)
  const { data } = await runReport(
    id,
    {
      property,
      eventName: 'Demo_Submit',
      startDate: '2026-10-01',
      endDate: '2026-10-31',
    },
    ctx,
  )
  const { body } = ctx.calls[0]
  assert.deepEqual(
    body.dimensions.map((d) => d.name),
    ['landingPage', 'sessionSource', 'sessionDefaultChannelGroup'],
  )
  assert.deepEqual(body.dimensionFilter.filter, {
    fieldName: 'eventName',
    stringFilter: {
      matchType: 'EXACT',
      caseSensitive: true,
      value: 'Demo_Submit',
    },
  })
  assert.deepEqual(body.dateRanges, [
    { startDate: '2026-10-01', endDate: '2026-10-31' },
  ])
  assert.equal(data.eventName, 'Demo_Submit')
  assert.equal(data.mode, 'performance')
  assert.equal(data.selectionSource, 'input')
  assert.equal(data.observed, true)
  assert.deepEqual(data.totals, { count: 12, keyEvents: 10 })
  assert.equal(data.rows[1].assistant, 'ChatGPT')
  assert.equal(data.rows[3].assistant, null)
  assert.deepEqual(data.byChannel, [
    { channel: 'organic', count: 6, keyEvents: 5 },
    { channel: 'assistant', count: 4, keyEvents: 4 },
    { channel: 'other', count: 2, keyEvents: 1 },
  ])
  assert.doesNotMatch(
    JSON.stringify(data),
    /"(?:revenue|leads|sessions|users|conversionRate)":/,
  )
})

test('project event and label are scoped to the saved property and exact event, explicit discovery is read-only', async (t) => {
  const store = await local(t)
  const ctx = {
    ...fixture(preview, discover, discover, preview, preview),
    store,
  }
  const before = await store.project(project)
  const selected = await runReport(id, { project }, ctx)
  assert.equal(selected.data.selectionSource, 'project')
  assert.equal(selected.data.label, 'Booked demo')
  assert.equal(selected.data.property, property)
  assert.equal(selected.data.eventName, eventName)
  assert.equal(
    (await runReport(id, { project, discovery: true }, ctx)).data.mode,
    'discovery',
  )
  const changed = await runReport(id, { project, property: '999' }, ctx)
  assert.equal(changed.data.eventName, null)
  assert.equal(changed.data.label, null)
  assert.deepEqual(changed.data.events, events)
  assert.match(changed.coverage.reasons.join(' '), /different GA4 property/)
  assert.match(ctx.calls[2].url, /999:runReport$/)
  assert.equal(ctx.calls[2].body.dimensionFilter, undefined)
  assert.equal(
    (await runReport(id, { project, eventName: 'purchase' }, ctx)).data.label,
    null,
  )
  assert.equal(
    (await runReport(id, { project, property: '999', eventName }, ctx)).data
      .label,
    null,
  )
  assert.deepEqual(await store.project(project), before)
})

test('discovery filters aggregate buckets and malformed names, accepts international event names without changing case', async () => {
  const ctx = fixture(
    {
      rows: [
        row(['(other)'], 55, 0),
        row(['(not set)'], 21, 0),
        row(['john@example.test'], 5, 0),
        row(['予約_登録'], 6, 3),
      ],
    },
    preview,
  )
  const result = await runReport(id, { property }, ctx)
  assert.equal(result.coverage.status, 'partial')
  assert.equal(result.data.groupedOther, true)
  assert.deepEqual(result.data.events, [
    { name: '予約_登録', count: 6, keyEvents: 3 },
  ])
  assert.doesNotMatch(JSON.stringify(result), /john/)
  await runReport(id, { property, eventName: '予約_登録' }, ctx)
  assert.equal(
    ctx.calls[1].body.dimensionFilter.filter.stringFilter.value,
    '予約_登録',
  )
})

test('no rows preserve unknown counts, while a returned zero stays zero', async () => {
  const ctx = fixture(
    { metadata: { subjectToThresholding: true } },
    { rows: [row(['/pricing', 'google', 'Organic Search'], 0, 0)] },
    { rows: [] },
  )
  const missing = await runReport(id, { property, eventName }, ctx)
  assert.equal(missing.coverage.status, 'unavailable')
  assert.equal(missing.data.observed, false)
  assert.deepEqual(missing.data.totals, { count: null, keyEvents: null })
  assert.equal(missing.data.thresholded, true)
  const zero = await runReport(id, { property, eventName }, ctx)
  assert.equal(zero.data.observed, true)
  assert.deepEqual(zero.data.totals, { count: 0, keyEvents: 0 })
  assert.deepEqual(await conversionEvents(property, ctx), [])
})

test('partial GA4 data flags sampling, truncation, cardinality and thresholds without claiming property totals', async () => {
  const ctx = fixture({
    rowCount: 9,
    metadata: {
      subjectToThresholding: true,
      samplingMetadatas: [{ samplesReadCount: '12', samplingSpaceSize: '24' }],
      dataLossFromOtherRow: true,
    },
    rows: [row(['/guides', 'claude.ai', 'AI Assistant'], 3, 2.5)],
  })
  const r = await runReport(id, { property, eventName, limit: 1 }, ctx)
  assert.equal(r.coverage.status, 'partial')
  assert.equal(r.data.totalRows, 9)
  assert.equal(r.data.sampled, true)
  assert.equal(r.data.thresholded, true)
  assert.equal(r.data.groupedOther, true)
  assert.equal(r.data.truncated, true)
  assert.deepEqual(r.data.totals, { count: 3, keyEvents: 2.5 })
  assert.equal(ctx.calls[0].body.limit, 1)
  assert.match(r.coverage.reasons.join(' '), /1 of 9/)
})

test('assistant host hints never override paid or organic channels, and identifiers stay out of reports', async () => {
  const ctx = fixture({
    rows: [
      row(
        [
          '/pricing?token=secret',
          'https://chatgpt.com/a?key=secret',
          'Organic Search',
        ],
        8,
        7,
      ),
      row(['/user/secret', 'copilot.microsoft.com', 'Paid Search'], 7, 0),
      row(['/alice%40example.com', 'person@example.com', 'Referral'], 6, 0),
      row(['/profile/secret', 'chatgpt.com.evil.example', 'Referral'], 5, 0),
      row(['/orders/1234567', '(not set)', 'Unassigned'], 4, 0),
      row(['/contact-us', 'google', 'Organic Search'], 3, 0),
    ],
  })
  const r = await runReport(id, { property, eventName }, ctx)
  assert.doesNotMatch(
    JSON.stringify(r),
    /alice|person@|secret|1234567|fixture-only/,
  )
  assert.equal(r.data.rows[0].landingPage, '/pricing')
  assert.equal(r.data.rows[0].channel, 'organic')
  assert.equal(r.data.rows[1].channel, 'other')
  assert.equal(r.data.rows[1].assistant, 'Microsoft Copilot')
  assert.equal(r.data.rows[3].assistant, null)
  assert.equal(r.data.rows[4].channel, 'unknown')
  assert.equal(r.data.rows[5].landingPage, '/contact-us')
  assert.equal(r.coverage.status, 'partial')
})

test('retry an invalid metric combination once with eventCount, keep key events unknown, propagate auth and quota failures', async () => {
  const bad = () => new Response('secret diagnostic', { status: 400 })
  const ctx = fixture(
    bad(),
    { rows: [row(['/demo', 'google', 'Organic Search'], 9)] },
    bad(),
    { rows: [row(['purchase'], 6)] },
  )
  const r = await runReport(id, { property, eventName }, ctx)
  assert.equal(r.coverage.status, 'partial')
  assert.equal(r.data.totals.keyEvents, null)
  assert.equal(r.data.totals.count, 9)
  assert.deepEqual(ctx.calls[1].body.metrics, [{ name: 'eventCount' }])
  assert.deepEqual(
    ctx.calls[1].body.dimensionFilter,
    ctx.calls[0].body.dimensionFilter,
  )
  assert.deepEqual(await conversionEvents(property, ctx), [
    { name: 'purchase', count: 6, keyEvents: null },
  ])
  for (const status of [401, 403, 429, 503]) {
    const failed = fixture(new Response('secret diagnostic', { status }))
    await assert.rejects(
      runReport(id, { property }, failed),
      (error) =>
        error.code === 'GOOGLE_API' && !error.message.includes('secret'),
    )
    assert.equal(failed.calls.length, 1)
  }
})

test('bad setup, invalid dates, malformed event names and invalid rows fail closed', async () => {
  const ctx = fixture()
  for (const params of [
    {},
    { property: 'G-1234' },
    { property, eventName, discovery: true },
    { property, limit: 501 },
    { property, endDate: '2026-02-30' },
    { property, startDate: '2026-11-01', endDate: '2026-10-01' },
    ...['', 'x'.repeat(41), 'foo.bar', '1event', 'a b', '_reserved'].map(
      (eventName) => ({ property, eventName }),
    ),
  ]) {
    await assert.rejects(runReport(id, params, ctx), (error) =>
      error.code.startsWith('INVALID'),
    )
  }
  assert.equal(ctx.calls.length, 0)
  for (const bad of [
    row(['x'], -1, 0),
    row(['x'], 1.5, 0),
    row(['x'], 1, -1),
    row(['x'], 1),
    row(['x'], 'NaN', 0),
  ]) {
    await assert.rejects(
      runReport(id, { property }, fixture({ rows: [bad] })),
      { code: 'GOOGLE_RESPONSE' },
    )
  }
})

test('remember requires a project, an explicit event, a matching property and a positive occurrence', async (t) => {
  const store = await local(t)
  const next = {
    project,
    eventName: 'sign_up',
    remember: true,
    conversionLabel: 'Created a workspace',
  }
  const ctx = {
    ...fixture(
      { rows: [] },
      { rows: [row(['/pricing', 'google', 'Organic Search'], 0, 0)] },
      preview,
    ),
    store,
  }
  const before = await store.project(project)
  for (const input of [
    { property, eventName, remember: true },
    { ...next, property: '999' },
    { project, remember: true },
    { ...next, remember: false },
  ]) {
    await assert.rejects(runReport(id, input, ctx), { code: 'INVALID_INPUT' })
  }
  assert.equal(ctx.calls.length, 0)
  for (let i = 0; i < 2; i++) {
    const result = await runReport(id, next, ctx)
    assert.equal(result.data.remembered, false)
    assert.deepEqual(await store.project(project), before)
  }
  const result = await runReport(id, next, ctx)
  assert.equal(result.data.remembered, true)
  assert.equal(result.data.label, next.conversionLabel)
  assert.deepEqual(await store.project(project), {
    ...before,
    conversionEvent: 'sign_up',
    conversionLabel: next.conversionLabel,
  })
})

test('remember never overwrites a selection changed while reading the preview', async (t) => {
  const store = await local(t)
  const changed = {
    ...(await store.project(project)),
    conversionEvent: 'contact_sent',
  }
  const ctx = fixture(preview)
  const original = ctx.google.fetch
  ctx.google.fetch = async (...args) => {
    await store.putProject(changed)
    return original(...args)
  }
  await assert.rejects(
    runReport(
      id,
      { project, eventName: 'purchase', remember: true },
      { ...ctx, store },
    ),
    { code: 'PROJECT_CHANGED' },
  )
  assert.deepEqual(await store.project(project), changed)
})

test('weekly progress uses the saved goal, reports all returned channels, and preserves it on a GA4 failure', async (t) => {
  const store = await local(t)
  const ctx = {
    ...fixture(preview, new Response('offline', { status: 503 })),
    store,
  }
  const run = () => runReport('reporting.progress', { project }, ctx)
  const good = await run()
  assert.deepEqual(ctx.calls[0].body.dateRanges, [
    { startDate: '2026-12-04', endDate: '2026-12-10' },
  ])
  assert.equal(
    ctx.calls[0].body.dimensionFilter.filter.stringFilter.value,
    eventName,
  )
  assert.equal(good.data.conversionGoal.label, 'Booked demo')
  assert.equal(good.data.conversionGoal.count, 12)
  assert.equal(good.data.conversionGoal.keyEvents, 10)
  const missing = await run()
  assert.equal(missing.data.conversionGoal.observed, false)
  assert.equal(missing.data.conversionGoal.count, null)
  assert.equal((await store.project(project)).conversionEvent, eventName)
})

test('a missing provider total preserves observed counts but marks weekly summaries and saved evidence limited', async (t) => {
  const store = await local(t)
  const reply = { rows: preview.rows }
  const ctx = { ...fixture(reply, reply), store }
  const r = await runReport(id, { project }, ctx)
  assert.equal(r.data.countScope, 'returned-rows')
  assert.equal(r.data.rowCountKnown, false)
  assert.equal(r.data.returnedRows, 4)
  assert.equal(r.coverage.status, 'partial')
  assert.match(r.coverage.reasons.join(' '), /omitted its row count/)
  assert.equal(r.data.totals.count, 12)
  const weekly = await runReport('reporting.progress', { project }, ctx)
  assert.equal(weekly.data.conversionGoal.limited, true)
  assert.equal(weekly.data.conversionGoal.rowCountKnown, false)
})
test('mismatched headers, contradictory totals, repeated cells and malformed coverage fail before saving', async (t) => {
  const store = await local(t)
  for (const extra of [
    {
      dimensionHeaders: [
        { name: 'landingPage' },
        { name: 'sessionDefaultChannelGroup' },
        { name: 'sessionSource' },
      ],
    },
    { metricHeaders: [{ name: 'keyEvents' }, { name: 'eventCount' }] },
    { rowCount: 1 },
    { rowCount: 4.5 },
    { rowCount: '4' },
    { rows: [preview.rows[0], preview.rows[0]] },
    { metadata: { samplingMetadatas: 'unknown' } },
    { metadata: { subjectToThresholding: 'false' } },
  ]) {
    await assert.rejects(
      runReport(
        id,
        { project, eventName: 'purchase', remember: true },
        { ...fixture({ ...preview, ...extra }), store },
      ),
      { code: 'GOOGLE_RESPONSE' },
    )
  }
  assert.equal((await store.project(project)).conversionEvent, eventName)
})

test('compact event preview in local MCP agrees with the library without sharing landing pages or sources', async (t) => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import(
    '@modelcontextprotocol/sdk/inMemory.js'
  )
  const { createMcpServer } = await import('../dist/mcp.js')
  const store = await local(t)
  const ctx = { store, ...fixture(discover, preview, preview, preview) }
  const client = new Client({ name: 'fixture', version: '1' })
  const server = createMcpServer(ctx)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  t.after(() => client.close())
  const ask = async (name, args) => {
    const res = await client.callTool({ name, arguments: args })
    assert.ok(!res.isError)
    return JSON.parse(res.content[0].text)
  }
  const schema = await ask('seo_describe', { id })
  assert.match(JSON.stringify(schema), /summaryOnly/)
  const prompt = await ask('seo_run', {
    id,
    params: { project, discovery: true, summaryOnly: true },
  })
  assert.equal(prompt.data.eventName, null)
  assert.deepEqual(prompt.data.events, events)
  const initial = await store.project(project)
  const short = await ask('seo_run', {
    id,
    params: { project, eventName: 'sign_up', summaryOnly: true },
  })
  const full = await runReport(id, { project, eventName: 'sign_up' }, ctx)
  assert.equal(short.data.returnedRows, 4)
  assert.equal(short.data.summaryOnly, true)
  assert.equal(short.coverage.status, 'complete')
  assert.deepEqual(short.data.rows, [])
  assert.deepEqual(short.data.totals, full.data.totals)
  assert.deepEqual(short.data.byChannel, full.data.byChannel)
  assert.doesNotMatch(
    JSON.stringify(short),
    /\/pricing|chatgpt\.com|newsletter|\/article/,
  )
  assert.deepEqual(await store.project(project), initial)
  const approve = async (name) =>
    ask('seo_run', {
      id: 'project.profile',
      params: {
        project,
        action: 'set',
        outcomeGoal: {
          property,
          eventName: name,
          singleOrigin: 'https://example.com',
        },
      },
    })
  assert.equal((await approve(eventName)).data.checkpointStatus.state, 'active')
  const saved = await ask('seo_run', {
    id,
    params: {
      project,
      eventName: 'sign_up',
      remember: true,
      summaryOnly: true,
    },
  })
  assert.equal(saved.data.checkpointStatus.state, 'paused')
  assert.doesNotMatch(JSON.stringify(saved), /demo_submit|pricing|newsletter/)
  const status = await ask('seo_run', {
    id: 'issues.outcomes',
    params: { project, record: false },
  })
  assert.equal(status.data.checkpointStatus.state, 'paused')
  assert.equal(status.data.checkpointMode, 'none')
  assert.equal((await approve('sign_up')).data.checkpointStatus.state, 'active')
  assert.equal(ctx.calls.length, 4)
  assert.deepEqual(await store.ids('snapshot-'), [])
})

test('conversion CSV and brief preserve exact event identity, thresholding and periods across all output modes', async (t) => {
  const store = await local(t)
  for (const params of [
    { discovery: true },
    { eventName },
    { summaryOnly: true },
  ]) {
    const ctx = fixture({
      rows: params.discovery ? [discover.rows[0]] : [preview.rows[0]],
      rowCount: 21,
      metadata: { subjectToThresholding: true },
    })
    const r = await runReport(
      id,
      { project, limit: 1, ...params },
      { store, ...ctx },
    )
    const csv = renderReport(r, 'csv')
    const [one] = parse(csv, { columns: true })
    assert.deepEqual(
      [one.property, one.startDate, one.endDate],
      [property, expectedWindow.startDate, expectedWindow.endDate],
    )
    assert.deepEqual(
      [
        one.thresholded,
        one.truncated,
        one.returnedRows,
        one.totalRows,
        one.countScope,
        one.coverage,
      ],
      ['true', 'true', '1', '21', 'returned-rows', 'partial'],
    )
    const source = params.discovery
      ? ''
      : params.eventName
        ? 'input'
        : 'project'
    assert.equal(one.eventName, params.discovery ? '' : eventName)
    assert.equal(one.selectionSource, source)
    if (params.discovery) assert.equal(one.name, eventName)
    if (params.summaryOnly) {
      assert.doesNotMatch(csv, /pricing|google|landingPage|sessionSource/)
      assert.equal(one.count, '6')
    }
    const refs = briefReport(r).evidence
    for (const key of [
      'property',
      'eventName',
      'startDate',
      'endDate',
      'selectionSource',
      'thresholded',
      'returnedRows',
      'countScope',
    ])
      assert.equal(
        refs.find((x) => x.ref === '/data/' + key)?.value,
        r.data[key],
        key,
      )
    for (const format of ['markdown', 'html'])
      assert.match(renderReport(r, format), /GA4 property 123456/)
  }
})
test('empty conversion CSV preserves unknown counts and never exposes suppressed landing pages', async () => {
  const r = await runReport(
    id,
    { property, eventName, summaryOnly: true },
    fixture({ rows: [], rowCount: 0 }),
  )
  const [one] = parse(renderReport(r, 'csv'), { columns: true })
  assert.deepEqual(
    [one.coverage, one.shown, one.count, one.keyEvents, one.eventName],
    ['unavailable', '0', '', '', eventName],
  )
  const unknown = await runReport(
    id,
    { property, eventName },
    fixture({ rows: [preview.rows[0]] }),
  )
  const [partial] = parse(renderReport(unknown, 'csv'), { columns: true })
  assert.deepEqual(
    [partial.rowCountKnown, partial.totalRows, partial.returnedRows],
    ['false', '', '1'],
  )
})
