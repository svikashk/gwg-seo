import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { describeReport, runReport } from '../dist/index.js'
import { access } from '../scripts/benchmark/run.mjs'
import { verify } from '../scripts/benchmark/verify.mjs'

const archive = JSON.parse(
  readFileSync(
    new URL('../docs/benchmark-results.json', import.meta.url),
    'utf8',
  ),
)

// Exercise the current report against the real loopback responses. Borrow
// the unrelated tasks from the frozen record solely to test the verifier.
// This test object is never saved or used as a build comparison.
async function testRecord() {
  let reports = 0
  const candidate = await access({
    label: 'candidate',
    canCompareHttp:
      !!describeReport('site.bot-access').inputSchema.properties.responseSample,
    run(id, input) {
      if (id === 'site.bot-access') {
        reports++
        assert.equal(input.responseSample.source, 'fixture')
        assert.equal(input.responseSample.rows.length, 18)
        for (const row of input.responseSample.rows) {
          assert.deepEqual(Object.keys(row).sort(), [
            'agent',
            'observedAt',
            'status',
            'url',
          ])
          assert.equal(new URL(row.url).origin, new URL(input.url).origin)
        }
      }
      return runReport(id, input, {
        env: {},
        now: new Date(archive.fixtureTime),
        network: { allowPrivate: true },
        fetch: assert.fail,
      })
    },
  })
  assert.equal(reports, 20)
  const fixture = structuredClone(archive)
  fixture.evidenceVersion = 3
  fixture.engines[1].T4 = candidate
  Object.assign(fixture.engines[0].T4, {
    httpComparison: 'unsupported',
    httpAllowedButDeniedFromEngine: null,
  })
  return fixture
}
let sample
async function record() {
  sample ??= testRecord()
  return structuredClone(await sample)
}

test('T4 HTTP classification reconciles 360 loopback probes and 48 allowed denials independently from policy', async () => {
  const result = await record()
  assert.equal(verify(result, true, true), true)
  const candidate = result.engines[1].T4
  assert.equal(candidate.httpVerdictsFromEngine, 360)
  assert.equal(candidate.httpAllowedButDeniedFromEngine, 48)
  assert.equal(
    candidate.results.reduce((n, r) => n + r.httpSummary.denied, 0),
    72,
  )
  assert.equal(
    candidate.results.reduce((n, r) => n + r.httpSummary.success, 0),
    288,
  )
  assert.equal(
    candidate.observations['0 GPTBot /'].http.allowedButDenied,
    false,
  )
  assert.equal(candidate.observations['0 GPTBot /'].http.outcome, 'denied')
  result.engines.shift()
  assert.equal(verify(result, true, true), true)
})

test('T4 HTTP verification rejects substituted status, token, source, index, path, timestamp or allowance', async () => {
  const result = await record()
  const row = result.engines[1].T4.observations['0 GPTBot /']
  for (const replacement of [
    { status: 200 },
    { agent: 'ClaudeBot' },
    { index: 1 },
    { path: '/members/open' },
    { observedAt: '2026-01-01T00:00:00Z' },
    { allowed: true },
    { outcome: 'success' },
    { allowedButDenied: true },
    { allowedButDenied: null },
  ]) {
    const original = row.http
    row.http = { ...original, ...replacement }
    assert.throws(() => verify(result, true, true), /T4/)
    row.http = original
  }
  delete row.http
  assert.throws(() => verify(result, true, true), /T4/)
})

test('T4 HTTP totals must agree across engine, agent and individual origin buckets', async () => {
  const result = await record()
  const t = result.engines[1].T4
  const summary = t.results[0].httpSummary
  for (const bucket of [t, t.byAgent.GPTBot, summary]) {
    for (const field of bucket === summary
      ? Object.keys(summary)
      : ['httpVerdictsFromEngine', 'httpAllowedButDeniedFromEngine']) {
      bucket[field]++
      assert.throws(() => verify(result, true, true), /T4/)
      bucket[field]--
    }
  }
  t.results[0].httpSource = 'log'
  assert.throws(() => verify(result, true, true), /fixture/)
})

test('T4 comparison rejects downgraded evidence and invented baseline verdicts while keeping v2 checks available', async () => {
  assert.equal(verify(archive, true), true)
  assert.throws(() => verify(archive, true, true), /evidenceVersion 3/)
  const result = await record()
  result.evidenceVersion = 2
  assert.throws(() => verify(result, true), /T4/)
  result.evidenceVersion = 3
  const baseline = result.engines[0].T4
  baseline.httpAllowedButDeniedFromEngine = 0
  assert.throws(() => verify(result, true, true), /T4/)
  baseline.httpAllowedButDeniedFromEngine = null
  baseline.observations['0 GPTBot /'].http =
    result.engines[1].T4.observations['0 GPTBot /'].http
  assert.throws(() => verify(result, true, true), /T4/)
  delete baseline.observations['0 GPTBot /'].http
  result.engines[1].T4 = structuredClone(baseline)
  assert.throws(() => verify(result, true, true), /candidate HTTP/)
})
