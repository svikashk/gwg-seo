import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { LocalStore, runReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const id = 'site.cwv-history'
const url = 'https://shop.example.com/'
const crawlId = 'large-abc123def456-1796212800000-shop'
const env = { GOOGLE_API_KEY: 'fake-key-never-echo-in-export' }

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-cwv-sample-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  const dir = await store.crawlDir(crawlId)
  const paths = [
    'boots/blue',
    'boots/red',
    'boots/black',
    'boots/brown',
    'guides/size',
    'guides/care',
    'about',
    'boots/red?ref=private-value',
  ]
  const records = paths.map((path, i) => ({
    i,
    url: url + path,
    status: 200,
    ix: 'indexable',
    title: 'Queue',
    error: '',
  }))
  const writeRows = () =>
    writeFile(
      join(dir, 'records.jsonl'),
      `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
    )
  await writeRows()
  await writeFile(
    join(dir, 'meta.json'),
    JSON.stringify({
      kind: 'gwg-large-crawl',
      version: 1,
      id: crawlId,
      start: url,
      origin: new URL(url).origin,
    }),
  )
  await writeFile(
    join(dir, 'state.json'),
    JSON.stringify({
      status: 'complete',
      records: records.length,
      frontierRemaining: false,
      updatedAt: '2026-12-02T12:00:00Z',
    }),
  )
  const calls = []
  const input = {
    url,
    crawlId,
    maxPages: 7,
    formFactor: 'PHONE',
    collectionPeriodCount: 5,
  }
  const context = (respond, credentials = {}) => ({
    store,
    env: credentials,
    fetch: async (endpoint, init) => {
      const body = JSON.parse(init.body)
      calls.push({
        endpoint: String(endpoint),
        method: init.method,
        redirect: init.redirect,
        body,
      })
      if (!respond) throw Error('Unexpected request during preview')
      const response = respond(body, calls.length)
      if (typeof response === 'number')
        return Response.json(
          { error: { message: String(endpoint) } },
          { status: response },
        )
      return Response.json({ record: response })
    },
  })
  const run = (overrides = {}, ctx = context()) =>
    runReport(id, { ...input, ...overrides }, ctx)
  const confirm = async (respond, overrides = {}) => {
    const { sample } = (await run(overrides)).data
    assert.equal(calls.length, 0)
    const result = await run(
      { ...overrides, confirmSample: sample.digest },
      context(respond, env),
    )
    assert.equal(result.data.sample.mode, 'measure')
    assert.ok(!JSON.stringify(result).includes(env.GOOGLE_API_KEY))
    return result
  }
  return { run, context, calls, confirm, records, writeRows, root, input }
}

function date(days) {
  const d = new Date(Date.UTC(2026, 10, 28 + days))
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  }
}

function observations(
  body,
  { lcp = 2500, inp = 200, cls = 0.1, shift = 0 } = {},
) {
  // Five weekly windows. Exactly 28 days separate the first and final ends.
  const metric = (initial, last) => ({
    percentilesTimeseries: { p75s: [initial, initial, initial, initial, last] },
  })
  return {
    key: { url: body.url, formFactor: body.formFactor },
    collectionPeriods: [-28, -21, -14, -7, 0].map((day) => ({
      firstDate: date(day + shift - 27),
      lastDate: date(day + shift),
    })),
    metrics: {
      largest_contentful_paint: metric(2500, lcp),
      interaction_to_next_paint: metric(200, inp),
      cumulative_layout_shift: metric(0.1, cls),
      first_contentful_paint: metric(1200, 1200),
      experimental_time_to_first_byte: metric(600, 600),
    },
  }
}

test('CrUX previews select a bounded cross-template batch without keys, requests or query values', async (t) => {
  const { run, calls, context } = await fixture(t)
  const first = await run({ maxPages: 2 })
  const { sample } = first.data
  assert.equal(sample.mode, 'preview')
  assert.match(sample.digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(
    sample.selected.map((s) => s.template),
    ['/boots/*', '/guides/*'],
  )
  assert.equal(sample.nextTemplateOffset, 2)
  const next = (
    await run({ maxPages: 2, templateOffset: sample.nextTemplateOffset })
  ).data.sample
  assert.deepEqual(
    next.selected.map((s) => s.url),
    [`${url}about`],
  )
  assert.equal(next.nextTemplateOffset, null)
  const all = await run({}, context(undefined, env))
  assert.equal(all.data.sample.selected.length, 7)
  assert.ok(!JSON.stringify(all).includes('private-value'))
  assert.deepEqual(first.findings, [])
  assert.deepEqual(calls, [])
})

test('CrUX confirmation covers device, period, batch, crawl contents and provider identity', async (t) => {
  const { run, context, records, writeRows, calls } = await fixture(t)
  const { digest } = (await run()).data.sample
  const authorize = (overrides) =>
    run({ confirmSample: digest, ...overrides }, context(undefined, env))
  for (const delta of [
    { formFactor: 'DESKTOP' },
    { collectionPeriodCount: 4 },
    { maxPages: 6 },
    { templateOffset: 1 },
  ]) {
    await assert.rejects(authorize(delta), { code: 'SAMPLE_CHANGED' })
  }
  await assert.rejects(authorize({ crawlId: undefined }), {
    code: 'INVALID_INPUT',
  })
  await assert.rejects(
    authorize({ url: undefined, origin: new URL(url).origin }),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(authorize({ url: `${url}other` }), {
    code: 'SCOPE_MISMATCH',
  })
  const render = await runReport(
    'site.render-compare',
    { url, crawlId, maxPages: 7 },
    context(),
  )
  await assert.rejects(
    authorize({ confirmSample: render.data.sample.digest }),
    { code: 'SAMPLE_CHANGED' },
  )
  records[0].title = 'A revised crawl'
  await writeRows()
  await assert.rejects(authorize({}), { code: 'SAMPLE_CHANGED' })
  assert.deepEqual(calls, [])
})

test('CrUX measures each approved URL once and counts regressions per page', async (t) => {
  const { confirm, calls } = await fixture(t)
  const result = await confirm((body) => {
    if (body.url.endsWith('/red'))
      return observations(body, { lcp: 4001, inp: 501 })
    if (body.url.endsWith('/blue'))
      return observations(body, { cls: '0.10001' })
    if (body.url.endsWith('/black')) return observations(body, { inp: 'NaN' })
    if (body.url.endsWith('/size')) return observations(body, { shift: -7 })
    return observations(body, { cls: 0 })
  })
  const { sample, pages, analysis } = result.data
  assert.equal(result.coverage.status, 'partial')
  assert.equal(analysis.formFactor, 'PHONE')
  assert.equal(analysis.end, '2026-11-28')
  assert.equal(pages.length, 7)
  assert.deepEqual(
    calls.map((c) => c.body.url).sort(),
    sample.selected.map((s) => s.url).sort(),
  )
  for (const { endpoint, method, redirect, body } of calls) {
    const target = new URL(endpoint)
    assert.equal(
      target.origin + target.pathname,
      'https://chromeuxreport.googleapis.com/v1/records:queryHistoryRecord',
    )
    assert.equal(target.searchParams.get('key'), env.GOOGLE_API_KEY)
    assert.equal(method, 'POST')
    assert.equal(redirect, 'error')
    assert.equal(body.formFactor, 'PHONE')
    assert.equal(body.collectionPeriodCount, 5)
    assert.equal(body.origin, undefined)
    assert.ok(!body.url.includes('?'))
  }
  const row = (path) => analysis.rows.find((r) => r.url === url + path)
  assert.equal(row('boots/red').status, 'poor')
  assert.deepEqual([...row('boots/red').regressed].sort(), ['INP', 'LCP'])
  assert.equal(row('boots/blue').status, 'needs-improvement')
  assert.equal(row('boots/blue').cls, 0.10001)
  assert.equal(row('boots/brown').status, 'good')
  assert.equal(row('boots/brown').cls, 0)
  assert.equal(row('boots/black').status, 'insufficient')
  assert.equal(row('boots/black').inp, null)
  const old = row('guides/size')
  assert.equal(old.status, 'insufficient')
  assert.deepEqual([old.lcp, old.inp, old.cls], [null, null, null])
  const group = analysis.groups.find((g) => g.template === '/boots/*')
  assert.equal(group.selected, 4)
  assert.equal(group.assessed, 3)
  assert.equal(group.good, 1)
  assert.equal(group.needsImprovement, 1)
  assert.equal(group.poor, 1)
  assert.equal(group.insufficient, 1)
  // Red regressed on two metrics and blue crossed the CLS boundary.
  assert.equal(group.regressed, 2)
})

test('CrUX URL evidence excludes origin fallback, different page, different device and missing field records', async (t) => {
  const { confirm, calls } = await fixture(t)
  const r = await confirm(
    (body, i) => {
      if (i === 4) return 404
      const record = observations(body, { lcp: 9000 })
      if (i === 1)
        record.key = {
          origin: new URL(body.url).origin,
          formFactor: body.formFactor,
        }
      if (i === 2) record.key.url = `${url}wrong`
      if (i === 3) record.key.formFactor = 'DESKTOP'
      return record
    },
    { maxPages: 4 },
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.equal(calls.length, 4)
  assert.deepEqual(
    r.data.pages.map((p) => p.state),
    Array(4).fill('unavailable'),
  )
  assert.equal(r.data.analysis.rows.length, 4)
  assert.ok(
    r.data.analysis.rows.every(
      (row) => row.status === 'unavailable' && row.lcp === null,
    ),
  )
  assert.deepEqual(r.findings, [])
})

test('CrUX retains independent page results across a transient provider failure', async (t) => {
  const { confirm, calls } = await fixture(t)
  const result = await confirm(
    (body, i) => (i === 2 ? 500 : observations(body)),
    { maxPages: 3 },
  )
  assert.equal(calls.length, 3)
  assert.equal(result.coverage.status, 'partial')
  assert.deepEqual(
    result.data.pages.map((p) => p.state),
    ['observed', 'failed', 'observed'],
  )
  assert.deepEqual(
    result.data.analysis.rows.map((r) => r.status),
    ['good', 'failed', 'good'],
  )
})

for (const status of [403, 429])
  test(`CrUX stops on HTTP ${status} and preserves successful, failed and unattempted counts`, async (t) => {
    const { confirm, calls } = await fixture(t)
    const r = await confirm(
      (body, i) => (i === 2 ? status : observations(body)),
      { maxPages: 4 },
    )
    assert.equal(calls.length, 2)
    assert.equal(r.coverage.status, 'partial')
    assert.deepEqual(
      r.data.pages.map((p) => p.state),
      ['observed', 'failed', 'unattempted', 'unattempted'],
    )
    const totals = (key) =>
      r.data.analysis.groups.reduce((sum, g) => sum + g[key], 0)
    assert.equal(totals('good'), 1)
    assert.equal(totals('failed'), 1)
    assert.equal(totals('unattempted'), 2)
    assert.equal(totals('assessed'), 1)
  })

test('local MCP and CLI return the same uncredentialed CrUX plan as the Node library', async (t) => {
  const { input, context, root, calls, run } = await fixture(t)
  const { sample } = (await run()).data
  const cli = spawnSync(
    process.execPath,
    [
      'dist/cli.js',
      'reports',
      'run',
      id,
      '--params',
      JSON.stringify(input),
      '--format',
      'json',
    ],
    { encoding: 'utf8', env: { GWG_SEO_HOME: root, GWG_SEO_TELEMETRY: '0' } },
  )
  assert.equal(cli.status, 0, cli.stderr)
  const server = createMcpServer(context())
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'offline-crux-plan', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const answer = await client.callTool({
      name: 'seo_run',
      arguments: { id, params: input, view: 'full' },
    })
    assert.ok(!answer.isError)
    for (const report of [
      JSON.parse(cli.stdout),
      JSON.parse(answer.content[0].text),
    ]) {
      assert.equal(report.data.sample.digest, sample.digest)
      assert.deepEqual(report.data.sample.selected, sample.selected)
      assert.equal(report.data.sample.mode, 'preview')
    }
  } finally {
    await client.close()
  }
  assert.deepEqual(calls, [])
})

test('CrUX excludes malformed collection windows while keeping a matched all-device page', async (t) => {
  const { confirm, calls } = await fixture(t)
  const result = await confirm(
    (body, i) => {
      const record = observations(body)
      if (i === 1) record.collectionPeriods.at(-1).firstDate = date(-26)
      return record
    },
    { maxPages: 2, formFactor: 'ALL_FORM_FACTORS' },
  )
  assert.equal(calls.length, 2)
  assert.ok(calls.every(({ body }) => !Object.hasOwn(body, 'formFactor')))
  assert.equal(result.coverage.status, 'partial')
  assert.equal(result.data.analysis.formFactor, 'ALL_FORM_FACTORS')
  assert.equal(result.data.analysis.rows[1].status, 'good')
  assert.equal(result.data.analysis.rows[0].lcp, null)
  assert.equal(
    result.data.analysis.groups.reduce((total, g) => total + g.assessed, 0),
    1,
  )
})
