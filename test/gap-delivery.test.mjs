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

// Two observations of one target and three rivals. Alpha shows a possible
// gap that Beta contradicts. Keep that key in the overlap denominator only.
const owner = 'shop.example'
const competitors = ['east.example', 'west.example', 'north.example']
const day = '2025-08-14'
const cases = [
  {
    id: 'keywords.competitor-only',
    site: { domain: owner },
    header: 'dataset,observed_on,market,keyword,url,position',
    rows: [
      'alpha,US en desktop,our page,https://shop.example/home,3',
      'alpha,US en desktop,Cargo Bike,https://east.example/bike,5',
      'alpha,US en desktop,red trailer,https://west.example/red,7',
      'alpha,US en desktop,bike rack,https://north.example/rack,2',
      'beta,US en desktop,Bike Rack,https://www.shop.example/rack,8',
      'beta,US en desktop,cargo bike,https://west.example/bike,4',
      'beta,US en desktop,rain cover,https://north.example/cover,3',
      'beta,US en desktop,rain cover,https://east.example/cover,6',
    ],
    shared: 'cargo bike',
    unique: 'red trailer',
    other: 'rain cover',
    conflict: 'bike rack',
    example: 'https://west.example/red',
  },
  {
    id: 'links.gap',
    site: { target: owner },
    header: 'dataset,observed_on,source,target,anchor,rel',
    rows: [
      'alpha,https://owned.example/guide,https://shop.example/home,Shop,follow',
      'alpha,https://journal.example/a,https://east.example/bike,Bike,follow',
      'alpha,https://trailers.example/list,https://west.example/red,Red,follow',
      'alpha,https://rack.example/test,https://north.example/rack,Rack,follow',
      'beta,https://www.rack.example/b,https://shop.example/rack,Shop,follow',
      'beta,https://www.journal.example/b,https://west.example/bike,Bike,follow',
      'beta,https://kit.example/a,https://north.example/cover,Cover,follow',
      'beta,https://kit.example/b,https://east.example/cover,Cover,follow',
    ],
    shared: 'journal.example',
    unique: 'trailers.example',
    other: 'kit.example',
    conflict: 'rack.example',
    example: 'https://trailers.example/list',
  },
]

function input(c, rows = c.rows) {
  return {
    ...c.site,
    competitors,
    supplied: {
      csv: [c.header, ...rows.map((r) => r.replace(',', `,${day},`))].join(
        '\n',
      ),
    },
  }
}

function checkReport(c, data) {
  assert.equal(data.provider, 'supplied')
  assert.equal(data.costUsd, 0)
  assert.equal(data.summary.unionSize, 4)
  assert.equal(data.summary.contradictions, 1)
  assert.equal(data.summary.candidates, 3)
  assert.equal(data.overlaps.length, 1)
  const [pair] = data.overlaps
  assert.equal(pair.intersection, 1)
  assert.equal(pair.union, 4)
  assert.equal(pair.jaccard, 0.25)
  assert.deepEqual(
    data.conflicts.map((row) => row.key),
    [c.conflict],
  )
  assert.deepEqual(
    data.rows.map((row) => row.key).sort(),
    [c.shared, c.unique, c.other].sort(),
  )
  const shared = data.rows.find((row) => row.key === c.shared)
  assert.deepEqual([...shared.datasets].sort(), ['alpha', 'beta'])
  assert.deepEqual([...shared.competitors].sort(), [
    'east.example',
    'west.example',
  ])
  const unique = data.rows.find((row) => row.key === c.unique)
  assert.equal(unique.record, 3)
  assert.equal(unique.example, c.example)
  assert.deepEqual(unique.datasets, ['alpha'])
  assert.deepEqual(unique.competitors, ['west.example'])
}

