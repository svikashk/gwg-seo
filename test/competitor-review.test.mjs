import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { briefReport, LocalStore, runReport } from '../dist/index.js'
import { report } from '../dist/model.js'

const id = 'competitors.monitor'
const own = 'https://our.example/start',
  rival = 'https://guide.rival.example/start'
const question = 'Which lock fits my bike?'
const sample = () => ({
  target: 'our.example',
  competitors: ['rival.example', 'other.example'],
  keywords: ['Bike Locks', 'Lock size', 'lock brands', 'locks nearby'],
  review: {
    date: '2025-08-30',
    source: 'Fictional fixture',
    market: 'US en desktop',
    queries: [
      {
        keyword: 'bike locks',
        priority: 2,
        results: [
          { position: 3, url: own },
          { position: 1, url: rival },
        ],
      },
      {
        keyword: 'Lock size',
        priority: 4,
        results: [
          { position: 7, url: own },
          { position: 5, url: 'https://other.example/page' },
          { position: 4, url: 'https://rival.example/also' },
          { position: 2, url: rival },
        ],
      },
      {
        keyword: 'lock brands',
        priority: 5,
        results: [{ position: 1, url: rival }],
      },
    ],
  },
})
const run = (params, ctx = {}) =>
  runReport(id, params, { env: {}, now: new Date('2025-09-05'), ...ctx })
test('a supplied buyer sample keeps the denominator, one best hit per domain, missing ranks and a clear first action', async () => {
  let requests = 0
  const forbidden = () => {
    requests++
    throw Error('unexpected read')
  }
  const result = await run(sample(), {
    fetch: forbidden,
    store: { read: forbidden, write: forbidden },
  })
  const { data } = result
  assert.equal(requests, 0)
  assert.equal(result.coverage.status, 'partial')
  assert.deepEqual(data.missingQueries, ['locks nearby'])
  assert.deepEqual(data.frequency[0], {
    domain: 'rival.example',
    queriesObserved: 3,
    queriesFound: 3,
    top3: 3,
  })
  assert.equal(data.actions.length, 2)
  assert.equal(data.next.keyword, 'lock size')
  assert.equal(data.next.rival.url, rival)
  assert.equal(data.next.evidence, '/data/rows/1')
  assert.equal(data.next.rivalDomainCitedSamples, null)
  assert.equal(data.next.gap, null)
  assert.equal(data.savedBaseline, false)
  assert.equal(data.costUsd, 0)
  assert.deepEqual(
    briefReport(result).evidence.find((e) => e.ref === '/data/next').value,
    data.next,
  )
  const cli = JSON.parse(
    execFileSync(
      process.execPath,
      [
        'dist/cli.js',
        'reports',
        'run',
        id,
        '--params',
        JSON.stringify(sample()),
        '--format',
        'json',
      ],
      { encoding: 'utf8', env: { ...process.env, GWG_SEO_TELEMETRY: '0' } },
    ),
  )
  assert.deepEqual(cli.data, data)
})
test('empty, tied priorities, and a leading target never invent an outranking rival', async () => {
  const input = sample()
  const [a, b, c] = input.review.queries
  a.priority = b.priority
  assert.equal((await run(input)).data.next.keyword, 'bike locks')
  a.results[0].position = 1
  a.results[1].position = 2
  b.results = []
  assert.equal((await run(input)).data.next, null)
  a.results = c.results = []
  const result = await run(input)
  assert.equal(result.coverage.status, 'unavailable')
  assert.equal(result.data.frequency[0].queriesObserved, 0)
})
test('offline review rejects ambiguous settings, rank collisions, mixed domains, dates and unsafe URLs before any IO', async () => {
  let calls = 0
  const fail = () => {
    calls++
    throw Error('no IO')
  }
  for (const change of [
    (p) => {
      p.allowPaid = true
    },
    (p) => {
      p.dryRun = true
    },
    (p) => {
      p.locationCode = 123
    },
    (p) => {
      p.checkPages = 0
    },
    (p) => {
      p.review.date = '2025-02-29'
    },
    (p) => {
      p.review.date = '2025-09-06'
    },
    (p) => p.competitors.push('x.rival.example'),
    (p) => p.keywords.push('bike  LOCKS'),
    (p) => p.review.queries.push(p.review.queries[0]),
    (p) => {
      p.review.queries[0].keyword = 'unknown'
    },
    (p) => {
      p.review.queries[0].pageSnapshot = 'snapshot-example'
    },
    (p) => {
      p.review.queries[0].results[0].position = 1
    },
    ...[
      'https://user@example.com/',
      'https://our.example/?key=secret',
      'ftp://our.example/',
      rival,
    ].map((url) => (p) => {
      p.review.queries[0].results[0].url = url
    }),
  ]) {
    const p = sample()
    change(p)
    await assert.rejects(
      run(p, { fetch: fail, store: { read: fail, write: fail } }),
    )
  }
  assert.equal(calls, 0)
})
test('saved page and citation evidence change the proposed test but never the observed order', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'gwg-rival-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  const input = sample()
  const q = input.review.queries[1]
  q.question = question
  q.pageSnapshot = await store.save(
    report('ai.answer-compare', {
      question,
      pages: [
        { url: own, role: 'you', metrics: { answerFirst: false } },
        { url: rival, role: 'competitor', metrics: { answerFirst: true } },
      ],
      failures: [],
    }),
  )
  q.answerSnapshot = await store.save(
    report('ai.prompt-run', {
      brand: { name: 'Us', domain: 'our.example' },
      providers: ['openai'],
      prompts: [{ text: question, generated: false }],
      mode: 'search',
      samples: 2,
      answers: [
        {
          prompt: question,
          text: 'Sensitive raw content',
          provider: 'openai',
          model: 'fixture',
          mode: 'search',
          sample: 1,
          incomplete: false,
          searchObserved: true,
          evidence: {
            citedSources: [
              { url: 'https://rival.example/different', spans: 1 },
            ],
            verifiedCitations: null,
          },
        },
      ],
    }),
  )
  const result = await run(input, { store })
  const next = result.data.next
  assert.equal(next.gap, 'answerFirst')
  assert.match(next.action, /opening paragraph/)
  assert.equal(next.rivalDomainCitedSamples, 1)
  assert.equal(next.expectedCitationSamples, 2)
  assert.equal(next.matchedCitationSamples, 1)
  assert.match(next.citationCheck, /different page/)
  assert.doesNotMatch(JSON.stringify(result), /Sensitive raw content/)
  q.question = 'Different question'
  const mismatch = (await run(input, { store })).data
  assert.equal(mismatch.next.gap, null)
  assert.equal(mismatch.next.rivalDomainCitedSamples, null)
  q.pageSnapshot = q.answerSnapshot = 'snapshot-missing'
  const partial = (await run(input, { store })).data
  assert.equal(partial.next.keyword, next.keyword)
  assert.equal(partial.rows[1].missing.length, 2)
  assert.equal(partial.next.gap, null)
})
