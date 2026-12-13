import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  analyzeSerpOverlap,
  clusterBySerp,
  encoded,
  runReport,
} from '../dist/index.js'

const id = 'keywords.serp-clusters'
const offline = { env: {}, fetch: assert.fail }
const term = (keyword, urls) => ({ keyword, urls })
const lamps = ['blue', 'green'].map((color) =>
  term(
    `${color} lamps`,
    ['one', 'two', 'three'].map(
      (host) => `https://${host}.example/product?item=${color}`,
    ),
  ),
)

test('SERP pairs distinguish product parameters from exact matches while retaining the path default', async () => {
  const baseline = structuredClone(lamps)
  const analysis = analyzeSerpOverlap(lamps)
  assert.deepEqual(analysis.pairs, [
    {
      left: 'blue lamps',
      right: 'green lamps',
      pathShared: 3,
      exactShared: 0,
      pathOnly: 3,
      qualifies: true,
      pathPositions: [
        [1, 1],
        [2, 2],
        [3, 3],
      ],
      exactPositions: [],
    },
  ])
  assert.equal(analysis.match, 'path')
  assert.deepEqual(analysis.clusters, clusterBySerp(lamps).clusters)
  assert.match(analysis.warnings.join(' '), /Path-only/)
  const strict = analyzeSerpOverlap(lamps, 3, 'exact')
  assert.deepEqual(strict.clusters, [])
  assert.deepEqual(strict.unclustered, ['blue lamps', 'green lamps'])
  assert.equal(strict.pairs[0].qualifies, false)
  assert.deepEqual(lamps, baseline)
  for (const result of [analysis, strict]) {
    const report = await runReport(
      id,
      { rankings: lamps, match: result.match },
      offline,
    )
    assert.equal(report.data.costUsd, 0)
    assert.equal(report.data.provider, 'supplied')
    for (const key of Object.keys(result))
      assert.deepEqual(report.data[key], result[key])
    assert.ok(report.coverage.reasons.includes(result.warnings[0]))
  }
})

test('SERP exact matching preserves scheme, www, non-default port, slash and ordered query but drops fragments', () => {
  const url = 'https://shop.example/product?color=green&count=1'
  const variants = [
    url.replace('https', 'http'),
    url.replace('shop', 'www.shop'),
    url.replace('example', 'example:8443'),
    url.replace('product', 'product/'),
    url.replace('color=green&count=1', 'count=1&color=green'),
    `${url}&utm_campaign=x`,
  ]
  const compare = (other) =>
    analyzeSerpOverlap([term('a', [url]), term('b', [other])], 1, 'exact')
      .pairs[0]
  for (const other of variants) {
    const p = compare(other)
    assert.deepEqual(
      [p.pathShared, p.exactShared, p.pathOnly, p.qualifies],
      [1, 0, 1, false],
      other,
    )
  }
  assert.equal(
    compare(`${url.replace('shop.example', 'SHOP.EXAMPLE:443')}#reviews`)
      .qualifies,
    true,
  )
  assert.equal(compare(url.replace('product', 'Product')).pathShared, 0)
})

test('SERP evidence counts distinct result keys and finds later exact variants even when path representatives differ', () => {
  const [one, two, three] = lamps[0].urls
  const [other] = lamps[1].urls
  const rows = [
    term('a', [one, one, two, other, three]),
    term('b', [other, one, other, three]),
  ]
  const {
    pairs: [p],
    clusters,
  } = analyzeSerpOverlap(rows, 3, 'exact')
  assert.deepEqual(
    [p.pathShared, p.exactShared, p.pathOnly, p.qualifies],
    [2, 3, 0, true],
  )
  assert.deepEqual(p.pathPositions, [
    [1, 1],
    [5, 4],
  ])
  assert.deepEqual(p.exactPositions, [
    [1, 2],
    [4, 1],
    [5, 4],
  ])
  assert.equal(clusters[0].sharedUrls.length, 3)
  assert.equal(analyzeSerpOverlap(rows, 3).clusters.length, 0)
  const tied = analyzeSerpOverlap(
    [term('a', [one, other, two]), term('b', [one, other, lamps[1].urls[1]])],
    2,
  )
  assert.deepEqual(
    [
      tied.pairs[0].pathShared,
      tied.pairs[0].exactShared,
      tied.pairs[0].pathOnly,
    ],
    [2, 2, 1],
  )
  assert.match(tied.warnings.join(' '), /Path-only/)
})

test('SERP membership follows primary links and retains contrary evidence between members', () => {
  const [a, b] = lamps[0].urls
  const data = analyzeSerpOverlap(
    [term('left', [a]), term('right', [b]), term('bridge', [a, b])],
    1,
    'exact',
  )
  assert.equal(data.clusters[0].primary, 'bridge')
  assert.equal(data.clusters[0].keywords.length, 3)
  assert.deepEqual(
    data.pairs.map((p) => p.qualifies),
    [false, true, true],
  )
})

