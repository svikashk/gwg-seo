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
import { createMcpServer } from '../dist/mcp.js'

const id = 'links.referring-domains'
const date = '2025-08-13'
const owner = 'shop.example'
const csv = [
  'source,target,anchor,rel,target_status,rating_host,rating_date,ahrefs_dr',
  'https://www.journal.example/a,https://shop.example/,Shop,follow,200,journal.example,2025-08-13,0',
  'https://journal.example/b,https://shop.example/,Shop,follow,200,,,',
  'https://news.journal.example/a,https://shop.example/,Shop,follow,200,,,',
  'https://publisher.example/a,https://other.example/,Other,ugc,200,publisher.example,2025-08-13,71',
].join('\n')
const params = {
  target: owner,
  supplied: { source: 'Fictional publisher sample', observedOn: date, csv },
}
const zero = { metric: 'ahrefs_dr', date, value: 0, record: 1 }

async function cli(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'gwg-link-delivery-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return (format, input = params) => {
    const result = spawnSync(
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
        cwd,
        env: {
          PATH: process.env.PATH,
          GWG_SEO_HOME: cwd,
          GWG_SEO_TELEMETRY: '0',
        },
        encoding: 'utf8',
        input: JSON.stringify(input),
      },
    )
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
}

test('CLI stdin and evidence CSV distinguish a recorded zero from an unrated subdomain at the original data row', async (t) => {
  const run = await cli(t)
  const result = JSON.parse(run('json'))
  assert.equal(result.data.provider, 'supplied')
  assert.equal(result.data.costUsd, 0)
  assert.equal(result.data.summary.ratings.ratedHosts, 2)
  assert.equal(result.data.summary.ratings.missingHosts, 1)
  const domains = result.data.domains
  assert.equal(domains.length, 3)
  const index = (name) => domains.findIndex((row) => row.domain === name)
  const rated = index('journal.example'),
    missing = index('news.journal.example')
  assert.deepEqual(domains[rated].suppliedRating, zero)
  assert.equal(domains[rated].sourcePages, 2)
  assert.equal(domains[missing].suppliedRating, null)
  assert.equal(domains[index('publisher.example')].suppliedRating.value, 71)

  const sheet = parse(run('evidence-csv'), { columns: true })
  assert.ok(sheet.every((row) => row.reportId === id))
  const at = (path) => sheet.find((r) => r.path === path)
  const pointer = (i) => `/data/domains/${i}/suppliedRating`
  assert.equal(at(pointer(missing)).valueType, 'null')
  assert.equal(at(`${pointer(rated)}/value`).valueType, 'number')
  assert.equal(at(`${pointer(rated)}/value`).value, '0')
  assert.equal(at(`${pointer(rated)}/record`).value, '1')
  assert.equal(at('/data/summary/ratings/metric').value, 'ahrefs_dr')
  assert.equal(at('/data/summary/ratings/date').value, date)
  assert.equal(at('/data/summary/ratings/missingHosts').value, '1')
  assert.equal(at('/data/scope/csv'), undefined)
})

test('CLI host table retains supplied metric evidence and the selected row limit', async (t) => {
  const run = await cli(t)
  const rows = parse(run('csv'), { columns: true })
  assert.equal(rows.length, 3)
  assert.deepEqual(
    JSON.parse(rows.find((r) => r.domain === 'journal.example').suppliedRating),
    zero,
  )
  assert.equal(
    rows.find((r) => r.domain === 'news.journal.example').suppliedRating,
    '',
  )
  const limited = JSON.parse(run('json', { ...params, limit: 1 }))
  assert.equal(limited.data.domains.length, 1)
  assert.equal(limited.data.summary.ratings.ratedHosts, 2)
  assert.equal(limited.data.summary.ratings.missingHosts, 1)
  assert.equal(limited.coverage.status, 'partial')
  const restricted = parse(run('csv', { ...params, limit: 1 }), {
    columns: true,
  })
  assert.deepEqual(restricted, [rows[0]])
})

test('local MCP brief points to dated supplied ratings and preserves unknowns without a provider lookup', async (t) => {
  let requests = 0
  const server = createMcpServer({
    env: {},
    fetch: async () => {
      requests++
      throw Error('Unexpected provider request')
    },
  })
  const client = new Client({ name: 'domain-proof', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  t.after(async () => {
    await client.close()
    await server.close()
  })
  await Promise.all([server.connect(a), client.connect(b)])
  const call = async (view, input = params) => {
    const response = await client.callTool({
      name: 'seo_run',
      arguments: { id, params: input, view },
    })
    assert.ok(!response.isError, response.content[0].text.slice(0, 180))
    return JSON.parse(response.content[0].text)
  }
  const full = await call('full'),
    brief = await call('brief')
  const summary = brief.evidence.find((e) => e.ref === '/data/summary')
  assert.deepEqual(summary.value.ratings, full.data.summary.ratings)
  assert.equal(summary.value.ratings.metric, 'ahrefs_dr')
  assert.equal(summary.value.ratings.missingHosts, 1)
  assert.equal(brief.omitted.rows, 1)
  for (const [i, row] of full.data.domains.slice(0, 2).entries()) {
    const item = brief.evidence.find((e) => e.ref === `/data/domains/${i}`)
    assert.equal(item.value.domain, row.domain)
    assert.deepEqual(item.value.suppliedRating, row.suppliedRating)
  }
  const other = await call('full', {
    ...params,
    supplied: {
      ...params.supplied,
      csv: csv
        .replace('ahrefs_dr', 'semrush_as')
        .replace('2025-08-13,0', '2025-08-13,1'),
    },
  })
  const rated = other.data.domains.find((r) => r.domain === 'journal.example')
  assert.deepEqual(rated.suppliedRating, {
    metric: 'semrush_as',
    value: 1,
    record: 1,
    date,
  })
  assert.equal(other.data.costUsd, 0)
  assert.equal(requests, 0)
})
