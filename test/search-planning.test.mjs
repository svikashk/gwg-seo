import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

const site = 'https://archive.example/'
const window = { startDate: '2025-05-08', endDate: '2025-05-14' }
const row = (keys, impressions = 100, position = 11, clicks = 2) => ({
  keys: Array.isArray(keys) ? keys : [keys],
  impressions,
  clicks,
  position,
  ctr: impressions ? clicks / impressions : 0,
})
function store(keywords = ['library pass']) {
  const saved = []
  return {
    saved,
    read: async (id) =>
      id === 'keywords-core' ? { keywords } : saved[Number(id.split('-')[1])],
    ids: async () => saved.map((_, i) => `snapshot-${i}`),
    save: async (r) => saved.push(r),
  }
}
async function read(name, sample, options = {}, local = store()) {
  const google = {
    accessToken: 'fixture',
    fetch: async (_url, init) => {
      const b = JSON.parse(init.body)
      const rows = sample(
        b.dimensions.join(','),
        b.startDate === window.startDate,
      )
      if (rows instanceof Response) return rows
      return Response.json({
        rows: rows.slice(b.startRow, b.startRow + b.rowLimit),
      })
    },
  }
  return runReport(
    `search.${name}`,
    { site, ...window, ...options },
    { env: {}, now: new Date('2025-06-01T00:00:00Z'), google, store: local },
  )
}

test('template reports preserve observed samples and never extrapolate a capped share', async () => {
  const sample = () =>
    Array.from({ length: 5 }, (_, i) =>
      row(`${site}page-${i}`, 100, 8, i === 0 ? 1 : 0),
    )
  const r = await read('template-performance', sample)
  assert.equal(r.data.templates[0].template, '/*')
  assert.equal(r.data.templates[0].zeroClickShare, 0.8)
  assert.equal(r.findings[0].code, 'weak-template')
  for (const limited of [
    await read('template-performance', sample, { maxRows: 5 }),
    await read('template-performance', () => [
      ...sample(),
      row(`${site}broken`, 0, 0, 0),
    ]),
  ]) {
    const [x] = limited.data.templates
    assert.equal(x.weak, null)
    assert.equal(x.zeroClickShare, null)
    assert.equal(x.sampleZeroClickShare, 0.8)
    assert.equal(x.worst[0].clicks, 0)
    assert.equal(limited.coverage.status, 'partial')
    assert.deepEqual(limited.findings, [])
  }
})

test('position alerts prefer comparable independent windows, require both impression floors and ignore unreadable baselines', async () => {
  const local = store()
  const run = (n, pos, opts = {}, s = local) =>
    read(
      'rank-tracking',
      () => [row(['library pass', `${site}pass`], n, pos, n ? 2 : 0)],
      { list: 'core', ...opts },
      s,
    )
  const old = { startDate: '2025-05-01', endDate: '2025-05-07', save: true }
  const overlap = { startDate: '2025-05-05', endDate: '2025-05-11', save: true }
  await run(10, 4, old)
  await run(10, 5, overlap)
  const r = await run(10, 7)
  assert.equal(r.data.previousWindow.endDate, old.endDate)
  assert.equal(r.data.overlapping, false)
  assert.equal(r.findings[0].code, 'keyword-dropped')
  assert.deepEqual((await run(9, 8)).findings, [])
  assert.deepEqual((await run(10, 8, { maxRows: 1 })).findings, [])
  for (const [n, opts] of [
    [9, old],
    [10, overlap],
    [10, { ...old, maxRows: 1 }],
  ]) {
    const s = store()
    await run(n, 4, opts, s)
    const x = await run(10, 8, {}, s)
    assert.equal(x.data.rows[0].positionChange, 4)
    assert.deepEqual(x.findings, [])
  }
  assert.equal((await run(0, 0)).coverage.status, 'unavailable')
  await assert.rejects(run(10, 10, {}, store([' ', ''])), {
    code: 'KEYWORDS_MISSING',
  })
})

