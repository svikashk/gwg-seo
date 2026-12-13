import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

const prompt = 'Which scheduler supports teams?'
const brand = 'Acme'
const domain = 'acme.example'
const now = new Date('2026-05-20T00:00:00Z')
const at = '2026-05-12T10:00:00Z'
const offline = {
  env: {},
  now,
  fetch: async () => assert.fail('Unexpected external call'),
}
const snapshot = 'snapshot-current'
const read = (current, others = {}) => {
  const saved = { [snapshot]: current, ...others }
  return {
    ...offline,
    store: {
      ids: async () => Object.keys(saved),
      read: async (key) => structuredClone(saved[key]),
    },
  }
}
function response(text, source) {
  return Response.json({
    status: 'completed',
    output: [
      {
        type: 'web_search_call',
        action: { type: 'search', queries: ['scheduler'] },
      },
      {
        type: 'message',
        content: [
          {
            type: 'output_text',
            text,
            annotations: [
              {
                type: 'url_citation',
                url: source,
                start_index: 0,
                end_index: 4,
              },
            ],
          },
        ],
      },
    ],
  })
}
async function recorded() {
  const queue = [
    response('Acme works.', 'https://acme.example/team'),
    response('Rival works.', 'https://rival.example/team'),
  ]
  const result = await runReport(
    'ai.prompt-run',
    {
      brand,
      domain,
      prompts: [prompt],
      samples: 2,
      providers: ['openai'],
      mode: 'search',
      allowPaid: true,
    },
    {
      env: { OPENAI_API_KEY: 'fixture' },
      fetch: async () => queue.shift(),
    },
  )
  assert.equal(result.data.answers.length, 2)
  result.generatedAt = at
  return result
}

test('AI snapshot consumers reject collisions, unscheduled attempts and ambiguous identities', async () => {
  const original = await recorded()
  const changes = [
    (d) => {
      d.answers[1].sample = 1
    },
    (d) => {
      delete d.answers[0].sample
    },
    ...[0, 1.5, 3, null, '2'].map((n) => (d) => {
      d.answers[1].sample = n
    }),
    (d) => {
      d.answers[0].provider = 'gemini'
    },
    (d) => {
      d.answers[0].prompt = `${prompt} extra`
    },
    (d) => {
      d.answers[0].mode = 'model-only'
    },
    (d) => {
      d.providers.push(d.providers[0])
    },
    (d) => {
      d.prompts.push(d.prompts[0])
    },
    (d) => {
      d.samples = 100
    },
    (d) => {
      d.answers[0].excerpt = 'Edited'
    },
    (d) => {
      d.failures.push({
        prompt,
        provider: 'openai',
        sample: 1,
        code: 'UNAVAILABLE',
      })
    },
  ]
  for (const edit of changes) {
    const copy = structuredClone(original)
    edit(copy.data)
    await assert.rejects(
      runReport('ai.visibility-score', { snapshot }, read(copy)),
      { code: 'SNAPSHOT_INVALID' },
    )
  }
  original.data.answers[0].sample = 2
  for (const id of ['ai.prompt-changes', 'ai.competitor-gaps'])
    await assert.rejects(runReport(id, { snapshot }, read(original)), {
      code: 'SNAPSHOT_INVALID',
    })
})

test('prior history skips conflicting attempts and uses the nearest intact baseline', async () => {
  const current = await recorded()
  const bad = structuredClone(current)
  bad.generatedAt = '2026-05-10T12:00:00Z'
  bad.data.answers[0].sample = 2
  const good = { ...current, generatedAt: '2026-05-08T12:00:00Z' }
  const result = await runReport(
    'ai.prompt-changes',
    { snapshot },
    read(current, { 'snapshot-bad': bad, 'snapshot-good': good }),
  )
  assert.equal(result.data.previousSnapshot, 'snapshot-good')
  assert.match(result.coverage.reasons.join(' '), /1 unreadable/)
})

