import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parse } from 'csv-parse/sync'
import {
  briefReport,
  describeReport,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const id = 'search.agent-queries'
const operator = 'site:kiln.example glazes'
const sourceCsv = `Query,Clicks,Impressions
${operator},10,100
kiln,5,100`
const privateText = /kiln|glazes|secret-shop|private-page|customer-secret/i
const duplicate = `${sourceCsv}\n${operator},0,100`

function offline(t) {
  const fetch = t.mock.fn(async () => {
    throw Error('Unexpected provider request')
  })
  t.after(() => assert.equal(fetch.mock.callCount(), 0))
  return { env: {}, fetch, google: { accessToken: 'fixture', fetch } }
}
const csv = (result) => parse(renderReport(result, 'csv'), { columns: true })

test('query file Node and CSV separate wording from click signals across display pages', async (t) => {
  const context = offline(t)
  const schema = describeReport(id).inputSchema.properties
  for (const key of ['sourceCsv', 'offset', 'includeQueries'])
    assert.ok(schema[key], key)
  const first = await runReport(id, { sourceCsv, limit: 1 }, context)
  const second = await runReport(
    id,
    { sourceCsv, limit: 1, offset: first.data.nextOffset },
    context,
  )
  assert.equal(first.data.mode, 'file')
  assert.deepEqual([first.data.nextOffset, second.data.nextOffset], [1, null])
  assert.deepEqual(first.data.summary, second.data.summary)
  const records = new Map()
  for (const report of [first, second]) {
    assert.equal(report.coverage.status, 'complete')
    assert.equal(report.data.wordingOnly.agentImpressionShare, 0.5)
    assert.equal(report.data.agentImpressionShare, 0)
    assert.equal(report.data.rows.length, 1)
    const row = report.data.rows[0]
    assert.equal(row.basis, 'wording-and-clicks')
    assert.ok(!Object.hasOwn(row, 'query'))
    records.set(row.record, row)
    const exported = csv(report)
    assert.equal(exported.length, 1)
    assert.deepEqual(
      ['record', 'pattern', 'basis', 'observedRows', 'coverage'].map(
        (k) => exported[0][k],
      ),
      [String(row.record), row.pattern, row.basis, '2', 'complete'],
    )
  }
  assert.deepEqual([...records.keys()].sort(), [1, 2])
  const op = records.get(1)
  assert.deepEqual(
    [op.score, op.pattern, op.wordingOnly, op.clicks, op.impressions],
    [1, 'uncertain', 'agent-like', 10, 100],
  )
  assert.equal(records.get(2).pattern, 'human-like')
  const custom = await runReport(
    id,
    { sourceCsv, agentThreshold: 1, humanThreshold: 0 },
    context,
  )
  assert.equal(custom.data.agentImpressionShare, 0.5)
  // The click sensitivity belongs to the default thresholds in either run.
  assert.equal(first.data.wordingOnly.changedByClickSignals, 1)
  assert.deepEqual(custom.data.wordingOnly, first.data.wordingOnly)
})

test('one missing click prevents metric-based labels for the whole file, including other display pages', async (t) => {
  const context = offline(t)
  const blank = sourceCsv.replace('kiln,5,', 'kiln,,')
  const partial = await runReport(id, { sourceCsv: blank }, context)
  assert.equal(partial.coverage.status, 'partial')
  assert.equal(partial.data.summary.totalClicks, null)
  assert.equal(partial.data.summary.totalImpressions, 200)
  assert.equal(partial.data.wordingOnly.changedByClickSignals, null)
  assert.ok(
    partial.data.rows.every(
      (row) => row.basis === 'wording-only' && row.pattern === row.wordingOnly,
    ),
  )
  const op = partial.data.rows.find((row) => row.record === 1)
  assert.deepEqual([op.clicks, op.score, op.pattern], [10, 3, 'agent-like'])
  assert.equal(partial.data.rows.find((r) => r.record === 2).clicks, null)
  assert.equal(csv(partial).find((r) => r.record === '2').clicks, '')
  const limited = await runReport(id, { sourceCsv: blank, limit: 1 }, context)
  assert.equal(limited.coverage.status, 'partial')
  assert.equal(limited.data.rows[0].basis, 'wording-only')
  const zero = await runReport(
    id,
    { sourceCsv: blank.replace('kiln,,', 'kiln,0,') },
    context,
  )
  assert.equal(zero.coverage.status, 'complete')
  assert.equal(csv(zero).find((r) => r.record === '2').clicks, '0')
  assert.equal(zero.data.rows.find((r) => r.record === 1).pattern, 'uncertain')
})

test('query file retains exact-case operators and separates keyword volume from search measurements', async (t) => {
  const context = offline(t)
  const report = await runReport(
    id,
    {
      sourceCsv:
        '\uFEFFQuery\tVolume\r\nkiln OR glazes\t100\r\nkiln or glazes\t0',
      includeQueries: true,
    },
    context,
  )
  const rows = report.data.rows
  assert.equal(rows.length, 2)
  assert.deepEqual(
    rows.map((r) => r.volume).sort((a, b) => a - b),
    [0, 100],
  )
  assert.equal(
    rows.find((r) => r.query === 'kiln OR glazes').pattern,
    'agent-like',
  )
  assert.equal(
    rows.find((r) => r.query === 'kiln or glazes').pattern,
    'human-like',
  )
  assert.ok(
    rows.every(
      (r) =>
        r.basis === 'wording-only' &&
        r.clicks === null &&
        r.impressions === null,
    ),
  )
  assert.equal(report.data.agentImpressionShare, null)
  assert.equal(report.data.wordingOnly.agentImpressionShare, null)
  const formulas = await runReport(
    id,
    { sourceCsv: 'Query\n"=1+1"\n"+kiln"\n"@glazes"', includeQueries: true },
    context,
  )
  assert.deepEqual(
    csv(formulas)
      .map((r) => r.query)
      .sort(),
    ["'=1+1", "'+kiln", "'@glazes"].sort(),
  )
})

test('query and page rows preserve distinct paths, count exact repeats once and keep default exports private', async (t) => {
  const context = offline(t)
  const a = `${operator},https://secret-shop.example/private-page/A,3,30`
  const b = `${operator},https://secret-shop.example/private-page/a,7,70`
  const rows = [
    'Query,Page,Clicks,Impressions',
    a,
    b,
    a,
    'kiln,https://secret-shop.example/b,5,100',
  ]
  const report = await runReport(id, { sourceCsv: rows.join('\n') }, context)
  assert.equal(report.data.rows.length, 2)
  const op = report.data.rows.find((r) => r.record === 1)
  assert.deepEqual([op.impressions, op.clicks], [100, 10])
  assert.equal(report.data.wordingOnly.agentImpressionShare, 0.5)
  assert.deepEqual(report.data.rows.map((r) => r.record).sort(), [1, 4])
  for (const format of ['json', 'csv', 'markdown', 'html'])
    assert.doesNotMatch(renderReport(report, format), privateText)
  assert.doesNotMatch(JSON.stringify(briefReport(report)), privateText)
  await assert.rejects(
    runReport(
      id,
      { sourceCsv: [...rows, a.replace(',3,30', ',4,30')].join('\n') },
      context,
    ),
    invalid,
  )
})

test('query file never extrapolates from one measured page to missing pairs or later display windows', async (t) => {
  const context = offline(t)
  const text = [
    'Query,Page,Clicks,Impressions',
    `${operator},https://secret-shop.example/guide,0,50`,
    `${operator},https://secret-shop.example/store,3,`,
  ].join('\n')
  const partial = await runReport(id, { sourceCsv: text }, context)
  assert.equal(partial.coverage.status, 'partial')
  assert.equal(partial.data.rows.length, 1)
  const [query] = partial.data.rows
  assert.deepEqual(
    [query.pairs, query.clicks, query.impressions, query.basis],
    [2, 3, null, 'wording-only'],
  )
  assert.deepEqual(
    [
      partial.data.agentImpressionShare,
      partial.data.wordingOnly.agentImpressionShare,
    ],
    [null, null],
  )
  assert.equal(csv(partial)[0].impressions, '')
  assert.doesNotMatch(JSON.stringify(partial), privateText)

  const large = [
    'Top queries,Clicks,Impressions',
    ...Array.from({ length: 9999 }, (_, i) => `kiln ${i},0,10`),
    `${operator},10,100`,
  ].join('\n')
  const tail = await runReport(
    id,
    { sourceCsv: large, offset: 9999, limit: 1 },
    context,
  )
  assert.equal(tail.data.summary.uniqueQueries, 10000)
  assert.equal(tail.data.summary.totalImpressions, 100090)
  assert.equal(tail.data.nextOffset, null)
  assert.equal(tail.data.rows.length, 1)
  assert.equal(tail.data.rows[0].record, 10000)
  assert.equal(csv(tail)[0].observedRows, '10000')
  assert.doesNotMatch(JSON.stringify(tail), privateText)
})

function invalid(e) {
  assert.equal(e.code, 'INVALID_INPUT')
  assert.doesNotMatch(e.message, privateText)
  return true
}
test('query file rejects ambiguous exports, impossible counts and mixed acquisition modes before requesting data', async (t) => {
  const context = offline(t)
  for (const bad of [
    duplicate,
    'Query,Top queries,Clicks\nkiln,glazes,1',
    'Query,Clicks,Clicks,Impressions\nkiln,1,5,100',
    'Query,Search appearance,Clicks,Impressions\nkiln,video,1,100',
    'Query,Page breakdown,Clicks,Impressions\nkiln,pricing,1,100',
    'Query,Previous Clicks,Clicks,Impressions\nkiln,1,5,100',
    'Query,Clicks,Impressions\nkiln,-1,50',
    'Query,Clicks,Impressions\nkiln,0.5,40',
    'Query,Clicks,Impressions\nkiln,0,9007199254740992',
    'Query,Clicks,Impressions\n"kiln,0,40',
    'Query,Clicks,Impressions\nkiln,0,40,1',
    'Query,Page,Clicks,Impressions\nkiln,/private-page,1,5',
    'Query,Page\nkiln,https://customer-secret@secret-shop.example/private-page',
    'Query\nkiln\u0000glazes',
    'Query\nkiln…',
    'Query,Page,Volume\nkiln,https://secret-shop.example/,500',
    'Query,Clicks,Impressions\nkiln,1,0',
    'Query,Impressions\nkiln,9007199254740991\nglazes,1',
    `Query\n${'kiln\n'.repeat(10001)}`,
  ])
    await assert.rejects(runReport(id, { sourceCsv: bad }, context), invalid)
  for (const extra of [
    { site: 'sc-domain:secret-shop.example' },
    { maxRows: 3 },
    { humanThreshold: 3, agentThreshold: 3 },
    { humanThreshold: 4, agentThreshold: 2 },
    { searchType: 'image' },
    { startDate: '2026-11-01', endDate: '2026-11-28' },
    { review: { sourceCsv, prepare: true } },
  ])
    await assert.rejects(
      runReport(id, { sourceCsv, ...extra }, context),
      invalid,
    )
})

test('query file CLI stdin stays offline in a configured project and redacts invalid input', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'gwg-query-file-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await new LocalStore(home).putProject({
    name: 'fixture',
    url: 'https://secret-shop.example/',
    searchConsoleSite: 'sc-domain:secret-shop.example',
  })
  const cli = (text) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../dist/cli.js', import.meta.url)),
        'reports',
        'run',
        id,
        '--project',
        'fixture',
        '--params-stdin',
        '--format',
        'csv',
      ],
      {
        input: JSON.stringify({ sourceCsv: text }),
        env: { GWG_SEO_HOME: home, HOME: home, GWG_SEO_TELEMETRY: '0' },
        encoding: 'utf8',
        timeout: 15000,
      },
    )
  const ok = cli(sourceCsv)
  assert.ifError(ok.error)
  assert.equal(ok.status, 0, ok.stderr)
  assert.doesNotMatch(ok.stdout + ok.stderr, privateText)
  const records = parse(ok.stdout, { columns: true })
  assert.equal(records.length, 2)
  const first = records.find((r) => r.record === '1')
  assert.deepEqual(
    [first.pattern, first.basis, first.coverage],
    ['uncertain', 'wording-and-clicks', 'complete'],
  )
  const bad = cli(duplicate)
  assert.ifError(bad.error)
  assert.notEqual(bad.status, 0)
  assert.doesNotMatch(bad.stdout + bad.stderr, privateText)
  assert.match(bad.stdout + bad.stderr, /INVALID_INPUT/)
})

test('query file local MCP exposes private-safe full and brief results, scoped errors and recovery', async (t) => {
  const events = []
  const server = createMcpServer(offline(t), { onRun: (e) => events.push(e) })
  const client = new Client({ name: 'query-file', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  t.after(async () => {
    await client.close()
    await server.close()
  })
  await Promise.all([server.connect(a), client.connect(b)])
  async function read(view, text) {
    const result = await client.callTool({
      name: 'seo_run',
      arguments: { id, params: { sourceCsv: text }, view },
    })
    assert.doesNotMatch(JSON.stringify(result), privateText)
    return JSON.parse(result.content[0].text)
  }
  const full = await read('full', sourceCsv)
  assert.equal(full.data.mode, 'file')
  assert.equal(full.data.agentImpressionShare, 0)
  assert.equal((await read('brief', duplicate)).error.code, 'INVALID_INPUT')
  const brief = await read('brief', sourceCsv)
  assert.equal(brief.coverage.status, 'complete')
  assert.deepEqual(
    brief.evidence.find((e) => e.ref === '/data/summary')?.value,
    full.data.summary,
  )
  assert.deepEqual(
    events.map((e) => e.ok),
    [true, false, true],
  )
  assert.doesNotMatch(JSON.stringify(events), privateText)
})
