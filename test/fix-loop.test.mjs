import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

test('offline fix loop tracks five declining URLs through four controlled windows, retries and regression', async () => {
  const script = fileURLToPath(
    new URL('../scripts/benchmark/fix-loop.mjs', import.meta.url),
  )
  const replay = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [script], {
      env: { GWG_SEO_TELEMETRY: '0', TMPDIR: tmpdir() },
      timeout: 30000,
    })
    return JSON.parse(stdout)
  }
  const result = await replay()
  assert.deepEqual(await replay(), result)
  assert.equal(result.outboundRequests, 0)
  assert.equal(result.baselineClicks, 2240)
  assert.equal(result.decliningPages, 5)
  assert.equal(result.repairs, 5)
  assert.equal(result.controlPages, 2)
  assert.equal(result.withheldInMissingRowPreview, 5)
  assert.deepEqual(
    result.windows.map((w) => [
      w.day,
      w.checked,
      w.observations.map((o) => o.differencePts),
    ]),
    [
      [7, '2026-08-11', [120, 40, 0, -20, -70]],
      [28, '2026-09-01', [120, 40, 0, -20, -70]],
      [56, '2026-09-29', [74.8, 5.1, -29.4, -47.1, -85.9]],
      [90, '2026-11-02', [87.7, 14.8, -21.5, -39.9, -81.9]],
    ],
  )
  for (const w of result.windows) {
    assert.equal(w.controlChangePct, 20)
    assert.equal(w.verified, 5)
    assert.equal(w.weeklyOutcomes, 5)
    assert.equal(w.learnedIssues, 5)
    assert.equal(w.duplicatesOnReplay, 0)
  }
  assert.equal(result.regression, 'audit-h1')
  assert.equal(result.learnedAfterRegression, 4)
})