test('failed and missing attempts stay out of the denominator while judge and SERP failures stay separate', async () => {
  const current = await recorded()
  current.data.samples = 4
  current.data.failures = [
    { prompt, provider: 'openai', code: 'BUSY', sample: 3 },
    { prompt, provider: 'judge:openai', code: 'BUSY', sample: 1 },
    { prompt, provider: 'ai-overview', code: 'BUSY' },
  ]
  const { data } = await runReport(
    'ai.visibility-score',
    { snapshot },
    read(current),
  )
  assert.equal(data.evidenceCoverage.expected, 4)
  assert.equal(data.evidenceCoverage.included, 2)
  assert.equal(data.scorecard[0].entities[0].mentionRate, 0.5)
  assert.equal(data.scorecard[0].entities[0].citationRate, 0.5)
  const old = current.data
  old.answers.pop()
  old.failures = []
  delete old.mode
  delete old.samples
  for (const k of [
    'mode',
    'sample',
    'answerDigest',
    'answerLength',
    'evidence',
  ])
    delete old.answers[0][k]
  const legacy = await runReport(
    'ai.visibility-score',
    { snapshot },
    read(current),
  )
  assert.equal(legacy.data.scorecard[0].entities[0].mentionRate, 1)
  assert.equal(legacy.data.scorecard[0].entities[0].citationRate, null)
})

test('a changed answer tail changes the digest and identical wording across distinct attempts remains eligible', async () => {
  const prefix = 'é'.repeat(600)
  const answers = ['first', 'second', 'first'].map((tail, i) => ({
    prompt,
    text: prefix + tail,
    sample: i + 1,
    complete: true,
  }))
  const current = await runReport(
    'ai.prompt-run',
    {
      brand,
      domain,
      prompts: [prompt],
      samples: 3,
      capture: {
        kind: 'fixture',
        surface: 'copilot',
        context: 'fictional test',
        observedAt: at,
        answers,
      },
    },
    offline,
  )
  const [a, b, c] = current.data.answers
  assert.equal(a.answerLength, 605)
  assert.equal(a.excerpt, b.excerpt)
  assert.equal(
    a.answerDigest,
    createHash('sha256').update(answers[0].text).digest('hex'),
  )
  assert.notEqual(a.answerDigest, b.answerDigest)
  assert.equal(a.answerDigest, c.answerDigest)
  const result = await runReport(
    'ai.visibility-score',
    { snapshot },
    read(current),
  )
  assert.equal(result.data.evidenceCoverage.included, 3)
  current.data.capture.kind = 'manual'
  await assert.rejects(
    runReport('ai.visibility-score', { snapshot }, read(current)),
    { code: 'SNAPSHOT_INVALID' },
  )
})

test('citation ledger and weekly share exclude every conflicting copy, even when one is incomplete or failed', async () => {
  const original = await recorded()
  for (const edit of [
    (d) => {
      d.answers.push({ ...d.answers[0], incomplete: true })
    },
    (d) => {
      d.answers.unshift({ ...d.answers[1], sample: 1 })
    },
    (d) => {
      d.failures.push({ provider: 'openai', prompt, sample: 1, code: 'FAILED' })
    },
  ]) {
    const copy = structuredClone(original)
    edit(copy.data)
    const ctx = read(copy)
    const ledger = await runReport(
      'ai.citations',
      { snapshots: [snapshot] },
      ctx,
    )
    assert.equal(ledger.data.runs[0].duplicateAnswers, 1)
    assert.equal(ledger.data.runs[0].eligibleCitationAnswers, 1)
    assert.equal(ledger.data.summary.pagesCited, 0)
    assert.equal(ledger.data.summary.trendsComparable, false)
    assert.deepEqual(ledger.findings, [])
    const weekly = await runReport(
      'reporting.share-of-voice',
      { domain, groups: [{ name: 'Team', prompts: [prompt] }] },
      ctx,
    )
    const [point] = weekly.data.groups[0].points
    assert.deepEqual(
      [point.aiAnswers, point.mentionRate, point.citationRate],
      [1, 0, 0],
    )
  }
})

test('two weeks missing the same planned sample cannot produce a visibility drop', async () => {
  const before = await recorded()
  before.generatedAt = '2026-05-05T10:00:00Z'
  const after = await recorded()
  before.data.answers.pop()
  after.data.answers.shift()
  after.data.answers[0].sample = 1
  const result = await runReport(
    'reporting.share-of-voice',
    { domain, groups: [{ name: 'Team', prompts: [prompt] }] },
    read(after, { 'snapshot-prior': before }),
  )
  const [first, last] = result.data.groups[0].points
  assert.equal(first.mentionRate, 1)
  assert.equal(last.mentionRate, 0)
  assert.equal(last.comparableToPrevious, false)
  assert.match(result.coverage.reasons.join(' '), /2 saved AI runs/)
  assert.deepEqual(result.findings, [])
})
