import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { briefReport, LocalStore, runReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const id = 'ai.citations'
const domain = 'store.example'
const targetPage = 'https://store.example/item?id=1'
const prompt = `Does ${targetPage} suit a small team?`
const params = {
  domain,
  snapshots: ['snapshot-later', 'snapshot-first'],
  targetPage,
}
const privateValues = /[?&]id=[12]|private-ref|private-anchor/

function snapshot(day) {
  const url = `https://store.example/item?id=${day}`
  return {
    schemaVersion: 1,
    id: 'ai.prompt-run',
    generatedAt: `2026-12-0${day}T12:00:00Z`,
    coverage: { status: 'complete', reasons: [] },
    findings: [],
    data: {
      brand: { name: 'Acme', domain },
      competitors: [],
      providers: ['perplexity'],
      mode: 'search',
      samples: 1,
      promptSetKey: 'products',
      prompts: [{ text: prompt, generated: false }],
      failures: [],
      answers: [
        {
          prompt,
          provider: 'perplexity',
          model: 'fixture',
          sample: 1,
          mode: 'search',
          searchObserved: true,
          brand: { mentioned: true, cited: true },
          competitors: {},
          citations: [url],
          citedDomains: [domain],
          excerpt: 'Acme',
          evidence: {
            generatedUrls: [],
            retrievedSources: [],
            citedSources: [{ url, spans: 1 }],
            verifiedCitations: [
              { url, finalUrl: url, status: 200, matchesPage: true },
            ],
          },
        },
      ],
    },
  }
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-target-page-'))
  const store = new LocalStore(root)
  let requests = 0
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    assert.equal(requests, 0)
  })
  await store.write('snapshot-first', snapshot(1))
  await store.write('snapshot-later', snapshot(2))
  return {
    store,
    env: {},
    fetch: async () => {
      requests++
      throw Error('offline')
    },
  }
}

test('CLI and local MCP distinguish a lost product citation from a flat path in full and brief views', async (t) => {
  const ctx = await fixture(t)
  const server = createMcpServer(ctx)
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  t.after(() => client.close())

  const report = await runReport(id, params, ctx)
  const { pages, targetVerification } = report.data
  assert.equal(pages.length, 1)
  assert.equal(pages[0].matchScope, 'host-path-group')
  assert.equal(pages[0].ambiguousQuery, true)
  assert.equal(pages[0].pathTrend, 'flat')
  assert.equal(pages[0].trend, 'unknown')
  assert.equal(pages[0].verifiedAnswers, 2)
  assert.equal(targetVerification.rule, 'http-address-v1')
  assert.equal(targetVerification.trend, 'lost')
  assert.deepEqual(
    targetVerification.perRun.map(
      ({ expected, matched, other, unresolved }) => [
        expected,
        matched,
        other,
        unresolved,
      ],
    ),
    [
      [1, 1, 0, 0],
      [1, 0, 1, 0],
    ],
  )
  const brief = briefReport(report)
  const at = (ref) => brief.evidence.find((x) => x.ref === ref)?.value
  assert.equal(at('/data/targetVerification/trend'), 'lost')
  for (const [i, row] of targetVerification.perRun.entries())
    assert.deepEqual(at(`/data/targetVerification/perRun/${i}`), row)
  assert.equal(at('/data/pages/0')?.trend, 'unknown')

  for (const view of ['full', 'brief']) {
    const cli = spawnSync(
      process.execPath,
      ['dist/cli.js', 'reports', 'run', id, '--params-stdin', '--view', view],
      {
        input: JSON.stringify(params),
        encoding: 'utf8',
        env: { GWG_SEO_HOME: ctx.store.root, GWG_SEO_TELEMETRY: '0' },
      },
    )
    assert.doesNotMatch(cli.stdout + cli.stderr, privateValues)
    assert.equal(cli.status, 0, cli.stderr)
    const mcp = await client.callTool({
      name: 'seo_run',
      arguments: { id, params, view },
    })
    assert.doesNotMatch(JSON.stringify(mcp), privateValues)
    assert.ok(!mcp.isError)
    const expected = JSON.parse(
      JSON.stringify(view === 'brief' ? brief : report),
    )
    for (const actual of [
      JSON.parse(cli.stdout),
      JSON.parse(mcp.content[0].text),
    ]) {
      assert.deepEqual(actual, {
        ...expected,
        generatedAt: actual.generatedAt,
      })
    }
  }
  assert.deepEqual(await ctx.store.read('snapshot-later'), snapshot(2))
})

test('saved citation targets use the final address and leave an unchecked redirect unresolved', async (t) => {
  const ctx = await fixture(t)
  const later = snapshot(2)
  const evidence = later.data.answers[0].evidence
  const redirect = 'https://store.example/go?ref=private-ref'
  later.data.answers[0].citations = [redirect]
  evidence.citedSources = [{ url: redirect, spans: 2 }]
  evidence.verifiedCitations = [
    { url: redirect, finalUrl: targetPage, status: 200, matchesPage: false },
  ]
  const check = async () => {
    await ctx.store.write('snapshot-later', later)
    const report = await runReport(
      id,
      { ...params, targetPage: `${targetPage}#private-anchor` },
      ctx,
    )
    assert.doesNotMatch(JSON.stringify(report), privateValues)
    return report.data.targetVerification
  }
  const resolved = await check()
  assert.equal(resolved.trend, 'flat')
  assert.equal(resolved.perRun[1].matched, 1)
  evidence.verifiedCitations = null
  const unchecked = await check()
  assert.equal(unchecked.trend, 'unknown')
  assert.equal(unchecked.perRun[1].unresolved, 1)
  assert.equal(unchecked.perRun[1].other, 0)
})
