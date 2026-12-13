import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { LocalStore, runReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const sample = JSON.parse(
  await readFile(
    new URL('../docs/captured-answers.json', import.meta.url),
    'utf8',
  ),
)
const prompt = sample.prompts[0]
async function context(t) {
  const folder = await mkdtemp(join(tmpdir(), 'gwg-captures-'))
  let calls = 0
  t.after(async () => {
    await rm(folder, { recursive: true, force: true })
    assert.equal(calls, 0)
  })
  return {
    env: { OPENAI_API_KEY: 'fixture' },
    fetch: async () => {
      calls++
      throw Error('offline')
    },
    folder,
    store: new LocalStore(folder),
    now: new Date('2026-02-02T00:00:00Z'),
  }
}
test('all seven manual surfaces count only supplied text and preserve unknown evidence', async (t) => {
  const ctx = await context(t)
  for (const surface of [
    'chatgpt',
    'claude',
    'gemini',
    'perplexity',
    'copilot',
    'google-ai-overview',
    'google-ai-mode',
  ]) {
    const r = await runReport(
      'ai.prompt-run',
      { ...sample, capture: { ...sample.capture, surface, kind: 'manual' } },
      ctx,
    )
    assert.equal(r.data.providers[0], `manual:${surface}`)
    assert.equal(r.data.evidenceCoverage.suppliedText, 2)
    assert.equal(r.data.answers[1].competitors.Rival.cited, null)
    assert.equal(r.data.answers[1].searchObserved, undefined)
    const { brand, competitors, queryFanOut } = r.data.samplingStats[0]
    assert.equal(brand.mentionRate, 0.5)
    assert.equal(brand.unstable, true)
    assert.equal(competitors.Rival.mentionRate, 1)
    for (const key of [
      'generatedLinkRate',
      'retrievedRate',
      'citationRate',
      'verifiedRate',
    ])
      assert.equal(competitors.Rival[key], null)
    assert.equal(queryFanOut, null)
  }
})
test('fictional observations stay labeled through local scorecard, priorities, facts and citation exclusion', async (t) => {
  const ctx = await context(t)
  const r = await runReport('ai.prompt-run', sample, ctx)
  const snapshot = await ctx.store.save(r)
  const score = await runReport(
    'ai.visibility-score',
    { snapshot, promptValues: [{ prompt, value: 80 }] },
    ctx,
  )
  const [ours, rival] = score.data.scorecard[0].entities
  assert.equal(ours.shareOfVoice, 0.333)
  assert.equal(rival.citationRate, null)
  assert.equal(score.data.capture.kind, 'fixture')
  assert.equal(score.data.commercial.opportunities[0].priorityPoints, 40)
  const gaps = await runReport('ai.competitor-gaps', { snapshot }, ctx)
  assert.equal(gaps.data.gaps.length, 1)
  assert.equal(gaps.data.gaps[0].competitors[0].cited, null)
  assert.equal(gaps.data.capture.kind, 'fixture')
  const facts = await runReport(
    'ai.fact-check',
    {
      snapshot,
      facts: [
        {
          claim: 'Acme price',
          correct: '29 USD per month',
          keywords: ['costs'],
        },
      ],
    },
    ctx,
  )
  assert.equal(facts.data.rows[0].counts.contradicted, 1)
  assert.ok(facts.coverage.reasons.some((r) => r.includes('Fictional')))
  const ledger = await runReport(
    'ai.citations',
    { domain: 'acme.example' },
    ctx,
  )
  assert.equal(ledger.coverage.status, 'unavailable')
  assert.ok(ledger.coverage.reasons.some((r) => r.includes('Excluded manual')))
})
test('manual comparisons use observation dates, reject cross-context baselines and withhold incomplete pairs', async (t) => {
  const ctx = await context(t)
  const save = async (extra = {}) =>
    ctx.store.save(
      await runReport(
        'ai.prompt-run',
        { ...sample, capture: { ...sample.capture, ...extra } },
        ctx,
      ),
    )
  const latest = await save()
  const before = await save({
    observedAt: '2026-01-05T00:00:00Z',
    answers: sample.capture.answers.map((row) => ({
      ...row,
      text: 'Rival alone.',
    })),
  })
  await save({ observedAt: '2026-01-06T00:00:00Z', kind: 'manual' })
  await save({ observedAt: '2026-01-07T00:00:00Z', context: 'other region' })
  const changedAt = '2026-01-10T12:00:00Z'
  const delta = await runReport(
    'ai.prompt-changes',
    { snapshot: latest, changedAt },
    ctx,
  )
  assert.equal(delta.data.previousSnapshot, before)
  assert.equal(delta.data.rates[0].mentionRate.delta, 0.5)
  assert.equal(delta.data.rates[0].citationRate.delta, null)
  const missing = await save({ answers: sample.capture.answers.slice(0, 1) })
  const partial = await runReport(
    'ai.prompt-changes',
    { snapshot: missing, changedAt },
    ctx,
  )
  assert.equal(partial.data.failures[0].code, 'MISSING_OBSERVATION')
  assert.equal(partial.data.rates[0].mentionRate.delta, null)
  const truncated = await save({
    answers: sample.capture.answers.map((row) => ({ ...row, complete: false })),
  })
  const empty = await runReport(
    'ai.visibility-score',
    { snapshot: truncated },
    ctx,
  )
  assert.equal(empty.coverage.status, 'unavailable')
  assert.equal(empty.data.scorecard[0].entities[0].mentionRate, null)
})
test('capture rejects paid switches, verification, future rows, duplicate slots and untyped citation claims', async (t) => {
  const ctx = await context(t)
  const row = sample.capture.answers[0]
  for (const patch of [
    { allowPaid: true },
    { verifyCitations: true },
    { estimateOnly: true },
    { providers: ['openai'] },
    { judge: { provider: 'openai' } },
    { samples: 1 },
    { prompts: ['Something else?'] },
    { capture: { ...sample.capture, observedAt: '2027-01-01T00:00:00Z' } },
    { capture: { ...sample.capture, answers: [row, row] } },
    { capture: { ...sample.capture, answers: [{ ...row, cited: true }] } },
  ]) {
    await assert.rejects(
      runReport('ai.prompt-run', { ...sample, ...patch }, ctx),
      { code: 'INVALID_INPUT' },
    )
  }
})
test('bounded JSON stdin and local MCP reproduce the offline exercise without secrets in CLI arguments', async (t) => {
  const ctx = await context(t)
  const cli = (input, extra = []) =>
    spawnSync(
      process.execPath,
      [
        'dist/cli.js',
        'reports',
        'run',
        'ai.prompt-run',
        '--params-stdin',
        ...extra,
      ],
      {
        input,
        encoding: 'utf8',
        env: { GWG_SEO_HOME: ctx.folder, GWG_SEO_TELEMETRY: '0' },
      },
    )
  const good = cli(JSON.stringify(sample), ['--save'])
  assert.equal(good.status, 0, good.stderr)
  assert.match(good.stderr, /Saved snapshot-/)
  const bad = cli('{"private text":')
  assert.notEqual(bad.status, 0)
  assert.doesNotMatch(bad.stderr, /private text/)
  assert.notEqual(cli('{}', ['--params', '{}']).status, 0)
  const server = createMcpServer(ctx)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const result = await client.callTool({
      name: 'seo_run',
      arguments: { id: 'ai.prompt-run', params: sample },
    })
    assert.ok(!result.isError)
    assert.deepEqual(
      JSON.parse(result.content[0].text).data,
      JSON.parse(good.stdout).data,
    )
  } finally {
    await client.close()
  }
})