function checkPrivate(text) {
  assert.doesNotMatch(text, /alpha,2025-08-14|["']csv["']\s*:|fixture-password/)
}

async function cli(t, c) {
  const cwd = await mkdtemp(join(tmpdir(), 'gwg-gap-cli-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return (format) => {
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('../dist/cli.js', import.meta.url)),
        'reports',
        'run',
        c.id,
        '--params-stdin',
        '--format',
        format,
      ],
      {
        cwd,
        encoding: 'utf8',
        input: JSON.stringify(input(c)),
        env: {
          PATH: process.env.PATH,
          HOME: cwd,
          GWG_SEO_HOME: cwd,
          GWG_SEO_TELEMETRY: '0',
        },
      },
    )
    assert.equal(result.status, 0, result.stderr)
    checkPrivate(result.stdout)
    checkPrivate(result.stderr)
    return result.stdout
  }
}

async function mcp(t, c) {
  let requests = 0
  const server = createMcpServer({
    env: {
      DATAFORSEO_LOGIN: 'fixture-user',
      DATAFORSEO_PASSWORD: 'fixture-password',
    },
    fetch: async () => {
      requests++
      throw Error('Unexpected provider request')
    },
  })
  const client = new Client({ name: 'gap-proof', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  t.after(async () => {
    await client.close()
    await server.close()
    assert.equal(requests, 0)
  })
  await Promise.all([server.connect(a), client.connect(b)])
  return async (params, view = 'full', error = false) => {
    const response = await client.callTool({
      name: 'seo_run',
      arguments: { id: c.id, params, view },
    })
    const text = response.content[0].text
    checkPrivate(text)
    assert.equal(Boolean(response.isError), error, text.slice(0, 200))
    return JSON.parse(text)
  }
}

for (const c of cases) {
  test(`${c.id} CLI stdin keeps overlap counts, vetoes owner evidence and exports traceable candidates`, async (t) => {
    const run = await cli(t, c)
    const { data } = JSON.parse(run('json'))
    checkReport(c, data)
    const table = parse(run('csv'), { columns: true })
    assert.deepEqual(
      table.map((r) => r.key),
      data.rows.map((r) => r.key),
    )
    for (const [i, row] of table.entries()) {
      assert.deepEqual(JSON.parse(row.datasets), data.rows[i].datasets)
      assert.deepEqual(JSON.parse(row.competitors), data.rows[i].competitors)
      assert.equal(row.example, data.rows[i].example)
      assert.equal(Number(row.record), data.rows[i].record)
    }
    const evidence = parse(run('evidence-csv'), { columns: true })
    const at = (path) => evidence.find((row) => row.path === path)
    assert.equal(at('/data/conflicts/0/key').value, c.conflict)
    assert.equal(at('/data/overlaps/0/jaccard').valueType, 'number')
    assert.equal(at('/data/overlaps/0/jaccard').value, '0.25')
    assert.equal(at('/data/supplied/csv'), undefined)
  })

  test(`${c.id} local MCP preserves gap evidence and never dispatches paid calls for supplied files`, async (t) => {
    const call = await mcp(t, c)
    const params = input(c)
    const full = await call(params)
    checkReport(c, full.data)
    const brief = await call(params, 'brief')
    const at = (ref) =>
      brief.evidence.find((sample) => sample.ref === ref)?.value
    assert.equal(at('/data/costUsd'), 0)
    assert.equal(at('/data/provider'), 'supplied')
    assert.deepEqual(at('/data/summary'), full.data.summary)
    const bad = [
      { ...params, allowPaid: true },
      { ...params, dryRun: true },
      input(
        c,
        c.rows.filter((r) => !r.includes('shop.example')),
      ),
      {
        ...params,
        supplied: { csv: params.supplied.csv.replace(day, '2025-08-15') },
      },
    ]
    if (c.site.domain)
      bad.push({
        ...params,
        supplied: {
          csv: params.supplied.csv.replace('US en desktop', 'US en mobile'),
        },
      })
    for (const invalid of bad) {
      const rejected = await call(invalid, 'full', true)
      assert.equal(rejected.error.code, 'INVALID_INPUT')
    }
  })
}
