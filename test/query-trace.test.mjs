import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from 'csv-parse/sync'
import {
  analyzeQueryTrace,
  briefReport,
  renderReport,
  runReport,
} from '../dist/index.js'

const prompt = 'Which calendars support offline teams?'
const trace = (sample, queryFanOut, fields = {}) => ({
  prompt,
  sample,
  provider: 'openai',
  mode: 'search',
  searchObserved: true,
  queryFanOut,
  ...fields,
})
const schedule = {
  providers: ['openai', 'anthropic'],
  prompts: [{ text: prompt }],
  samples: 4,
  mode: 'search',
}
const provider = 'anthropic'
const offline = { env: {}, fetch: assert.fail, now: new Date('2026-12-13') }

test('query traces reconcile each scheduled outcome and keep search calls separate from phrase disclosures', () => {
  const answers = [
    trace(1, ['team  calendar', ' team calendar ', 'calendar pricing'], {
      searchCalls: 4,
    }),
    trace(2, ['team calendar']),
    trace(3, null),
    trace(1, ['team calendar'], { provider, queryTraceLimited: true }),
    trace(2, ['calendar pricing'], { provider, incomplete: true }),
    trace(3, null, { provider, searchObserved: false }),
  ]
  const run = {
    ...schedule,
    answers,
    failures: [
      { prompt, provider: 'openai', sample: 4, code: 'TIMEOUT' },
      { provider: 'judge:openai', prompt, sample: 1 },
      { code: 'TIMEOUT' },
    ],
    googleAi: [{ prompt, surface: 'ai-mode', present: true }],
    fanOut: { summary: { disclosed: 999 } },
  }
  const { summary: s, groups: g } = analyzeQueryTrace(run)
  assert.deepEqual(
    [
      s.planned,
      s.received,
      s.failed,
      s.missing,
      s.incomplete,
      s.observed,
      s.unconfirmed,
      s.disclosed,
      s.undisclosed,
      s.limited,
      s.uniqueQueries,
      s.repeatedQueries,
      s.otherFailures,
      s.unassignedFailures,
      s.surfaces,
    ],
    [8, 6, 1, 1, 1, 4, 1, 3, 1, 1, 2, 1, 1, 1, 1],
  )
  assert.deepEqual(
    g.map((x) => [x.provider, x.observed, x.repeatedQueries, x.missing]),
    [
      ['openai', 3, 1, 0],
      ['anthropic', 1, 0, 1],
    ],
  )
  assert.deepEqual(g[0].examples, [
    { answerIndex: 0, queryIndex: 0, answers: 2 },
    { answerIndex: 0, queryIndex: 2, answers: 1 },
  ])
  assert.equal(run.fanOut.summary.disclosed, 999)
  const empty = analyzeQueryTrace({ ...schedule, answers: [] })
  assert.equal(empty.groups.length, 2)
  assert.equal(empty.summary.missing, 8)
})

test('query reuse needs two distinct disclosed replies for one exact provider and prompt', () => {
  const same = ['one', 'one']
  const different = [
    trace(1, same),
    trace(1, same, { provider }),
    trace(1, same, { prompt: 'Another question?' }),
    trace(2, ['One']),
    trace(3, same, { searchObserved: undefined }),
    trace(4, same, { incomplete: true }),
  ]
  const { summary, groups } = analyzeQueryTrace({ answers: different })
  assert.deepEqual(
    [
      groups.length,
      summary.planned,
      summary.missing,
      summary.disclosed,
      summary.uniqueQueries,
      summary.repeatedQueries,
    ],
    [3, null, null, 4, 2, 0],
  )
  for (const extra of [
    trace(1, same),
    trace(1, ['different']),
    trace(0, same),
    trace(11, same),
    trace(2.5, same),
    trace('9', same),
    trace(2, same, { mode: 'manual' }),
    trace(2, same, { provider: 'fixture:copilot' }),
    trace(2, same, { mode: 'model-only' }),
    trace(2, same, { searchObserved: false }),
    trace(2, [' ']),
    trace(2, ['x'.repeat(301)]),
    trace(2, Array(31).fill('x')),
  ])
    assert.throws(() => analyzeQueryTrace({ answers: [trace(1, same), extra] }))
  assert.throws(
    () =>
      analyzeQueryTrace({ answers: [trace(undefined, same), trace(2, same)] }),
    /ambiguous/,
  )
  assert.throws(
    () =>
      analyzeQueryTrace({
        ...schedule,
        answers: [trace(1, same)],
        failures: [trace(1, same)],
      }),
    /conflict/,
  )
  assert.throws(
    () => analyzeQueryTrace({ ...schedule, answers: [trace(5, same)] }),
    /sample/,
  )
  assert.throws(
    () =>
      analyzeQueryTrace({
        ...schedule,
        answers: [trace(1, same, { provider: 'gemini' })],
      }),
    /outside/,
  )
  assert.throws(
    () =>
      analyzeQueryTrace({
        googleAi: [{ surface: 'ai-mode', prompt, queryFanOut: same }],
      }),
    /Google/,
  )
  assert.throws(
    () =>
      analyzeQueryTrace({
        googleAi: [{ surface: 'ai-mode', prompt }],
        failures: [{ prompt, provider: 'ai-mode' }],
      }),
    /conflict/,
  )
})

