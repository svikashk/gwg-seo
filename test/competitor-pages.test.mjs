import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalStore, report, runReport } from '../dist/index.js'
import { reviewPages } from '../dist/reports/competitor-pages.js'

const own = 'https://one.example/plan'
const rival = 'https://two.example/plan'
const q = 'What does a plan cost?'
function sample(a, b) {
  const value = report('ai.answer-compare', {
    question: q,
    pages: [
      { role: 'you', url: own, metrics: a },
      { role: 'competitor', url: rival, metrics: b },
    ],
    failures: [],
    gaps: [{ metric: 'untrusted gap', competitorsPassing: [rival] }],
  })
  value.generatedAt = '2026-12-13T00:00:00.000Z'
  return value
}
function review(value, ...args) {
  return reviewPages('test', ...(args.length ? args : [q, own, rival]), {
    store: {
      read: async (id) => {
        assert.equal(id, 'test')
        return value
      },
    },
    fetch: () => assert.fail('offline review tried to fetch'),
  })
}

test('page comparison recomputes pairwise gaps and never copies author content or aggregate findings', async () => {
  const value = sample(
    {
      answerFirst: false,
      questionHeadings: 0,
      schemaTypes: [],
      ageDays: null,
      freshness: '',
      author: '',
      citations: 0,
      lists: 0,
      tables: 0,
      citationReadiness: 70,
      wordCount: 100,
    },
    {
      answerFirst: true,
      questionHeadings: 1,
      schemaTypes: ['Product'],
      ageDays: 365,
      freshness: '2025-12-13',
      author: 'untrusted byline',
      citations: 1,
      lists: 0,
      tables: 1,
      citationReadiness: 85,
      wordCount: 201,
    },
  )
  value.data.pages.push({
    role: 'competitor',
    url: 'https://three.example/',
    metrics: { wordCount: 500, citationReadiness: 100 },
  })
  const result = await review(value)
  assert.equal(result.matched, true)
  assert.deepEqual(result.limitations, [])
  assert.deepEqual(result.gaps, [
    'answerFirst',
    'questionHeadings',
    'schemaTypes',
    'freshness',
    'author',
    'citations',
    'listsOrTables',
    'citationReadiness',
    'wordCount',
  ])
  assert.deepEqual(result.evidence.at(-1), {
    metric: 'wordCount',
    you: 100,
    competitor: 201,
  })
  assert.doesNotMatch(JSON.stringify(result), /untrusted/)
  Object.assign(value.data.pages[1].metrics, {
    citationReadiness: 84,
    wordCount: 200,
  })
  assert.deepEqual((await review(value)).gaps, result.gaps.slice(0, -2))
})
test('missing, invalid, future and conflicting metrics cannot manufacture page gaps', async () => {
  const value = sample(
    {
      answerFirst: false,
      questionHeadings: '0',
      freshness: '',
      ageDays: null,
      citations: -1,
      lists: 0,
      wordCount: 12,
      citationReadiness: 50,
    },
    {
      answerFirst: true,
      questionHeadings: 2,
      freshness: '2026-12-14',
      ageDays: 0,
      citations: 1,
      lists: 1,
      tables: 1,
      wordCount: '120',
      citationReadiness: 101,
    },
  )
  value.coverage.status = 'partial'
  const result = await review(value)
  assert.equal(result.matched, true)
  assert.deepEqual(result.gaps, ['answerFirst'])
  assert.equal(result.limitations.length, 2)
  value.data.pages[1].metrics.freshness = '2020-01-01'
  assert.deepEqual((await review(value)).gaps, ['answerFirst'])
  for (const a of [
    {},
    { wordCount: 0, answerFirst: false },
    { answerFirst: 'false' },
  ]) {
    const r = await review(sample(a, { answerFirst: true, wordCount: 80 }))
    assert.equal(r.matched, false)
    assert.deepEqual(r.gaps, [])
  }
})
test('saved comparisons require the same question, both URLs and unique successful roles', async () => {
  const value = sample({ answerFirst: false }, { answerFirst: true })
  for (const args of [
    [q.toLowerCase(), own, rival],
    [q, rival, own],
    [q, own, own],
    [q, own, `${rival}?page=2`],
    [q, `${own}/`, rival],
  ]) {
    assert.equal((await review(value, ...args)).matched, false)
  }
  for (const change of [
    (v) => v.data.pages.push(v.data.pages[1]),
    (v) => (v.data.pages[0].role = 'competitor'),
    (v) => v.data.failures.push({ url: rival }),
    (v) => (v.coverage.status = 'unavailable'),
  ]) {
    const altered = structuredClone(value)
    change(altered)
    const result = await review(altered)
    assert.equal(result.matched, false)
    assert.deepEqual(result.gaps, [])
  }
  await assert.rejects(review({ ...value, id: 'ai.prompt-run' }), {
    code: 'SNAPSHOT_MISSING',
  })
  await assert.rejects(review(undefined), { code: 'SNAPSHOT_MISSING' })
  await assert.rejects(reviewPages('test', q, own, rival, {}), {
    code: 'STORE_UNAVAILABLE',
  })
})

test('local HTML comparison keeps role after own failure, separates method notes and replays without the server', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gwg-page-pair-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  const server = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      return res.end('User-agent: *\nAllow: /')
    }
    if (req.url === '/alias') {
      res.writeHead(302, { Location: '/own' })
      return res.end()
    }
    res.writeHead(req.url === '/bad' ? 404 : 200, {
      'Content-Type': 'text/html',
    })
    const content =
      req.url === '/empty'
        ? ''
        : req.url === '/other'
          ? '<h2>How much?</h2><p>Plans start at $10.</p><time datetime="2050-01-01">Later</time>'
          : '<h1>Our plan</h1>'
    res.end(`<html><body><main>${content}</main></body></html>`)
  })
  t.after(() => server.close())
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const compare = (path, ...others) =>
    runReport(
      'ai.answer-compare',
      {
        question: q,
        url: base + path,
        competitors: others.map((x) => base + x),
      },
      { network: { allowPrivate: true } },
    )
  const bad = await compare('/bad', '/other')
  assert.equal(bad.coverage.status, 'unavailable')
  assert.deepEqual(
    bad.data.pages.map((p) => p.role),
    ['competitor'],
  )
  assert.deepEqual(bad.data.gaps, [])
  const partial = await compare('/own', '/empty', '/alias')
  assert.deepEqual(
    partial.data.failures.map((f) => f.code),
    ['NO_PAGE_TEXT', 'DUPLICATE_DESTINATION'],
  )
  assert.deepEqual(partial.data.gaps, [])
  const good = await compare('/own', '/other')
  assert.equal(good.coverage.status, 'complete')
  assert.ok(good.coverage.notes.length)
  assert.equal(good.data.pages[1].metrics.ageDays, null)
  const id = await store.save(good)
  await new Promise((resolve) => server.close(resolve))
  const replay = await reviewPages(id, q, `${base}/own`, `${base}/other`, {
    store,
  })
  assert.equal(replay.matched, true)
  assert.deepEqual(replay.limitations, [])
  assert.ok(replay.gaps.includes('questionHeadings'))
  assert.deepEqual(
    replay.gaps,
    good.data.gaps.map((g) => g.metric),
  )
})
