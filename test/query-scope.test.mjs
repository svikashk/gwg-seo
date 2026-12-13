import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'csv-parse/sync'
import {
  briefReport,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'

const site = 'https://cycle.example/'
const dates = { startDate: '2026-11-08', endDate: '2026-11-12' }
const term = 'bike tours reviews near me'
const sample = [
  [term, 'guide', 3, 120, 14],
  [term, 'tours', 2, 900, 2],
  ['bike hire forum near me', 'hire', 1, 80, 13],
]
const run = (id, rows, extra = {}) =>
  runReport(
    'search.' + id,
    { site, ...dates, ...extra },
    {
      now: new Date('2026-12-13T12:00:00Z'),
      env: {},
      google: {
        accessToken: 'fixture',
        fetch: async (_, init) => {
          const { startRow, rowLimit, dimensions } = JSON.parse(init.body)
          const data = rows.slice(startRow, startRow + rowLimit)
          return Response.json({
            rows: data.map(([query, slug, clicks, impressions, position]) => ({
              keys: dimensions.map((dim) =>
                dim === 'page' ? site + slug : query,
              ),
              clicks,
              impressions,
              position,
              ctr: clicks / impressions,
            })),
          })
        },
      },
    },
  )
const table = (r) =>
  parse(renderReport(r, 'csv'), { columns: true, skip_empty_lines: true })

test('forum rankings withhold weak evidence when the missing page reverses the decision', async () => {
  const pair = sample.slice(0, 2)
  const partial = await run('forum-queries', pair, { maxRows: 1 })
  const complete = await run('forum-queries', pair)
  assert.equal(partial.data.rows[0].position, 14)
  assert.equal(partial.data.rows[0].topPage, site + 'guide')
  assert.equal(partial.coverage.status, 'partial')
  assert.match(partial.coverage.reasons.join(' '), /withheld/)
  assert.equal(complete.data.rows[0].position, 3.41)
  assert.equal(complete.data.rows[0].topPage, site + 'tours')
  assert.equal(complete.coverage.status, 'complete')
  assert.deepEqual(partial.findings, [])
  assert.deepEqual(complete.findings, [])
  const limited = await run('forum-queries', sample, { limit: 1 })
  assert.deepEqual(
    limited.findings.map((f) => f.url),
    [site + 'hire'],
  )
  assert.deepEqual(
    [limited.data.observedRows, limited.data.hidden, limited.data.sampleOnly],
    [3, 1, false],
  )
  assert.equal(limited.data.rows.length, 1)
  const duplicate = await run('forum-queries', [...sample, sample[1]])
  assert.equal(duplicate.data.observedRows, 2)
  assert.equal(duplicate.data.sampleOnly, true)
  assert.match(duplicate.coverage.reasons.join(' '), /repeated/)
  assert.deepEqual(duplicate.findings, [])
})
test('four query reports retain sample scope in CSV, brief, Markdown and HTML without conflating display limits', async () => {
  for (const name of [
    'forum-queries',
    'striking-distance',
    'local-queries',
    'prompt-drafts',
  ]) {
    const input = [sample[0], sample[2]]
    const partial = await run(name, input, { maxRows: 1 })
    const display = await run(name, input, { limit: 1 })
    const empty = await run(name, [])
    for (const [result, status, count, hidden] of [
      [partial, 'partial', 1, 0],
      [display, 'complete', 2, 1],
      [empty, 'unavailable', 0, 0],
    ]) {
      const short = status !== 'complete'
      assert.equal(result.coverage.status, status, name)
      const fields = { observedRows: count, hidden, sampleOnly: short }
      const evidence = briefReport(result).evidence
      const csv = table(result)
      assert.equal(csv.length, 1)
      assert.equal(csv[0].coverage, status)
      for (const [key, v] of Object.entries(fields)) {
        assert.equal(result.data[key], v, key)
        assert.equal(csv[0][key], String(v), name + ' ' + key)
        assert.equal(
          evidence.find((x) => x.ref === '/data/' + key)?.value,
          v,
          key,
        )
      }
      for (const format of ['markdown', 'html'])
        assert.match(renderReport(result, format), /sampleOnly/)
    }
    if (name === 'striking-distance') {
      assert.equal(partial.findings.length, 1)
      assert.equal(partial.findings[0].url, site + 'guide')
      assert.equal(partial.data.rows[0].position, 14)
    } else assert.deepEqual(partial.findings, [])
    if (name === 'prompt-drafts')
      assert.equal(partial.data.byIntent[0].prompts[0].origin, 'query-template')
  }
})
test('a damaged keyword list cannot leak data or reach Google through rank tracking or share of voice', async (t) => {
  const store = new LocalStore(
    await mkdtemp(join(tmpdir(), 'gwg-recovery-queries-')),
  )
  const root = store.root
  t.after(() => rm(root, { recursive: true, force: true }))
  const secret = 'private-term@example.org'
  const damaged = { name: 'wrong', keywords: [secret] }
  await store.write('keywords-local', damaged)
  let calls = 0
  const ctx = {
    store,
    env: {},
    google: {
      accessToken: 'fixture',
      fetch: async () => {
        calls++
        throw Error('Unexpected request')
      },
    },
  }
  for (const [id, extra] of [
    ['search.rank-tracking', { list: 'local', ...dates }],
    [
      'reporting.share-of-voice',
      { groups: [{ name: 'bikes', list: 'local' }] },
    ],
  ]) {
    await assert.rejects(
      runReport(id, { site, ...extra }, ctx),
      (e) => e.code === 'LIST_INVALID' && !e.message.includes(secret),
    )
  }
  assert.equal(calls, 0)
  assert.deepEqual(await store.read('keywords-local'), damaged)
  for (const valid of [false, true]) {
    if (valid)
      await runReport(
        'keywords.lists',
        { action: 'add', list: 'verified', keywords: ['bike'] },
        ctx,
      )
    const report = await runReport('keywords.lists', { action: 'list' }, ctx)
    const csv = table(report)
    assert.equal(csv[0].coverage, valid ? 'partial' : 'unavailable')
    assert.equal(csv[0].unreadable, '1')
    assert.ok(!JSON.stringify(report).includes(secret))
    assert.equal(report.data.lists.length, Number(valid))
  }
})

test('CTR, split pages and clusters keep provider gaps distinct from display cuts across exports', async () => {
  const pairs = Array.from({ length: 10 }, (_, i) => [
    'cycle shop ' + Math.floor(i / 2),
    'bike' + i,
    i,
    100,
    5,
  ])
  const queries = Array.from({ length: 10 }, (_, i) => [
    (i % 2 ? 'bikes' : 'tours') + ' town' + i,
    'a',
    1,
    100,
    3,
  ])
  for (const [name, rows, sampled, hidden] of [
    ['quick-wins', pairs, 4, 4],
    ['ctr-gaps', pairs, 2, 2],
    ['cannibalization', pairs, 4, 4],
    ['query-clusters', queries, 2, 1],
  ]) {
    for (const [values, options, status, count, omitted, shown] of [
      [rows, { maxRows: 8 }, 'partial', 8, 0, sampled],
      [rows, { limit: 1 }, 'complete', 10, hidden, 1],
      [
        rows,
        name === 'query-clusters'
          ? { minQueries: 15 }
          : { minImpressions: 500 },
        'complete',
        10,
        0,
        0,
      ],
      [[], {}, 'unavailable', 0, 0, 0],
    ]) {
      const r = await run(name, values, options)
      assert.equal(r.coverage.status, status, name)
      if (status !== 'complete') assert.deepEqual(r.findings, [])
      const csv = table(r)
      assert.equal(csv.length, Math.max(1, shown), name)
      if (!shown) assert.equal(csv[0].shown, '0')
      const brief = briefReport(r)
      for (const [key, v] of Object.entries({
        observedRows: count,
        hidden: omitted,
        sampleOnly: status !== 'complete',
      })) {
        assert.equal(r.data[key], v, key)
        assert.equal(
          brief.evidence.find((x) => x.ref === '/data/' + key)?.value,
          v,
          name + ' ' + key,
        )
        for (const row of csv) {
          assert.equal(row.coverage, status)
          assert.equal(row[key], String(v))
        }
      }
      for (const format of ['markdown', 'html'])
        assert.match(renderReport(r, format), /sampleOnly/)
    }
  }
})

test('topic flags wait for the landing page that can reverse the weighted position', async () => {
  const term = 'how to adjust a bike seat'
  const rows = [
    [term, 'saddles', 3, 120, 14],
    [term, 'guide', 2, 900, 2],
  ]
  const sample = await run('topic-map', rows, { maxRows: 1 })
  const full = await run('topic-map', rows)
  const single = await run('topic-map', rows.slice(0, 1))
  assert.deepEqual(
    single.findings.map((f) => f.code),
    ['topic-thin'],
  )
  assert.equal(full.data.topics[0].position, 3.41)
  assert.equal(full.data.summary.thin, 0)
  assert.deepEqual(full.findings, [])
  assert.equal(sample.data.topics[0].position, 14)
  assert.deepEqual(sample.data.topics[0].flags, [])
  assert.deepEqual(sample.findings, [])
  assert.deepEqual(
    [
      sample.data.summary.thin,
      sample.data.summary.split,
      sample.data.summary.noDedicatedPage,
    ],
    [null, null, null],
  )
  const csv = table(sample)[0]
  assert.deepEqual(
    [
      csv.coverage,
      csv.observedRows,
      csv.sampleOnly,
      csv.flagsWithheld,
      csv.omittedQueries,
      csv.hidden,
    ],
    ['partial', '1', 'true', 'true', '0', '0'],
  )
  for (const format of ['markdown', 'html'])
    assert.match(
      renderReport(sample, format),
      /Observed query and page pairs: 1/,
    )
})

test('topic map separates unclustered and omitted inputs, missing page fit and display limits', async () => {
  const base = ['winter helmet', 'helmet', 2, 210, 12]
  const cap = await run(
    'topic-map',
    [
      base,
      ...Array.from({ length: 10 }, (_, i) => [
        'crank bolt ' + i,
        'bolt',
        1,
        100,
        6,
      ]),
    ],
    { maxQueries: 10 },
  )
  const skipped = await run('topic-map', [base, ['the', 'road', 0, 20, 4]])
  const duplicate = await run('topic-map', [base, sample[0], sample[0]])
  for (const [r, extra, skips] of [
    [cap, 1, 0],
    [skipped, 0, 1],
    [duplicate, 0, 0],
  ]) {
    assert.equal(r.data.flagsWithheld, true)
    assert.equal(r.data.omittedQueries, extra)
    assert.equal(r.data.summary.unclustered, skips)
    assert.deepEqual(r.findings, [])
    assert.ok(r.data.topics.every((t) => !t.flags.length))
    assert.ok(
      table(r).every(
        (t) =>
          t.unclustered === String(skips) && t.omittedQueries === String(extra),
      ),
    )
  }
  const opaque = await run('topic-map', [[base[0], 'p/123', 2, 210, 12]])
  assert.equal(opaque.coverage.status, 'partial')
  assert.equal(opaque.data.flagsWithheld, false)
  assert.equal(opaque.data.topics[0].bestPageFit, null)
  assert.deepEqual(
    opaque.findings.map((f) => f.code),
    ['topic-thin'],
  )
  const display = await run(
    'topic-map',
    [base, ['violet vase', 'ceramics', 0, 100, 3]],
    { limit: 1 },
  )
  assert.equal(display.data.hidden, 1)
  assert.equal(display.data.flagsWithheld, false)
  assert.deepEqual(
    display.findings.map((f) => f.code),
    ['topic-thin'],
  )
})

test('FAQ page totals cover eligible questions while unknown answer checks and hidden groups remain separate', async () => {
  const rows = [
    ['how to adjust the saddle', 'guide', 2, 210, 12],
    ['how to replace a battery', 'guide', 1, 110, 8],
    ['where to order wheels', 'shop', 1, 90, 7],
  ]
  const result = await run('faq-brief', rows, { pages: 1, questionsPerPage: 1 })
  assert.deepEqual(
    [
      result.data.hidden,
      result.data.hiddenQuestions,
      result.data.observedRows,
      result.data.sampleOnly,
    ],
    [1, 1, 3, false],
  )
  const page = result.data.pages[0]
  assert.deepEqual(
    [
      page.eligibleQuestions,
      page.hiddenQuestions,
      page.questions.length,
      page.questionImpressions,
      page.unanswered,
    ],
    [2, 1, 1, 320, null],
  )
  const csv = table(result)[0]
  assert.deepEqual(
    [
      csv.hidden,
      csv.hiddenQuestions,
      csv.hiddenQuestionsOnShownPages,
      csv.unanswered,
    ],
    ['1', '1', '1', ''],
  )
  const invalid = await run('faq-brief', [
    ...rows,
    ['how to change tires', 'guide', 3, 300, 0],
  ])
  assert.equal(invalid.data.observedRows, 3)
  assert.equal(invalid.data.sampleOnly, true)
  assert.equal(invalid.data.pages[0].questionImpressions, 320)
  const below = await run('faq-brief', rows, { minImpressions: 1000 })
  assert.equal(below.data.sampleOnly, false)
  assert.equal(table(below)[0].shown, '0')
})
test('FAQ and topic evidence survives agent summaries and empty downloads', async () => {
  for (const name of ['topic-map', 'faq-brief']) {
    for (const rows of [[], [['how to choose tires', 'tires', 2, 125, 4]]]) {
      const r = await run(name, rows)
      const brief = briefReport(r).evidence
      const csv = table(r)
      assert.equal(csv.length, 1)
      assert.equal(csv[0].observedRows, String(rows.length))
      assert.equal(csv[0].sampleOnly, String(!rows.length))
      if (!rows.length)
        assert.deepEqual([csv[0].coverage, csv[0].shown], ['unavailable', '0'])
      for (const k of [
        'sampleOnly',
        'observedRows',
        'hidden',
        ...(name === 'topic-map'
          ? ['flagsWithheld', 'omittedQueries']
          : ['hiddenQuestions']),
      ]) {
        assert.equal(
          brief.find((x) => x.ref === '/data/' + k)?.value,
          r.data[k],
          k,
        )
      }
    }
  }
})

test('agent page warning uses the exact share and exports query diagnostics, not signal definitions', async () => {
  const check = (agent, extra = {}) =>
    run(
      'agent-queries',
      [
        ['site:kiln.example glazes', 'kiln', 0, agent, 8],
        ['kiln', 'kiln', 1, 10000 - agent, 8],
      ],
      extra,
    )
  for (const [n, flag] of [
    [7996, false],
    [8000, true],
    [8001, true],
  ]) {
    const r = await check(n)
    assert.equal(
      r.findings.some((f) => f.code === 'agent-research-page'),
      flag,
    )
    assert.equal(r.data.pagesByAgentShare[0].agentShare, n / 10000)
    const csv = table(r)
    assert.deepEqual(
      csv.map((x) => x.pattern),
      ['agent-like', 'human-like'],
    )
    assert.equal(csv[0].impressions, String(n))
    assert.equal(csv[0].observedRows, '2')
    assert.equal(csv[0].scope, 'returned-query-page-pairs')
    assert.equal(csv[0].record, '1')
    assert.ok(!('query' in csv[0]))
    assert.equal(r.data.totals.uncertain.ctr, null)
  }
  const short = await check(7996, { maxRows: 1 })
  assert.deepEqual(short.findings, [])
  assert.equal(table(short)[0].sampleOnly, 'true')
  const display = await check(8000, { limit: 1, includeQueries: true })
  assert.equal(display.data.observedRows, 2)
  assert.equal(table(display)[0].hidden, '1')
  assert.equal(table(display)[0].query, 'site:kiln.example glazes')
  assert.doesNotMatch(JSON.stringify(briefReport(display)), /site:kiln/)
  const none = await run('agent-queries', [])
  assert.deepEqual(
    [table(none)[0].shown, table(none)[0].coverage],
    ['0', 'unavailable'],
  )
})

test('an ambiguous threshold pair is rejected before any Google read', async () => {
  let calls = 0
  await assert.rejects(
    runReport(
      'search.agent-queries',
      { site, ...dates, humanThreshold: 3, agentThreshold: 3 },
      {
        env: {},
        google: {
          accessToken: 'fixture',
          fetch: async () => {
            calls++
            throw Error()
          },
        },
      },
    ),
    { code: 'INVALID_INPUT' },
  )
  assert.equal(calls, 0)
})