test('SERP validation rejects credentials, duplicate terms, malformed rankings and invalid thresholds before dispatch', async () => {
  for (const urls of [
    [],
    Array(11).fill('https://shop.example/'),
    ['https://user:secret@shop.example/'],
    ['https://@shop.example/'],
    ['https:///' + 'shop.example/'],
    [`https://shop.example/${'東'.repeat(250)}`],
    ['ftp://shop.example/'],
    ['invalid'],
    [1],
    [`https://shop.example/${'a'.repeat(2048)}`],
  ]) {
    const rankings = [lamps[0], term('different', urls)]
    assert.throws(() => analyzeSerpOverlap(rankings))
    await assert.rejects(
      runReport(id, { rankings, dryRun: true }, offline),
      (e) => e.code === 'INVALID_INPUT' && !e.message.includes('secret'),
    )
  }
  for (const rows of [
    [lamps[0]],
    [lamps[0], { ...lamps[1], keyword: ' BLUE   LAMPS ' }],
    Array(31).fill(lamps[1]),
    [lamps[0], term('x'.repeat(81), lamps[1].urls)],
    [lamps[0], { ...lamps[1], count: 1 }],
  ]) {
    assert.throws(() => analyzeSerpOverlap(rows))
  }
  for (const threshold of [0, -1, 11, 1.5, '1'])
    assert.throws(() => analyzeSerpOverlap(lamps, threshold))
  assert.throws(() => analyzeSerpOverlap(lamps, 1, 'similar'))
})

test('SERP partial batches retain previous pairs and disclosed charges after malformed paid results', async () => {
  let calls = 0
  const replies = [
    lamps[0].urls,
    lamps[1].urls,
    ['https://secret@shop.example/'],
  ]
  const ctx = {
    env: { DATAFORSEO_LOGIN: 'fake', DATAFORSEO_PASSWORD: 'fake' },
    fetch: async () => {
      const items = replies[calls++].map((url, i) => ({
        type: 'organic',
        rank_group: i + 1,
        url,
      }))
      return Response.json({
        status_code: 20000,
        tasks: [{ status_code: 20000, cost: 0.003, result: [{ items }] }],
      })
    },
  }
  const options = {
    keywords: ['blue', 'green', 'invalid', 'last'],
    match: 'exact',
  }
  await assert.rejects(runReport(id, options, ctx), {
    code: 'PAID_CONFIRMATION',
  })
  assert.equal(
    (await runReport(id, { ...options, dryRun: true }, ctx)).data.dryRun,
    true,
  )
  assert.equal(calls, 0)
  const report = await runReport(id, { ...options, allowPaid: true }, ctx)
  assert.equal(calls, 3)
  assert.equal(report.data.costUsd, 0.009)
  assert.equal(report.data.failures[0].costUsd, 0.003)
  assert.deepEqual(report.data.skipped, ['last'])
  assert.equal(report.data.pairs.length, 1)
  assert.equal(report.data.pairs[0].qualifies, false)
  assert.doesNotMatch(JSON.stringify(report), /secret/)
})

test('SERP samples with too few usable responses retain costs and withhold comparison', async () => {
  let calls = 0
  const ctx = {
    env: { DATAFORSEO_LOGIN: 'fixture', DATAFORSEO_PASSWORD: 'fixture' },
    fetch: async () => {
      const items = [{ type: 'organic', rank_group: 1, url: lamps[0].urls[0] }]
      if (calls++ === 1)
        items.splice(
          0,
          1,
          { type: 'organic', rank_group: 11, url: lamps[1].urls[0] },
          {
            type: 'organic',
            rank_group: 1,
            url: `https://shop.example/${'x'.repeat(2048)}`,
          },
        )
      return Response.json({
        status_code: 20000,
        tasks: [{ status_code: 20000, cost: 0.002, result: [{ items }] }],
      })
    },
  }
  const report = await runReport(
    id,
    { keywords: ['blue', 'green'], match: 'exact', allowPaid: true },
    ctx,
  )
  assert.equal(report.coverage.status, 'unavailable')
  assert.equal(report.data.costUsd, 0.004)
  assert.deepEqual(report.data.pairs, [])
  assert.deepEqual(report.data.noResults, ['green'])
  assert.match(report.coverage.reasons.join(' '), /2 result.*omitted/)
  assert.match(report.coverage.reasons.join(' '), /Fewer distinct results/)
})

test('SERP overlap retains 435 pair decisions at maximum keyword and URL lengths inside the report limit', async () => {
  const urls = Array.from({ length: 10 }, (_, i) =>
    `https://shop.example/${i}/`.padEnd(2048, 'x'),
  )
  const rankings = Array.from({ length: 30 }, (_, i) =>
    term(String(i).padEnd(80, '東'), urls),
  )
  const r = await runReport(
    id,
    { rankings, threshold: 10, match: 'exact' },
    offline,
  )
  assert.equal(r.data.pairs.length, 435)
  assert.ok(
    r.data.pairs.every(
      (p) =>
        p.pathPositions.length === 10 &&
        p.exactPositions.length === 10 &&
        p.qualifies,
    ),
  )
  assert.ok(Buffer.byteLength(encoded(r)) < 2_000_000)
})
