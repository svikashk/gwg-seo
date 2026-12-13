import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parse } from 'csv-parse/sync'
import {
  comparePageGroups,
  issueId,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const site = 'https://www.example.com/'
const target = `${site}plans/team`
const controlUrls = [`${site}guides/compare`, `${site}guides/costs`]
const project = 'control'
const id = issueId('index.inspect', 'not-indexed', target)
const key = `issue-${project}-${id}`
const at = (day) => new Date(`2026-09-${day}T12:00:00Z`)
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-review-control-'))
  const store = new LocalStore(root)
  await store.putProject({ name: project, url: site, searchConsoleSite: site })
  await store.write(key, {
    id,
    project,
    source: 'index.inspect',
    code: 'not-indexed',
    family: 'index-status',
    severity: 'error',
    url: target,
    urls: [target],
    evidence: { observation: 'excluded', metrics: {} },
    change: 'restore indexing',
    verification: 'Inspect',
    deterministic: true,
    status: 'open',
    firstSeen: at('01').toISOString(),
    lastSeen: at('01').toISOString(),
    history: [],
    checkpoints: [],
  })
  const blocked = t.mock.method(globalThis, 'fetch', async () =>
    assert.fail('No external requests'),
  )
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    assert.equal(blocked.mock.callCount(), 0)
  })
  const f = { inspections: 0, searches: 0, omit: true, changed: false }
  const ctx = {
    store,
    env: {},
    now: at('02'),
    google: {
      accessToken: 'fixture',
      fetch: async (url, init) => {
        if (String(url).includes('urlInspection')) {
          f.inspections++
          return Response.json({
            inspectionResult: {
              indexStatusResult: {
                verdict: 'PASS',
                lastCrawlTime: at('04').toISOString(),
                coverageState: 'Indexed',
              },
            },
          })
        }
        assert.match(String(url), /searchAnalytics\/query$/)
        f.searches++
        const body = JSON.parse(init.body)
        const after = body.startDate > '2026-09-02'
        const clicks = after
          ? [f.changed ? 121 : 120, 174, 106]
          : [100, 120, 80]
        return Response.json({
          rows: [target, ...controlUrls]
            .slice(0, f.omit ? 2 : 3)
            .map((page, i) => ({
              keys: [page],
              clicks: clicks[i],
              position: 3,
              ctr: clicks[i] / 2000,
              impressions: 2000,
            })),
        })
      },
    },
  }
  const run = (input = {}) =>
    runReport('issues.outcomes', { project, ...input }, ctx)
  await runReport(
    'issues.update',
    { project, action: 'ship', id, controlUrls },
    ctx,
  )
  ctx.now = at('12')
  return { root, store, ctx, run, f }
}

test('an explicit retry fills missing controls only when original totals still match', async (t) => {
  const { store, ctx, run, f } = await setup(t)
  const cp = (await run()).data.issues[0].newCheckpoints[0]
  assert.equal(cp.search.control.retry, true)
  assert.equal(cp.search.changePct, 20)
  assert.equal(cp.retry, undefined)
  const read = async () => (await store.read(key)).checkpoints[0]
  const recheck = { recheckControls: true }
  f.omit = false
  f.changed = true
  ctx.now = at('13')
  const conflict = await run(recheck)
  assert.equal(conflict.data.controlUpdates[0].control.differencePts, null)
  assert.match(conflict.data.controlUpdates[0].control.note, /no longer match/)
  f.changed = false
  const earlier = await read()
  const preview = await run({ ...recheck, record: false })
  assert.equal(preview.data.controlUpdates[0].control.differencePts, -20)
  assert.deepEqual(await read(), earlier)
  const saved = await run({ ...recheck, format: 'csv' })
  const [row] = parse(saved.data.rendered, { columns: true })
  assert.deepEqual(
    [
      row.controlStatus,
      row.controlBefore,
      row.controlAfter,
      row.controlChangePct,
      row.differencePts,
      row.controlVerdict,
      row.controlRecheck,
    ],
    ['available', '200', '280', '40', '-20', 'worse', 'true'],
  )
  const current = await read()
  assert.equal(current.computedAt, cp.computedAt)
  assert.equal(current.search.control.computedAt, ctx.now.toISOString())
  assert.deepEqual(current.search.yearOverYear, cp.search.yearOverYear)
  assert.equal(f.inspections, 1)
  assert.equal(f.searches, 10)
  assert.deepEqual((await run(recheck)).data.controlUpdates, [])
  assert.equal(f.searches, 10)
  const weekly = await runReport('reporting.progress', { project }, ctx)
  assert.equal(weekly.data.controlSummary.worse, 1)
  assert.equal(weekly.data.outcomes[0].control.differencePts, -20)
})

test('local MCP, command-line CSV and library expose the same saved control difference offline', async (t) => {
  const { root, ctx, run, f } = await setup(t)
  f.omit = false
  const initial = await run()
  const [row] = parse(renderReport(initial, 'csv'), { columns: true })
  assert.equal(row.differencePts, '-20')
  assert.equal(row.checkpoint, 'new')
  assert.match(renderReport(initial, 'html'), /controlVerdict/i)
  const server = createMcpServer(ctx)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'checkpoint-test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const response = await client.callTool({
      name: 'seo_run',
      arguments: {
        id: 'issues.outcomes',
        params: { project, record: false },
        view: 'brief',
      },
    })
    assert.ok(!response.isError)
    const brief = JSON.parse(response.content[0].text)
    assert.equal(
      brief.evidence.find(
        (r) => r.ref === '/data/issues/0/checkpoints/0/search/control',
      ).value.differencePts,
      -20,
    )
  } finally {
    await client.close()
  }
  // Export from a saved snapshot so the real system clock cannot open new windows.
  const saved = await ctx.store.save(initial)
  const out = spawnSync(
    process.execPath,
    ['dist/cli.js', 'snapshots', 'show', saved, '--format', 'csv'],
    { encoding: 'utf8', env: { GWG_SEO_HOME: root, GWG_SEO_TELEMETRY: '0' } },
  )
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(parse(out.stdout, { columns: true }), [row])
})

test('the standalone and registry calculation use a common metric, preserve zero and suppress invalid baselines', () => {
  const totals = (clicks) => ({ clicks, impressions: 2000 })
  const compare = (...values) => comparePageGroups(...values.map(totals))
  assert.equal(compare(100, 120, 200, 280).differencePts, -20)
  assert.equal(compare(100, 120, 0, 280).differencePts, null)
  assert.equal(compare(100, 0, 200, 0).differencePts, 0)
  assert.equal(compare(100, 120, 200, Number.NaN).differencePts, null)
  assert.equal(compare(100, 120, 200, -1).differencePts, null)
  assert.equal(compare(10, 12, 200, 280).metric, 'impressions')
})