test('segment projections keep independent evidence after partial reads and reject ambiguous names before requesting data', async () => {
  let calls = 0
  const sample = (dim, current) => {
    calls++
    if (dim === 'query')
      return current
        ? [row('sample pricing')]
        : new Response('', { status: 503 })
    return dim === 'page'
      ? [row(`${site}x/one`), row(`${site}y/two`)]
      : [row('a'), row('b')]
  }
  for (const names of [['(other)'], ['x', 'x'], [' ']])
    await assert.rejects(
      read('segment-trends', sample, {
        segments: names.map((name) => ({ name, pattern: 'x' })),
      }),
      { code: 'INVALID_INPUT' },
    )
  assert.equal(calls, 0)
  const r = await read('segment-trends', sample, {
    limit: 1,
    queryGroups: { brandTerms: ['sample'] },
  })
  assert.deepEqual([r.data.hiddenSegments, r.data.hiddenCountries], [1, 1])
  assert.equal(r.data.querySegments.brand.current[0].clicks, 2)
  assert.deepEqual(r.data.querySegments.brand.matched, [])
  assert.equal(r.coverage.status, 'partial')
})
test('page averages preserve provider totals without query rows, and count query rows before display caps', async () => {
  const pages = [
    row(`${site}a`, 100, 10),
    row(`${site}b`, 110, 20),
    row(`${site}c`, 115, 20.001),
  ]
  const q = Array.from({ length: 11 }, (_, i) =>
    row([`pass ${i}`, `${site}b`], 10, 20, 0),
  )
  const r = await read('page-two', (dim) => (dim === 'page' ? pages : q), {
    limit: 1,
  })
  assert.deepEqual([r.data.hidden, r.data.total], [1, 2])
  assert.equal(r.data.rows[0].observedQueries, 11)
  assert.equal(r.data.rows[0].topQueries.length, 10)
  const failed = await read('page-two', (dim) =>
    dim === 'page' ? pages : new Response('', { status: 503 }),
  )
  assert.equal(failed.data.rows[0].impressions, 110)
  assert.deepEqual(failed.data.rows[0].topQueries, [])
  assert.equal(failed.coverage.status, 'partial')
})
test('striking distance uses inclusive raw positions and a stable URL tie break', async () => {
  const sample = () => [
    row(['x', `${site}b`], 50, 10.5),
    row(['x', `${site}a`], 50, 10.5),
    row(['a', `${site}z`], 500, 10.4999),
  ]
  const r = await read('striking-distance', sample, {
    minPosition: 10.5,
    limit: 1,
  })
  assert.deepEqual(
    [r.data.total, r.data.hidden, r.data.criteria.minImpressions],
    [2, 1, 50],
  )
  assert.equal(r.data.rows[0].page, `${site}a`)
  assert.equal((await read('striking-distance', sample)).data.total, 0)
})
test('topic fit stays unknown on opaque URLs and split thresholds use unrounded shares', async () => {
  for (const slug of ['p/124', 'product/ab012', 'a4d66ab7', '?item=20']) {
    const r = await read('topic-map', () => [
      row(['library card', site + slug]),
      row(['library card hours', site + slug]),
    ])
    assert.equal(r.data.summary.topics, 1)
    assert.equal(r.data.topics[0].bestPageFit, null)
    assert.equal(r.data.summary.noDedicatedPage, 0)
    assert.equal(r.coverage.status, 'partial')
  }
  const split = await read('topic-map', () => [
    row(['card', `${site}card`], 8001),
    row(['card', `${site}other`], 1999),
  ])
  assert.equal(split.data.summary.split, 0)
  assert.equal(split.data.topics[0].pages[1].share, 0.1999)
  assert.equal(split.coverage.status, 'complete')
  const none = await read('topic-map', () => [row(['the', site])])
  assert.equal(none.coverage.status, 'unavailable')
  const limited = await read(
    'topic-map',
    () => [
      row(['pass', `${site}pass`], 200, 3),
      row(['holiday', `${site}holidays`], 100, 22),
    ],
    { limit: 1 },
  )
  assert.equal(limited.data.summary.thin, 1)
  assert.deepEqual(limited.findings, [])
})
