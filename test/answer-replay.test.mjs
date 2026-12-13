import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

test('offline answer benchmark keeps a reproducible draw across stores and rejects false certainty after missing observations', async () => {
  const script = fileURLToPath(
    new URL('../scripts/benchmark/answer-review.mjs', import.meta.url),
  )
  async function replay() {
    const { stdout } = await promisify(execFile)(process.execPath, [script], {
      env: { GWG_SEO_TELEMETRY: '0', TMPDIR: tmpdir() },
      timeout: 30000,
    })
    return JSON.parse(stdout)
  }
  const run = await replay()
  assert.deepEqual(await replay(), run)
  assert.equal(run.outboundRequests, 0)
  const { complete, partial } = run
  for (const [scenario, included, hits, varying, sources, citations, rate] of [
    [complete, 120, 64, 24, 120, 60, 0.5],
    [partial, 108, 56, 20, 104, 56, null],
  ]) {
    assert.equal(scenario.included, included)
    assert.equal(scenario.mentions, hits)
    assert.equal(scenario.groupsWithVaryingMentions, varying)
    assert.equal(scenario.citationAnswers, sources)
    assert.equal(scenario.brandCitations, citations)
    assert.equal(scenario.citationRate, rate)
    assert.deepEqual(scenario.citedUrls, [
      'https://northquay.example/guide',
      'https://redpeak.example/guide',
    ])
    assert.equal(scenario.fixtureReview.mentionMatches, 20)
    assert.equal(
      scenario.fixtureReview.citationMatches +
        scenario.fixtureReview.citationUnmeasured,
      20,
    )
    assert.deepEqual(scenario.fixtureReview.reversedCsv, {
      compared: 19,
      disagreements: 1,
      abstained: 1,
    })
  }
})
