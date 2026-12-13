import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parse } from 'csv-parse/sync'
import {
  briefReport,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'
import { today } from '../dist/priority-setup.js'

async function fixture(t, single = false) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-shared-exports-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  const ctx = { store, env: {} }
  const project = 'shop'
  const origin = 'https://store.example'
  await store.putProject({ name: project, url: origin })
  const day = (n) =>
    new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)
  const dates = { startDate: day(31), endDate: day(4) }
  for (const [id, path, clicks] of [
    ['guide', 'guide', 120],
    ['title', 'pricing', 100],
    ['canonical', 'pricing', 90],
  ]) {
    if (single && id === 'guide') continue
    await store.write(`issue-${project}-${id}`, {
      id,
      project,
      source: 'site.seo-audit',
      code: id,
      family: 'snippet',
      severity: 'review',
      urls: [`${origin}/${path}`],
      evidence: { observation: 'A fictional example', metrics: {} },
      change: 'Review text',
      verification: 'Verify text',
      status: 'open',
      deterministic: true,
      traffic: { clicks, impressions: 1100, ...dates },
      history: [],
      checkpoints: [],
    })
  }
  const offline = {
    complete: true,
    contacts: ['pricing', 'guide'].map((path, k) => ({
      id: `c${k}`,
      createdAt: `${day(10 + k)}T12:00:00Z`,
      source: 'ORGANIC_SEARCH',
      landingPage: `${origin}/${path}`,
      stage: 'sql',
      dealIds: ['shared-deal'],
    })),
    deals: [
      { id: 'shared-deal', currency: 'USD', amount: 8000, status: 'open' },
    ],
  }
  const snapshot = await store.save(
    await runReport(
      'crm.organic-pipeline',
      { offline, organicOnly: true, attribution: 'last-contact', ...dates },
      ctx,
    ),
  )
  const params = {
    project,
    commercial: { metric: 'qualified-open-pipeline', snapshot },
  }
  return { root, ctx, params }
}
test('one credited opportunity stays at USD 8000 in the CLI, local MCP brief, library and downloadable priority tables', async (t) => {
  const { root, ctx, params } = await fixture(t)
  const report = await runReport('issues.next', params, ctx)
  assert.equal(report.data.commercial.uniqueObserved, 8000)
  assert.equal(report.data.commercial.sharedPages, 1)
  assert.match(report.data.summary, /8000 USD/)
  const decision = {
    baseId: 'guide',
    halfId: 'title',
    selectedId: 'title',
    moved: 3,
    sensitive: false,
    status: 'changed-first',
  }
  assert.deepEqual(report.data.commercial.decision, decision)
  assert.match(report.data.summary, /same task led at half and standard bonus/)
  assert.equal(report.data.today.commercialEvidence.issuesOnPage, 2)
  const args = [
    'dist/cli.js',
    'reports',
    'run',
    'issues.next',
    '--params',
    JSON.stringify(params),
  ]
  const cli = (fmt) =>
    execFileSync(process.execPath, [...args, '--format', fmt], {
      encoding: 'utf8',
      env: { GWG_SEO_HOME: root, GWG_SEO_TELEMETRY: '0' },
    })
  assert.deepEqual(
    JSON.parse(cli('json')).data.commercial,
    report.data.commercial,
  )
  const preformatted = await runReport(
    'issues.next',
    { ...params, format: 'csv' },
    ctx,
  )
  for (const csv of [
    cli('csv'),
    renderReport(report, 'csv'),
    preformatted.data.rendered,
    renderReport(preformatted, 'csv'),
  ]) {
    const rows = parse(csv, { columns: true, skip_empty_lines: true })
    assert.ok(
      rows.every(
        (r) =>
          r.baseId === 'guide' &&
          r.halfId === 'title' &&
          r.selectedId === 'title' &&
          r.decisionStatus === 'changed-first' &&
          r.moved === '3' &&
          r.sensitive === 'false',
      ),
    )
    assert.deepEqual(
      rows.map((r) => r.halfRank),
      ['1', '2', '3'],
    )
    assert.deepEqual(
      rows.map((r) => Number(r.halfScore)),
      [report.data.today, ...report.data.alternates].map((r) => r.halfScore),
    )
    assert.deepEqual(
      rows.map((r) => r.baseRank),
      ['2', '3', '1'],
    )
    assert.ok(
      rows.every(
        (r) =>
          r.snapshot === params.commercial.snapshot &&
          r.metric === params.commercial.metric &&
          r.commercialRule,
      ),
    )
    assert.deepEqual(
      rows.map((r) => r.countOnce),
      ['8000', '', '0'],
    )
    assert.deepEqual(
      rows.map((r) => r.observed),
      ['8000', '8000', '0'],
    )
    assert.deepEqual(
      rows.map((r) => r.landingPath),
      ['/pricing', '/pricing', '/guide'],
    )
    assert.equal(
      rows.reduce((n, r) => n + Number(r.countOnce), 0),
      8000,
    )
  }
  for (const fmt of ['markdown', 'html']) {
    const text = renderReport(report, fmt)
    assert.match(text, /countOnce/)
    assert.match(text, /8000 USD/)
    assert.doesNotMatch(text, /shared-deal/)
  }
  const server = createMcpServer(ctx)
  const client = new Client({ name: 'shared', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const response = await client.callTool({
      name: 'seo_run',
      arguments: { id: 'issues.next', params, view: 'brief' },
    })
    assert.ok(!response.isError)
    const brief = JSON.parse(response.content[0].text)
    const summary = (x) =>
      x.evidence.find((e) => e.ref === '/data/commercial')?.value
    assert.deepEqual(summary(brief), summary(briefReport(report)))
    assert.equal(summary(brief).uniqueObserved, 8000)
    assert.deepEqual(summary(brief).decision, decision)
    assert.doesNotMatch(JSON.stringify(brief), /shared-deal/)
  } finally {
    await client.close()
    await server.close()
  }
})
test('guided CRM review asks before using even one page of shared evidence and preserves the unweighted baseline on decline', async (t) => {
  const { ctx, params } = await fixture(t, true)
  for (const permission of ['', 'yes']) {
    const answers = ['4', params.commercial.snapshot, permission]
    const result = await today(params.project, ctx, async () => answers.shift())
    assert.equal(answers.length, 0)
    if (!permission) assert.equal(result.data.commercial, undefined)
    else {
      assert.equal(result.data.commercial.applied, false)
      assert.equal(result.data.commercial.uniqueObserved, 8000)
    }
  }
})
