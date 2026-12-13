import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parse } from 'csv-parse/sync'
import {
  describeReport,
  prepareQueryReview,
  runReport,
  scoreQueryReview,
} from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const id = 'search.agent-queries'
const fixture = [
  ['kiln prices', 'human', 'human'],
  ['site:kiln.example glazes', 'human', 'human'],
  ['compare kiln prices with a detailed list of suppliers', 'agent', 'agent'],
  ['explain how kiln firing works', 'agent', 'agent'],
  ['kiln shelves', 'human', 'agent'],
  ['kiln dimensions', 'uncertain', 'human'],
  ['kiln near me', 'human', ''],
]
const sourceCsv = [
  'Top queries,Clicks,Impressions',
  ...fixture.map(([q], i) => [q, i, 40].join(',')),
].join('\n')
const sheet = (column, rows = fixture) =>
  ['text,label', ...rows.map((r) => `Text: ${r[0]},${r[column]}`)].join('\n')
const firstCsv = sheet(1)
const secondCsv = sheet(2, fixture.toReversed())
const review = { sourceCsv, firstCsv, secondCsv }
const privateText = /kiln|Top queries|sourceCsv|firstCsv|secondCsv/
test('private sheet removes metrics, rank and instructions, quotes punctuation and preserves operator case', () => {
  const rows = [
    '=1+1',
    '-exclusion',
    '@term',
    '+5',
    '"clay, ""kiln"""',
    'a OR b',
    'a or b',
    'নীল',
  ]
  const source = (list) =>
    [
      '\ufeffquery,clicks,label,notes',
      ...list.map((q, i) => `${q},${i},agent,discard`),
    ].join('\r\n')
  const packet = prepareQueryReview(source([...rows, 'a OR b']))
  assert.equal(packet.csv, prepareQueryReview(source(rows.toReversed())).csv)
  assert.deepEqual([packet.unique, packet.records], [8, 9])
  const read = parse(packet.csv, { columns: true })
  assert.deepEqual(Object.keys(read[0]), ['text', 'label'])
  assert.ok(
    read.every((row) => row.text.startsWith('Text: ') && row.label === ''),
  )
  assert.ok(read.some((row) => row.text === 'Text: clay, "kiln"'))
  const result = scoreQueryReview(source(rows), packet.csv, packet.csv)
  assert.equal(result.missing, 8)
  assert.equal(result.agreement, null)
  assert.equal(result.rows[5].prediction, 'agent')
  assert.equal(result.rows[6].prediction, 'human')
})

