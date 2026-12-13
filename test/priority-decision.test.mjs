import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { comparePagePriorities } from '../dist/index.js'

const task = (id, score, observed, path = id) => ({
  id,
  score,
  observed,
  landingPath: '/' + path,
})

test('half bonus detects a changed first choice without changing the ordinary ranking or duplicating shared counts', () => {
  const rows = [
    task('title', 40, 1),
    task('canonical', 30, 3),
    task('return', 25, 3, 'canonical'),
  ]
  const result = comparePagePriorities(rows)
  assert.deepEqual(result.decision, {
    baseId: 'title',
    halfId: 'title',
    selectedId: 'canonical',
    status: 'changed-first',
    sensitive: true,
    moved: 2,
  })
  assert.deepEqual(
    result.ranked.map((r) => [
      r.id,
      r.halfRank,
      r.halfScore,
      r.weightedScore,
      r.countOnce,
    ]),
    [
      ['canonical', 2, 45, 60, 3],
      ['title', 1, 46.6667, 53.3333, 1],
      ['return', 3, 37.5, 50, null],
    ],
  )
  assert.equal(result.uniqueObserved, 4)
  const stable = comparePagePriorities([
    task('title', 40, 1),
    task('canonical', 30, 2),
  ])
  assert.equal(stable.decision.status, 'same-first')
  assert.equal(stable.decision.sensitive, false)
  assert.equal(stable.decision.moved, 0)
  assert.deepEqual(
    stable.ranked.map((r) => r.weightedScore),
    [60, 60],
  )
})
test('half bonus holds missing rows in place even when the first measurable page changes', () => {
  const rows = [
    task('unknown', 45, null),
    task('guide', 40, 0),
    task('gap', 35, null),
    task('paid', 30, 1200.99),
  ]
  const result = comparePagePriorities(rows, true)
  assert.deepEqual(result.decision, {
    baseId: 'unknown',
    halfId: 'unknown',
    selectedId: 'unknown',
    status: 'first-unmatched',
    sensitive: null,
    moved: 2,
  })
  assert.deepEqual(
    result.ranked.map((r) => [r.id, r.halfRank, r.rank]),
    [
      ['unknown', 1, 1],
      ['paid', 2, 2],
      ['gap', 3, 3],
      ['guide', 4, 4],
    ],
  )
  for (const sample of [
    [],
    rows.slice(0, 2),
    rows.slice(-1),
    [task('a', 5, 0), task('b', 4, 0)],
  ]) {
    const c = comparePagePriorities(sample, true)
    assert.equal(c.decision.status, 'no-comparison')
    assert.equal(c.decision.halfId, null)
    assert.equal(c.decision.sensitive, null)
    assert.ok(
      c.ranked.every((r) => r.halfRank === null && r.halfScore === null),
    )
  }
})
test('half bonus uses the whole ledger and can identify a third leader between base and standard', () => {
  const rows = [
    task('base', 100, 0),
    task('middle', 90, 5),
    ...Array.from({ length: 12 }, (_, i) => task('unknown' + i, 85 - i, null)),
    task('last', 70, 10),
  ]
  const result = comparePagePriorities(rows)
  assert.deepEqual(result.decision, {
    baseId: 'base',
    halfId: 'middle',
    selectedId: 'last',
    status: 'changed-first',
    sensitive: true,
    moved: 2,
  })
  assert.equal(result.ranked[0].baseRank, 15)
  assert.equal(result.ranked[0].halfRank, 2)
  assert.equal(result.ranked[1].halfScore, 112.5)
  assert.ok(
    result.ranked
      .slice(2, 14)
      .every((r) => r.halfRank === r.baseRank && r.baseRank === r.rank),
  )
})
test('seven offline commercial decisions preserve the ledger through paid exclusions, missing deals and conflicting measures', () => {
  const result = JSON.parse(
    execFileSync(process.execPath, ['scripts/benchmark/decision-loop.mjs'], {
      env: { GWG_SEO_TELEMETRY: '0' },
      encoding: 'utf8',
    }),
  )
  assert.equal(result.outboundRequests, 0)
  assert.equal(result.results.length, 7)
  assert.deepEqual(
    result.results.map((r) => r.decision.sensitive),
    [true, null, null, false, false, null, false],
  )
})