test('legacy prefixes at the old capture limit cannot become repeated searches', () => {
  const q = 'x'.repeat(300)
  const answers = [trace(1, [q, 'other']), trace(2, [q])]
  const { summary, groups } = analyzeQueryTrace({ answers })
  assert.deepEqual(
    [summary.disclosed, summary.limited, summary.repeatedQueries],
    [1, 2, 0],
  )
  assert.equal(groups[0].examples[0].queryIndex, 1)
  assert.equal(
    analyzeQueryTrace({
      answers: answers.map((a) => ({ ...a, queryTraceVersion: 1 })),
    }).summary.repeatedQueries,
    1,
  )
})

async function batch(queries, day = 1) {
  const r = await runReport(
    'ai.prompt-run',
    {
      prompts: [prompt],
      brand: 'Acme',
      mode: 'search',
      providers: ['openai'],
      allowPaid: true,
      samples: queries.length,
    },
    {
      env: { OPENAI_API_KEY: 'fixture' },
      fetch: async () =>
        Response.json({
          status: 'completed',
          output: [
            {
              type: 'web_search_call',
              action: { type: 'search', queries: queries.shift() },
            },
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: 'Acme can help.',
                  annotations: [],
                },
              ],
            },
          ],
        }),
    },
  )
  r.generatedAt = new Date(Date.UTC(2026, 10, day)).toISOString()
  return r
}
function analyze(current, prior) {
  const records = { 'snapshot-current': current, 'snapshot-before': prior }
  const store = {
    ids: async () => Object.keys(records),
    read: async (id) => records[id],
  }
  return (id) =>
    runReport(id, { snapshot: 'snapshot-current' }, { ...offline, store })
}
test('matched search histories report set overlap and withhold it for undisclosed, limited or mismatched samples', async () => {
  const before = await batch([['a', 'b'], ['a']], 1)
  const after = await batch([['a', 'c'], ['c']], 3)
  after.data.fanOut.summary.repeatedQueries = 900
  before.data.fanOut.summary.uniqueQueries = 100
  const run = analyze(after, before)
  const result = await run('ai.prompt-changes')
  assert.deepEqual(result.data.rates[0].queryOverlap, {
    before: 2,
    after: 2,
    shared: 1,
    onlyBefore: 1,
    onlyAfter: 1,
  })
  assert.equal(result.data.previousFanOut.uniqueQueries, 2)
  assert.equal(result.data.fanOut.summary.repeatedQueries, 1)
  assert.equal(before.data.fanOut.summary.uniqueQueries, 100)
  for (const update of [
    { queryFanOut: [] },
    { queryTraceLimited: true },
    { model: 'other-model' },
    { incomplete: true },
  ]) {
    const modified = structuredClone(after)
    Object.assign(modified.data.answers[0], update)
    const changed = await analyze(modified, before)('ai.prompt-changes')
    assert.equal(changed.data.rates[0].queryOverlap, null)
  }
  const changed = await run('ai.visibility-score')
  assert.deepEqual(
    changed.data.fanOut,
    (await run('ai.competitor-gaps')).data.fanOut,
  )
  assert.equal(after.data.fanOut.summary.repeatedQueries, 900)
})

test('brief evidence pointers and CSV counts do not duplicate sensitive query wording', async () => {
  const r = await batch([
    ['private search wording'],
    ['private search wording'],
  ])
  const brief = briefReport(r)
  assert.doesNotMatch(JSON.stringify(brief), /private search wording/)
  assert.ok(
    brief.evidence.some(
      (e) => e.ref === '/data/fanOut/summary' && e.value.disclosed === 2,
    ),
  )
  assert.ok(
    brief.evidence.some(
      (e) =>
        e.ref === '/data/fanOut/groups/0/examples' && e.value[0].answers === 2,
    ),
  )
  const csv = renderReport(r, 'csv')
  assert.doesNotMatch(csv, /private search wording/)
  assert.deepEqual(
    parse(csv, { columns: true }).map((row) => row.repeatedQueries),
    ['1', '1'],
  )
  for (const format of ['html', 'markdown'])
    assert.match(
      renderReport(r, format),
      /2 of 2 complete answers with observed search/,
    )
})

test('manual capture, archived duplicates and search conflicts cannot manufacture provider searches', async () => {
  const c = await runReport(
    'ai.prompt-run',
    {
      brand: 'Acme',
      prompts: [prompt],
      samples: 2,
      capture: {
        kind: 'fixture',
        surface: 'chatgpt',
        context: 'Fictional',
        observedAt: '2026-11-30T00:00:00Z',
        answers: [{ prompt, sample: 1, text: 'Try Acme.', complete: true }],
      },
    },
    offline,
  )
  const s = c.data.fanOut.summary
  assert.deepEqual(
    [s.manual, s.missing, s.failed, s.observed, s.disclosed],
    [1, 1, 0, 0, 0],
  )
  c.data.answers[0].queryFanOut = ['invented']
  await assert.rejects(
    analyze(c)('ai.visibility-score'),
    (e) => e.code === 'SNAPSHOT_INVALID' && /manual/.test(e.message),
  )
  const current = await batch([['private'], ['private']])
  current.data.answers[1].sample = 1
  await assert.rejects(
    analyze(current)('ai.competitor-gaps'),
    (e) => e.code === 'SNAPSHOT_INVALID',
  )
  current.data.answers[1].sample = 2
  current.data.answers[1].searchObserved = false
  const result = await analyze(current)('ai.visibility-score')
  assert.equal(result.data.fanOut.summary.repeatedQueries, 0)
  assert.equal(result.data.fanOut.summary.unconfirmed, 1)
  assert.match(JSON.stringify(result.coverage), /stale search evidence/)
})
