import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

const owner = 'ours.example'
const rivals = ['a.example', 'b.example']
const day = '2025-08-30'
const keyword = 'dataset,observed_on,market,keyword,url,position'
const link =
  'dataset,observed_on,source,target,anchor,rel,relevance,reviewed_on,review_note'
const rank = (set, key, host, n = 1) =>
  `${set},${day},US desktop,${key},https://${host}/,${n}`
const ref = (set, host, target, review = ',,', path = 'page') =>
  `${set},${day},https://${host}/${path},https://${target}/,Name,follow,${review}`
const run = (rows, extra = {}) => {
  const links = rows[0] === link
  return runReport(
    links ? 'links.gap' : 'keywords.competitor-only',
    {
      ...(links ? { target: owner } : { domain: owner }),
      competitors: rivals,
      supplied: { csv: rows.join('\n') },
      ...extra,
    },
    {
      now: new Date('2025-09-01'),
      env: {},
      fetch: async () => assert.fail('paid dispatch'),
    },
  )
}
const left = [
  rank('Left', 'home', owner),
  rank('Left', 'Horse   Box', rivals[0], 4),
  rank('Left', 'horse box', rivals[0], 3),
]
const right = [
  rank('Right', 'home', owner),
  rank('Right', 'Horse box', rivals[0], 4),
  rank('Right', 'Horse box', rivals[1], 2),
]
test('unobserved competitors withhold ratios without erasing exact intersections. An empty union has no percentage', async () => {
  const partial = await run([keyword, ...left, ...right])
  assert.equal(partial.coverage.status, 'partial')
  assert.equal(partial.data.overlaps[0].intersection, 1)
  assert.equal(partial.data.overlaps[0].jaccard, null)
  assert.deepEqual(partial.data.sources[0].missingCompetitors, ['b.example'])
  assert.equal(partial.data.rows[0].key, 'horse box')
  assert.equal(partial.data.rows[0].position, 2)
  assert.equal(partial.data.rows[0].record, 6)
  const empty = await run([
    keyword,
    ...left,
    rank('Left', 'home', rivals[1]),
    rank('Left', 'horse box', owner),
    ...right,
    rank('Right', 'horse box', owner),
  ])
  assert.equal(empty.data.summary.candidates, 0)
  assert.equal(empty.data.overlaps[0].union, 0)
  assert.equal(empty.data.overlaps[0].jaccard, null)
  assert.equal(empty.data.sources[0].unionShare, null)
})
test('rank lists apply the top 100 before vetoes, including owner evidence below the other cutoff. Ties keep stable lexical order', async () => {
  const rows = ['L', 'R'].flatMap((d) => [
    rank(d, 'control', owner),
    rank(d, 'control', rivals[1]),
    ...Array.from({ length: 101 }, (_, i) =>
      rank(d, `term ${String(100 - i).padStart(3, '0')}`, rivals[0], 2),
    ),
  ])
  const first = await run(
    [keyword, ...rows, rank('R', 'term 000', owner, 800)],
    { limit: 2 },
  )
  assert.equal(first.data.sources[0].eligible, 101)
  assert.equal(first.data.summary.unionSize, 101)
  assert.equal(first.data.summary.contradictions, 1)
  assert.equal(first.data.summary.candidates, 100)
  assert.equal(first.data.overlaps[0].intersection, 99)
  assert.equal(first.data.conflicts[0].ownerEvidence[0].record, 207)
  assert.deepEqual(
    first.data.rows.map((r) => r.key),
    ['term 001', 'term 002'],
  )
  assert.equal(first.coverage.status, 'partial')
})
test('per-dataset competitor threshold uses unique hosts and duplicate pages cannot outrank wider evidence', async () => {
  const sample = [
    link,
    ref('L', 'control.example', owner),
    ref('L', 'a.example', 'a.example'),
    ref('L', 'peer.example', rivals[0]),
    ref('L', 'www.peer.example', rivals[0]),
    ref('L', 'multi.example', rivals[0]),
    ref('L', 'multi.example', rivals[1]),
    ref('R', 'control.example', owner),
    ref('R', 'peer.example', rivals[1]),
    ref('R', 'multi.example', rivals[0]),
    ref('R', 'multi.example', rivals[1]),
  ]
  const { data } = await run(sample, { minCompetitors: 2 })
  assert.deepEqual(
    data.rows.map((x) => x.key),
    ['multi.example'],
  )
  assert.equal(data.sources[0].excluded, 1)
  assert.equal(data.summary.unreviewed, 1)
  assert.equal(data.overlaps[0].jaccard, 1)
  assert.deepEqual(data.rows[0].datasets, ['L', 'R'])
})
test('relevance labels remain traceable and conflicts or uncertain fits cannot count as relevant', async () => {
  const check = (label) => `${label},2025-09-01,Product fit check`
  const records = [
    link,
    ref('L', 'control.example', owner),
    ref('L', 'disagree.example', rivals[0], check('relevant')),
    ref('L', 'unsure.example', rivals[1], check('uncertain')),
    ref('R', 'control.example', owner),
    ref('R', 'disagree.example', rivals[1], check('irrelevant')),
    ref('R', 'noreview.example', rivals[0]),
  ]
  const { data } = await run(records)
  assert.equal(data.summary.relevant, 0)
  assert.equal(data.summary.reviewed, 1)
  assert.equal(data.summary.uncertain, 1)
  assert.equal(data.summary.disputed, 1)
  assert.equal(data.summary.unreviewed, 1)
  assert.equal(data.rows[0].relevance, 'disputed')
  assert.deepEqual(data.rows[0].disputedRecords, [2, 5])
  assert.equal(data.rows[0].reviewNote, null)
  assert.equal(
    data.rows.find((r) => r.key === 'unsure.example').reviewRecord,
    3,
  )
  for (const value of [
    'relevant,2025-08-01,too early',
    'relevant,2025-09-02,later',
    'yes,2025-09-01,not a label',
    'relevant,,missing date',
    'relevant,2025-09-01,',
  ]) {
    await assert.rejects(
      run([...records, ref('L', 'one.example', rivals[1], value)]),
      /review_note/,
    )
  }
})
test('scope checks reject extra domains, future dates, malformed ranks and paid options. Headers and escaped keywords parse locally', async () => {
  const rows = [keyword, ...right]
  for (const extra of [
    rank('Right', 'other', 'x.example'),
    rank('Right', 'bad', owner, '3.5'),
    rank('Right', 'test', owner).replace(day, '2025-02-30'),
    rank('Right', 'test', owner).replace(day, '2026-01-02'),
  ])
    await assert.rejects(run([...rows, extra]), { code: 'INVALID_INPUT' })
  for (const opts of [
    { allowPaid: true },
    { dryRun: true },
    { languageCode: 'en' },
    { locationCode: 2840 },
  ])
    await assert.rejects(run(rows, opts), { code: 'INVALID_INPUT' })
  const tsv = await run(
    [keyword, ...right, rank('Right', 'fast, safe', rivals[0])].map((x) =>
      x.replaceAll(',', '\t').replace('fast\t safe', 'fast, safe'),
    ),
  )
  assert.equal(tsv.data.summary.datasets, 1)
  assert.deepEqual(tsv.data.overlaps, [])
  assert.equal(tsv.data.rows[1].key, 'fast, safe')
})

test('review conflicts outside a top list survive, while an owner observation always wins', async () => {
  const checked = 'relevant,2025-08-31,Discusses a comparable service'
  const other = 'irrelevant,2025-08-31,Wrong audience'
  const data = [
    link,
    ref('L', 'control.example', owner),
    ref('L', 'review.example', rivals[0], checked),
    ref('L', 'review.example', rivals[1]),
    ref('R', 'control.example', owner),
    ref('R', 'review.example', rivals[0], other),
    ref('R', 'else.example', rivals[1]),
  ]
  const { data: r } = await run(data, { minCompetitors: 2 })
  assert.deepEqual(r.rows[0].datasets, ['L'])
  assert.equal(r.rows[0].relevance, 'disputed')
  assert.deepEqual(r.rows[0].disputedRecords, [2, 5])
  const { data: veto } = await run(
    [...data, ref('R', 'review.example', owner)],
    { minCompetitors: 2 },
  )
  assert.equal(veto.rows.length, 0)
  assert.equal(veto.conflicts[0].candidateRecord, 2)
  assert.deepEqual(veto.conflicts[0].ownerEvidence, [
    { dataset: 'R', record: 7 },
  ])
})
