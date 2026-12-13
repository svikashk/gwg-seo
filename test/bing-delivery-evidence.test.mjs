import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parse } from 'csv-parse/sync'
import { renderReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const siteUrl = 'https://bindery.example/'
const book = `${siteUrl}book/`
const archive = `${siteUrl}archive/`
const publisher = 'https://review.example/story'
const key = 'private-bing-fixture-key'
const body = 'sensitive-bing-response-fixture'
const noLeaks = new RegExp([key, body, 'apikey='].join('|'), 'i')

// Exercise both MCP presentations independently. Run the public exporters on
// the full client response to catch fields lost in transport or rendering.
async function deliver(t, id, params, fixture) {
  const calls = []
  const server = createMcpServer({
    env: { BING_WEBMASTER_API_KEY: key },
    now: new Date('2026-12-13T12:00:00Z'),
    fetch: async (input, init) => {
      const u = new URL(input)
      const method = u.pathname.split('/').at(-1)
      const options = Object.fromEntries(u.searchParams)
      calls.push({
        method,
        url: options.link ?? options.url,
        page: options.page,
        safe:
          init.method === 'GET' &&
          init.redirect === 'error' &&
          init.body === undefined &&
          u.origin === 'https://ssl.bing.com' &&
          options.apikey === key &&
          options.siteUrl === siteUrl,
      })
      const value = fixture(method, options)
      return value instanceof Response ? value : Response.json({ d: value })
    },
  })
  const client = new Client({ name: 'bing-delivery', version: '1' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  t.after(async () => {
    await client.close()
    await server.close()
  })
  await Promise.all([server.connect(left), client.connect(right)])
  async function run(view) {
    const response = await client.callTool({
      name: 'seo_run',
      arguments: { id, params: { siteUrl, ...params }, view },
    })
    const text = response.content[0].text
    assert.doesNotMatch(text, noLeaks)
    assert.ok(!response.isError, text.slice(0, 160))
    return JSON.parse(text)
  }
  const full = await run('full')
  const first = calls.splice(0)
  const brief = await run('brief')
  assert.deepEqual(calls, first)
  assert.ok(calls.length && calls.every((c) => c.safe))
  assert.equal(brief.coverage.status, full.coverage.status)
  assert.ok(Buffer.byteLength(JSON.stringify(brief, null, 2)) <= 12000)
  for (const name of ['summary', 'evidenceCoverage']) {
    const item = brief.evidence.find((e) => e.ref === `/data/${name}`)
    assert.ok(item, `Missing brief field ${name}`)
    assert.deepEqual(item.value, full.data[name])
  }
  const outputs = {}
  for (const format of ['csv', 'evidence-csv', 'markdown', 'html']) {
    outputs[format] = renderReport(full, format)
    assert.doesNotMatch(outputs[format], noLeaks)
  }
  const csv = parse(outputs.csv, { columns: true })
  const evidence = parse(outputs['evidence-csv'], { columns: true })
  assert.ok(
    evidence.length &&
      evidence.every(
        (r) => r.coverage === full.coverage.status && r.reportId === id,
      ),
  )
  const lookup = new Map(evidence.map((r) => [r.path, r]))
  function leaf(path, type, value) {
    const row = lookup.get(`/data/${path}`)
    assert.ok(row, `Missing evidence for ${path}`)
    assert.deepEqual([row.valueType, row.value], [type, value])
  }
  if (id === 'bing.backlinks') {
    assert.equal(full.data.evidenceCoverage.siteInboundLinks, null)
    assert.ok(csv.length)
    for (const row of csv) {
      assert.equal(row.counts, full.data.evidenceCoverage.counts)
      assert.equal(row.siteInboundLinks, '')
      assert.equal(
        row.observedInboundLinks,
        String(full.data.evidenceCoverage.observedInboundLinks ?? ''),
      )
      assert.ok(Object.hasOwn(row, 'detailStatus'))
    }
    leaf('evidenceCoverage/siteInboundLinks', 'null', '')
    leaf('evidenceCoverage/counts', 'string', full.data.evidenceCoverage.counts)
  }
  return { calls, brief, full, data: full.data, csv, leaf }
}

test('bing.backlinks local MCP and CSV preserve observed counts and detail evidence separately', async (t) => {
  const { data, leaf, csv, calls } = await deliver(
    t,
    'bing.backlinks',
    {},
    (m) =>
      m === 'GetLinkCounts'
        ? { Links: [{ Url: book, Count: 12 }], TotalPages: 1 }
        : { Details: [{ Url: publisher, AnchorText: '=2+2' }], TotalPages: 1 },
  )
  assert.deepEqual(
    calls.map((c) => c.method),
    ['GetLinkCounts', 'GetUrlLinks'],
  )
  assert.equal(data.evidenceCoverage.counts, 'observed')
  assert.equal(data.evidenceCoverage.observedInboundLinks, 12)
  assert.equal(data.summary.inboundLinks, 12)
  assert.equal(data.summary.sampledLinks, 1)
  assert.equal(csv.length, 1)
  assert.equal(csv[0].url, book)
  assert.equal(csv[0].inboundLinks, '12')
  leaf('evidenceCoverage/observedInboundLinks', 'number', '12')
  leaf('targets/0/sources/0/anchor', 'string', "'=2+2")
})

for (const [status, value] of [
  ['empty', { Links: [], TotalPages: 0 }],
  ['missing', null],
]) {
  test(`bing.backlinks local MCP preserves ${status} evidence without fabricating a site total`, async (t) => {
    const { data, full, brief, leaf, calls, csv } = await deliver(
      t,
      'bing.backlinks',
      { checkTargets: true },
      () => value,
    )
    assert.deepEqual(
      calls.map((c) => c.method),
      ['GetLinkCounts'],
    )
    assert.equal(full.coverage.status, 'unavailable')
    assert.deepEqual(brief.findings, [])
    assert.equal(data.evidenceCoverage.counts, status)
    assert.equal(csv.length, 1)
    assert.equal(csv[0].url, '')
    assert.equal(csv[0].inboundLinks, '')
    assert.equal(data.evidenceCoverage.observedInboundLinks, null)
    assert.equal(data.summary.inboundLinks, null)
    leaf('summary/inboundLinks', 'null', '')
    leaf('evidenceCoverage/observedInboundLinks', 'null', '')
    leaf('topLinkedPages', 'array', '[]')
  })
}

test('bing.backlinks local MCP counts repeated targets once and omits disputed ones from detail and status calls', async (t) => {
  const { data, csv, calls, leaf } = await deliver(
    t,
    'bing.backlinks',
    { maxPages: 2, checkTargets: true },
    (method, p) => {
      if (method === 'GetLinkCounts')
        return {
          Links: [
            { Url: book, Count: 7 },
            { Url: archive, Count: p.page === '0' ? 30 : 24 },
          ],
          TotalPages: 2,
        }
      if (method === 'GetUrlInfo') return { HttpStatus: 200 }
      return {
        Details: [{ Url: publisher, AnchorText: 'Book' }],
        TotalPages: 1,
      }
    },
  )
  assert.deepEqual(
    calls.filter((c) => c.method === 'GetLinkCounts').map((c) => c.page),
    ['0', '1'],
  )
  assert.deepEqual(
    calls.filter((c) => c.url).map((c) => c.url),
    [book, book],
  )
  assert.equal(data.evidenceCoverage.counts, 'ambiguous')
  assert.equal(data.evidenceCoverage.disputedTargets, 1)
  assert.equal(data.evidenceCoverage.duplicateRecords, 1)
  assert.equal(data.evidenceCoverage.observedInboundLinks, 7)
  assert.equal(data.summary.inboundLinks, 7)
  assert.deepEqual(
    csv.map((r) => [r.url, r.inboundLinks]),
    [[book, '7']],
  )
  leaf('evidenceCoverage/disputedTargets', 'number', '1')
  leaf('evidenceCoverage/duplicateRecords', 'number', '1')
})

test('bing.backlinks local MCP carries a measured zero through exports without recommending a link recovery', async (t) => {
  const { data, full, csv, leaf } = await deliver(
    t,
    'bing.backlinks',
    { checkTargets: true },
    (m) => {
      if (m === 'GetLinkCounts')
        return { Links: [{ Url: archive, Count: 0 }], TotalPages: 1 }
      if (m === 'GetUrlInfo') return { HttpStatus: 410 }
      return { Details: [], TotalPages: 0 }
    },
  )
  assert.equal(data.evidenceCoverage.observedInboundLinks, 0)
  assert.equal(data.summary.inboundLinks, 0)
  assert.ok(!full.findings.some((f) => f.code === 'bing-links-to-missing-page'))
  assert.equal(csv[0].inboundLinks, '0')
  leaf('summary/inboundLinks', 'number', '0')
  leaf('evidenceCoverage/observedInboundLinks', 'number', '0')
})

test('bing.index-check local MCP and exports keep evidence of a crawl separate from index inclusion', async (t) => {
  const urls = [
    book,
    archive,
    `${siteUrl}moved`,
    `${siteUrl}absent`,
    `${siteUrl}failed`,
  ]
  const { data, brief, csv, calls, leaf } = await deliver(
    t,
    'bing.index-check',
    { urls: [...urls, book] },
    (_, p) => {
      switch (urls.indexOf(p.url)) {
        case 0:
          return {
            HttpStatus: 200,
            LastCrawledDate: '2026-12-11',
            DiscoveryDate: '2026-10-01',
            AnchorCount: 0,
          }
        case 1:
          return { DiscoveryDate: '2026-12-12' }
        case 2:
          return { HttpStatus: 301 }
        case 3:
          return null
        default:
          return new Response(body, { status: 503 })
      }
    },
  )
  assert.deepEqual(
    calls.map((c) => c.url),
    urls,
  )
  assert.equal(data.evidenceCoverage.indexInclusion, 'unknown')
  for (const field of [
    'crawled',
    'discoveryOnly',
    'statusOnly',
    'noRecord',
    'failed',
  ]) {
    assert.equal(data.evidenceCoverage[field], 1, field)
    leaf(`evidenceCoverage/${field}`, 'number', '1')
  }
  assert.equal(data.summary.knownToBing, 3)
  assert.equal(data.summary.failed, 1)
  assert.equal(data.urls.length, 4)
  assert.deepEqual(brief.findings, [])
  assert.equal(csv.length, 4)
  assert.ok(csv.every((row) => row.indexed === ''))
  assert.equal(csv[0].anchorCount, '0')
  assert.equal(csv[1].anchorCount, '')
  leaf('evidenceCoverage/indexInclusion', 'string', 'unknown')
  leaf('urls/0/anchorCount', 'number', '0')
  leaf('urls/1/anchorCount', 'null', '')
  for (const [i, row] of data.urls.entries()) {
    assert.equal(row.indexed, null)
    leaf(`urls/${i}/indexed`, 'null', '')
  }
})

test('bing.backlinks local MCP identifies a repeated page and keeps one valid target count after a detail failure', async (t) => {
  const { data, csv, calls, leaf, brief } = await deliver(
    t,
    'bing.backlinks',
    { maxPages: 2 },
    (method) =>
      method === 'GetLinkCounts'
        ? { Links: [{ Url: book, Count: 11 }], TotalPages: 2 }
        : new Response(body, { status: 503 }),
  )
  assert.deepEqual(
    calls.map((c) => c.method),
    ['GetLinkCounts', 'GetLinkCounts', 'GetUrlLinks'],
  )
  assert.equal(data.evidenceCoverage.counts, 'partial')
  assert.equal(data.evidenceCoverage.duplicateRecords, 1)
  assert.equal(data.evidenceCoverage.disputedTargets, 0)
  assert.equal(data.evidenceCoverage.observedInboundLinks, 11)
  assert.equal(data.summary.inboundLinks, 11)
  assert.equal(
    data.failures.filter((f) => f.method === 'GetUrlLinks').length,
    1,
  )
  assert.equal(csv.length, 1)
  assert.equal(csv[0].inboundLinks, '11')
  assert.ok(csv[0].detailStatus && csv[0].detailStatus !== 'observed')
  assert.equal(brief.coverage.status, 'partial')
  leaf('evidenceCoverage/duplicateRecords', 'number', '1')
})
