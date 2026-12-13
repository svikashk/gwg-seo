import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from 'csv-parse/sync'
import {
  briefReport,
  describeReport,
  renderReport,
  runReport,
} from '../dist/index.js'
import { acrossSurfaces, offline } from './offline-surfaces.mjs'

const id = 'keywords.serp-clusters'
const csv = (r) => parse(renderReport(r, 'csv'), { columns: true })
const lamps = ['blue lamps', 'green lamps', 'blue reading lamps'].map(
  (keyword, i) => ({
    keyword,
    urls: ['shop', 'lighting', 'decor'].map(
      (site, j) =>
        'https://' +
        site +
        '.example/lamps' +
        (j === 2 ? '' : '?color=' + (i === 1 ? 'green' : 'blue')),
    ),
  }),
)

test('word groups keep every keyword and measured zero across Node, CLI, local MCP and CSV', async (t) => {
  const run = await acrossSurfaces(t, await offline(t))
  const keywordList = Array.from({ length: 14 }, (_, i) => ({
    query: 'best accounting software for local small business group ' + (i + 1),
    volume: i ? 10 : 0,
  }))
  const r = await run(id, { keywordList })
  assert.equal(r.data.clusters.length, 1)
  assert.equal(r.data.summary.volume, 130)
  assert.equal(r.data.costUsd, 0)
  const rows = csv(r)
  assert.equal(rows.length, 14)
  assert.equal(
    rows.reduce((n, v) => n + Number(v.volume), 0),
    130,
  )
  assert.deepEqual(
    rows.filter((x) => x.volume === '0').map((x) => x.keyword),
    [keywordList[0].query],
  )
  assert.equal(
    rows.every((x) => x.clusterVolume === '130'),
    true,
  )
  assert.equal(
    briefReport(r).evidence.find((x) => x.ref === '/data/summary').value.volume,
    130,
  )
  const partial = await run(id, {
    keywordList: [
      ...keywordList,
      { query: '=private' },
      { query: '=PRIVATE' },
      keywordList[0],
    ],
  })
  assert.equal(partial.coverage.status, 'partial')
  assert.equal(partial.data.summary.volume, null)
  assert.equal(partial.data.summary.knownVolume, 130)
  assert.equal(partial.data.summary.missingVolume, 1)
  assert.equal(partial.data.summary.duplicates, 2)
  const unknown = csv(partial).find((x) => x.keyword === "'=private")
  assert.equal(unknown.volume, '')
  assert.equal(unknown.clusterVolume, '')
  for (const format of ['html', 'markdown'])
    assert.match(renderReport(partial, format), /wording groups only/i)
})

test('ranked URLs keep both match decisions and rank references across Node, CLI, local MCP and CSV', async (t) => {
  const run = await acrossSurfaces(t, await offline(t))
  const strict = await run(id, { rankings: lamps, match: 'exact' })
  const broad = await run(id, { rankings: lamps })
  assert.deepEqual(strict.data.unclustered, ['green lamps'])
  assert.deepEqual(broad.data.unclustered, [])
  assert.equal(strict.data.summary.differentDecisions, 2)
  assert.equal(broad.data.summary.qualifyingPairs, 3)
  assert.equal(strict.data.summary.qualifyingPairs, 1)
  assert.equal(strict.data.summary.groups, 1)
  const pairs = csv(strict)
  assert.equal(pairs.length, 3)
  const miss = pairs.find((x) => x.right === 'green lamps')
  assert.deepEqual(
    [
      miss.exactShared,
      miss.pathShared,
      miss.qualifies,
      miss.leftPrimary,
      miss.rightPrimary,
    ],
    ['1', '3', 'false', 'blue lamps', ''],
  )
  assert.deepEqual(JSON.parse(miss.exactPositions), [[3, 3]])
  assert.doesNotMatch(renderReport(strict, 'csv'), /color=|example/)
  const brief = briefReport(strict)
  for (const ref of ['match', 'threshold', 'summary', 'pairs/0'])
    assert.ok(brief.evidence.some((x) => x.ref === '/data/' + ref))
  for (const format of ['html', 'markdown'])
    assert.match(renderReport(strict, format), /exactShared/)
})

test('local clustering options are discoverable and mixed inputs cannot dispatch provider calls', async (t) => {
  const ctx = await offline(t)
  const keywordList = [{ query: 'desk', volume: 0 }]
  for (const option of ['keywordList', 'similarity', 'match', 'rankings'])
    assert.ok(JSON.stringify(describeReport(id)).includes(option))
  for (const params of [{ keywordList }, { rankings: lamps }]) {
    const { data } = await runReport(id, { ...params, dryRun: true }, ctx)
    assert.deepEqual(data.calls, [])
    assert.match(data.notes.join(' '), /no provider calls/)
  }
  for (const params of [
    { keywordList, match: 'exact' },
    { keywordList, rankings: lamps },
    { keywordList, threshold: 2 },
    { keywordList, keywords: ['one', 'two'] },
    { keywordList, locationCode: 1234 },
    { rankings: lamps, similarity: 0.3 },
    { keywords: ['one', 'two'], similarity: 0.3 },
    { keywordList: [{ query: 'test', volume: -1 }] },
  ])
    await assert.rejects(
      runReport(id, { ...params, allowPaid: true }, ctx),
      (e) => e.code === 'INVALID_INPUT',
    )
})
