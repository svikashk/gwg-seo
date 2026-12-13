import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildTopics,
  clusterKeywordList,
} from '../dist/reports/deep-search-topics.js'

test('keyword list retains all fourteen members and the observed zero beyond the Search Console preview', () => {
  const rows = Array.from({ length: 14 }, (_, i) => ({
    query: `best accounting software for local small business group ${i + 1}`,
    volume: i === 0 ? 0 : 10,
  }))
  const result = clusterKeywordList(rows)
  assert.equal(result.summary.volume, 130)
  assert.equal(result.clusters.length, 1)
  const [group] = result.clusters
  assert.equal(group.volume, 130)
  assert.equal(group.queryCount, 14)
  assert.equal(group.members.length, 14)
  assert.deepEqual(group.members.at(-1), rows[0])
  assert.deepEqual(
    new Map(group.members.map((x) => [x.query, x.volume])),
    new Map(rows.map((x) => [x.query, x.volume])),
  )
  const gsc = buildTopics(
    rows.map(({ query, volume }) => ({
      query,
      impressions: volume,
      clicks: 0,
      ctr: 0,
      position: 7,
    })),
    { similarity: 0.3, maxQueries: 5000, minImpressions: 0 },
  )
  assert.equal(gsc.topics.length, 1)
  assert.equal(gsc.topics[0].queryCount, 14)
  assert.equal(gsc.topics[0].topQueries.length, 10)
  assert.equal(gsc.topics[0].impressions, 130)
})

test('keyword groups keep missing volumes unknown, count measured zeros and retain rows without usable terms', () => {
  const rows = [
    { query: 'silver lamp', volume: 10 },
    { query: 'silver lamps', volume: null },
    { query: 'the and of', volume: 0 },
  ]
  const { summary, clusters } = clusterKeywordList(rows)
  assert.deepEqual(summary, {
    inputRows: 3,
    uniqueQueries: 3,
    duplicates: 0,
    knownVolume: 10,
    missingVolume: 1,
    volume: null,
    withoutTerms: 1,
  })
  assert.deepEqual(clusters, [
    {
      id: 'k1',
      label: 'silver lamp',
      volume: null,
      knownVolume: 10,
      missingVolume: 1,
      withoutTerms: false,
      members: rows.slice(0, 2),
      queryCount: 2,
    },
    {
      id: 'k2',
      label: 'the and of',
      volume: 0,
      knownVolume: 0,
      missingVolume: 0,
      withoutTerms: true,
      members: [rows[2]],
      queryCount: 1,
    },
  ])
  const blank = clusterKeywordList([{ query: 'x' }, { query: '!!!' }])
  assert.equal(blank.summary.knownVolume, 0)
  assert.equal(blank.summary.volume, null)
  assert.equal(blank.summary.missingVolume, 2)
  assert.ok(
    blank.clusters.every(
      (c) =>
        c.volume === null &&
        c.members.length === 1 &&
        c.members[0].volume === null &&
        c.withoutTerms,
    ),
  )
})

test('normalized duplicate keywords count once, resolve a blank and identify conflicting source rows', () => {
  const rows = [
    { query: '  CAFÉ   chair  ' },
    { query: 'cafe\u0301 CHAIR', volume: 20 },
    { query: 'café chair', volume: 20 },
    { query: 'cafe chair', volume: 1 },
  ]
  const result = clusterKeywordList(rows)
  assert.deepEqual(result, clusterKeywordList([...rows].reverse()))
  assert.deepEqual(result.summary, {
    inputRows: 4,
    uniqueQueries: 2,
    duplicates: 2,
    knownVolume: 21,
    missingVolume: 0,
    volume: 21,
    withoutTerms: 0,
  })
  assert.deepEqual(
    result.clusters.flatMap((c) => c.members),
    [
      { query: 'café chair', volume: 20 },
      { query: 'cafe chair', volume: 1 },
    ],
  )
  assert.deepEqual(
    clusterKeywordList([{ query: 'tea' }, { query: 'Tea', volume: 0 }]).summary
      .volume,
    0,
  )
  assert.throws(
    () => clusterKeywordList([...rows, { query: 'Café chair', volume: 0 }]),
    (error) =>
      error.code === 'INVALID_INPUT' &&
      /Rows 2 and 5/.test(error.message) &&
      !/chair/i.test(error.message),
  )
})

test('keyword grouping is deterministic across row order and uses the selected similarity', () => {
  const rows = [
    { query: 'crm setup' },
    { query: 'crm integration' },
    { query: 'email software' },
  ]
  const balanced = clusterKeywordList(rows)
  assert.deepEqual(balanced, clusterKeywordList([...rows].reverse()))
  assert.equal(balanced.clusters.length, 2)
  assert.equal(clusterKeywordList(rows, 0.95).clusters.length, 3)
  assert.equal(clusterKeywordList(rows, 0.1).clusters.length, 2)
  const long = 'desk'.repeat(500)
  assert.equal(
    clusterKeywordList([{ query: long }]).clusters[0].members[0].query,
    long,
  )
})

test('keyword lists reject bad volumes, empty terms, overflow and values outside the input bounds', () => {
  const row = { query: 'tea' }
  for (const volume of [
    '0',
    '',
    false,
    NaN,
    Infinity,
    -1,
    0.01,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.throws(() => clusterKeywordList([{ ...row, volume }]), {
      code: 'INVALID_INPUT',
      message: /Row 1/,
    })
  for (const item of [
    null,
    {},
    'tea',
    { query: '' },
    { query: '   ' },
    { query: 'x'.repeat(2001) },
    { query: 'abc\u0000xyz' },
    { query: '\ud801' },
  ])
    assert.throws(() => clusterKeywordList([row, item]), {
      code: 'INVALID_INPUT',
      message: /Row 2/,
    })
  for (const value of [null, 0, 0.09, 0.951, '0.3', NaN, Infinity])
    assert.throws(() => clusterKeywordList([row], value), {
      code: 'INVALID_INPUT',
      message: /similarity/,
    })
  for (const rows of [null, {}, [], Array(5001).fill(row)])
    assert.throws(() => clusterKeywordList(rows), {
      code: 'INVALID_INPUT',
      message: /5,000/,
    })
  assert.throws(
    () =>
      clusterKeywordList([
        { query: 'tea', volume: Number.MAX_SAFE_INTEGER },
        { query: 'coffee', volume: 1 },
      ]),
    /sum/,
  )
})

test('the 5,000-row keyword boundary keeps each unique query exactly once', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    query: `tea ${'!'.repeat(i % 100)} ${'?'.repeat(Math.floor(i / 100))} cups`,
    volume: i % 3,
  }))
  const result = clusterKeywordList(rows)
  const members = result.clusters.flatMap((c) => c.members)
  assert.equal(result.summary.inputRows, 5000)
  assert.equal(result.summary.uniqueQueries, 5000)
  assert.equal(result.summary.volume, 4999)
  assert.equal(members.length, 5000)
  assert.equal(new Set(members.map((m) => m.query)).size, 5000)
})