test('two independent inputs use only decisive pairs with matching labels, uncertain predictions still count as misses', () => {
  const r = scoreQueryReview(sourceCsv, firstCsv, secondCsv)
  assert.deepEqual(r.agent, {
    tp: 1,
    fp: 1,
    fn: 1,
    precision: 0.5,
    recall: 0.5,
    f1: 0.5,
  })
  assert.deepEqual(r.human, {
    tp: 1,
    fp: 0,
    fn: 1,
    precision: 1,
    recall: 0.5,
    f1: 2 / 3,
  })
  assert.equal(r.paired, 6)
  assert.equal(r.agreement, 4 / 5)
  assert.equal(r.coverage, 4 / 7)
  assert.equal(r.matrix.agent.uncertain, 1)
  assert.deepEqual(
    r.rows.map((r) => r.status),
    [...Array(4).fill('consensus'), 'disagreed', 'abstained', 'missing'],
  )
  assert.doesNotMatch(JSON.stringify(r), privateText)
  const shortened = sheet(2, fixture.slice(0, 6))
  assert.deepEqual(r, scoreQueryReview(sourceCsv, firstCsv, shortened))
  assert.deepEqual(
    r,
    scoreQueryReview(
      sourceCsv.replaceAll(',40', ',10000'),
      firstCsv,
      shortened,
    ),
  )
})
test('repeated queries use their first record only and agreement excludes missing and uncertain', () => {
  const src = 'query\timpressions\n kiln  \t40\nkiln\t10\nprices\t20'
  const left = 'text\tlabel\nText: kiln\tuncertain\nText: prices\thuman'
  const right = 'text,label\nText: prices,human\nText: kiln,uncertain'
  const r = scoreQueryReview(src, left, right)
  assert.deepEqual(
    r.rows.map((r) => r.record),
    [1, 3],
  )
  assert.deepEqual(
    [r.records, r.unique, r.agreement, r.coverage, r.human.f1, r.agent.f1],
    [3, 2, 1, 0.5, 1, null],
  )
  assert.equal(r.abstained, 1)
})
test('invalid review files fail closed without echoing query text or fetching', async () => {
  for (const bad of [
    {},
    { review: { sourceCsv } },
    { site: 'sc-domain:site.example', review },
    { review, agentThreshold: 9 },
    { review: { ...review, prepare: true } },
    ...[
      'text,label\nText: private-kiln,human',
      `${firstCsv}\nText: kiln prices,human`,
      firstCsv.replace('human', 'private-kiln'),
      'text,label,score\nText: kiln prices,human,8',
    ].map((firstCsv) => ({ review: { ...review, firstCsv } })),
  ]) {
    await assert.rejects(
      runReport(id, bad, { env: {}, fetch: () => assert.fail() }),
      (e) => e.code === 'INVALID_INPUT' && !/kiln/.test(e.message),
    )
  }
  for (const s of [
    'query,Top queries\na,b',
    `query\n${'x'.repeat(4097)}`,
    'query\na\u0000b',
    'other\nf',
    `query\n${'x\n'.repeat(10001)}`,
  ])
    assert.throws(() => prepareQueryReview(s))
})
test('search.agent-queries reports partial, unavailable and complete coverage independently of the display limit', async () => {
  assert.match(
    describeReport(id).inputSchema.properties.review.description,
    /offline/i,
  )
  const r = await runReport(id, { review, limit: 1 })
  assert.equal(r.coverage.status, 'partial')
  assert.equal(r.data.truncated, true)
  assert.equal(r.data.rows.length, 1)
  assert.equal(r.data.summary.consensus, 4)
  const blank = prepareQueryReview(sourceCsv).csv
  const none = await runReport(id, { review: { ...review, firstCsv: blank } })
  assert.equal(none.coverage.status, 'unavailable')
  assert.equal(none.data.review.human.f1, null)
  const complete = await runReport(id, {
    review: {
      sourceCsv: sourceCsv.split('\n').slice(0, 5).join('\n'),
      firstCsv: sheet(1, fixture.slice(0, 4)),
      secondCsv: sheet(2, fixture.slice(0, 4)),
    },
  })
  assert.equal(complete.coverage.status, 'complete')
  assert.equal(complete.data.summary.coverage, 1)
  assert.equal(complete.data.summary.agentF1, 0.5)
})

test('search.agent-queries CLI stdin prepares a blank sheet only on request and exports safe scoring rows', () => {
  function run(review, format) {
    const out = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../dist/cli.js', import.meta.url)),
        'reports',
        'run',
        id,
        '--params-stdin',
        '--format',
        format,
      ],
      {
        env: { GWG_SEO_TELEMETRY: '0' },
        input: JSON.stringify({ review }),
        encoding: 'utf8',
      },
    )
    assert.equal(out.status, 0, out.stderr)
    assert.doesNotMatch(out.stderr, privateText)
    return out.stdout
  }
  assert.equal(
    JSON.parse(run({ sourceCsv, prepare: true }, 'json')).data.csv,
    prepareQueryReview(sourceCsv).csv,
  )
  const csv = run(review, 'csv')
  assert.doesNotMatch(csv, privateText)
  const records = parse(csv, { columns: true })
  assert.equal(records.length, 7)
  assert.equal(records[3].prediction, 'uncertain')
  assert.equal(records[6].status, 'missing')
})
test('search.agent-queries local MCP keeps full and brief scoring outputs free of source text', async (t) => {
  let calls = 0
  const server = createMcpServer({
    env: {},
    fetch: async () => {
      calls++
      throw Error('unexpected request')
    },
  })
  const client = new Client({ name: 'wording-review', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  t.after(async () => {
    await client.close()
    await server.close()
  })
  await Promise.all([server.connect(a), client.connect(b)])
  for (const view of ['brief', 'full']) {
    const res = await client.callTool({
      name: 'seo_run',
      arguments: { id, params: { review }, view },
    })
    const text = res.content[0].text
    assert.doesNotMatch(text, privateText)
    const out = JSON.parse(text)
    const summary =
      view === 'brief'
        ? out.evidence.find((e) => e.ref === '/data/summary').value
        : out.data.summary
    assert.equal(summary.agentF1, 0.5)
    assert.equal(JSON.parse(text).coverage.status, 'partial')
  }
  assert.equal(calls, 0)
})
