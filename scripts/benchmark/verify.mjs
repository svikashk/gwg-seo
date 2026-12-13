/** Independent invariants for the published fixture, plus a strict regression gate. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const file =
  process.argv[2] ??
  resolve(import.meta.dirname, '../../docs/benchmark-results.json')
const recorded = JSON.parse(await readFile(file, 'utf8'))
assert.equal(recorded.providerCostUsd, 0)
const candidate = recorded.engines.find(
  (engine) => engine.label === 'candidate',
)
assert(candidate)
for (const engine of recorded.engines) {
  const { T1, T4, T5, T11, T12 } = engine
  assert.match(engine.digest, /^[a-f0-9]{64}$/)
  assert.equal(T1.expectedPages, 300)
  assert.equal(T1.crawled, 300)
  assert.equal(T1.sitemapSeeds, 300)
  assert.equal(T1.templatePages, 200)
  assert.equal(
    T1.rendered,
    10,
    'Install Playwright and matching Chromium before accepting the rendering result.',
  )
  assert.equal(T1.runs.length, 12)
  assert(T1.runs.every((run) => run.failures === 0))
  assert.equal(Object.keys(T1.byCode).length, 13)
  assert.equal(T1.tp + T1.fn, 40)
  for (const field of ['tp', 'fp', 'fn'])
    assert.equal(
      T1[field],
      Object.values(T1.byCode).reduce((sum, m) => sum + m[field], 0),
    )
  assert.equal(T4.origins, 20)
  assert.equal(T4.decisions, 360)
  assert.equal(T4.blocked.tp + T4.blocked.fn, 120)
  assert.equal(T4.allowedButDenied, 48)
  assert.equal(Object.keys(T4.byAgent).length, 6)
  assert.equal(T5.parsed, 10000)
  assert.equal(T5.tp + T5.fn, 500)
  assert.equal(
    T5.tp + T5.fp,
    T5.found.reduce((sum, record) => sum + record.hits, 0),
  )
  assert.equal(T11.pages, 30)
  assert.equal(T11.checked, 68)
  assert.equal(T11.tp + T11.fn, 10)
  assert.equal(T12.processMs.length, 5)
  assert.equal(T12.medianMs, [...T12.processMs].sort((a, b) => a - b)[2])
  assert.equal(T12.accountRequired, false)
}
for (const id of ['T1', 'T5', 'T11']) {
  assert.equal(candidate[id].fp, 0, `${id}: unexpected positives`)
  assert.equal(candidate[id].fn, 0, `${id}: missed test cases`)
}
assert.equal(candidate.T4.correct, 360)
assert.equal(candidate.T4.llmsRight, 20)
assert(candidate.T12.processMs.every((ms) => ms >= 0 && ms < 300000))
console.log('Recorded fixture counts and candidate regression checks passed.')
