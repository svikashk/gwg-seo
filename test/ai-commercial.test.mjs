import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { describeReport, LocalStore, runReport } from '../dist/index.js'

const low = 'Explain project tracking.'
const high = 'Compare project tracking vendors for procurement.'
const base = {
  brand: 'Acme',
  domain: 'acme.example',
  competitors: [{ name: 'Rival', domain: 'rival.example' }],
  providers: ['openai'],
  mode: 'search',
  prompts: [low],
  allowPaid: true,
}
const rival = 'https://docs.rival.example/pricing'
const ours = 'https://acme.example/guide'
const publisher = 'https://reviews.example/rankings?utm_source=test'
const values = [
  { prompt: low, value: 4 },
  { prompt: high, value: 100 },
]
const response = (text, urls = [], searched = true) =>
  Response.json({
    status: 'completed',
    output: [
      ...(searched
        ? [
            {
              type: 'web_search_call',
              action: {
                type: 'search',
                queries: ['project software'],
                sources: [{ url: 'https://retrieved-only.example' }],
              },
            },
          ]
        : []),
      {
        type: 'message',
        content: [
          {
            type: 'output_text',
            text,
            annotations: urls.map((url, i) => ({
              type: 'url_citation',
              url,
              start_index: i,
              end_index: i + 1,
            })),
          },
        ],
      },
    ],
  })
async function context(t, responses) {
  const folder = await mkdtemp(join(tmpdir(), 'gwg-ai-commercial-'))
  t.after(() => rm(folder, { force: true, recursive: true }))
  const requests = []
  const store = new LocalStore(folder)
  return {
    requests,
    store,
    env: { OPENAI_API_KEY: 'fixture-only' },
    fetch: async (_url, options) => {
      requests.push(JSON.parse(options.body))
      const item = responses.shift()
      assert(item, 'Unexpected provider call')
      return item
    },
  }
}
test('commercial priorities use exact prompt weights, preserve sample units and surface citation-only gaps and distinct publishers', async (t) => {
  const ctx = await context(t, [
    response('Rival. https://generated.example', [
      rival,
      publisher,
      'https://reviews.example/other',
    ]),
    response('Rival leads.', [publisher]),
    response('Acme and Rival.', [rival, publisher]),
    response('Acme.', [ours]),
  ])
  const gaps = await runReport(
    'ai.competitor-gaps',
    { ...base, prompts: [low, high], samples: 2, promptValues: values },
    ctx,
  )
  const { data } = gaps
  assert.equal(ctx.requests.length, 4)
  assert.doesNotMatch(
    JSON.stringify(ctx.requests),
    /promptValues|priorityPoints/,
  )
  assert.equal(data.gaps.length, 2)
  const [first, second] = data.commercial.opportunities
  assert.equal(first.prompt, high)
  assert.equal(first.priorityPoints, 50)
  assert.equal(first.mentionGapRate, 0)
  assert.equal(first.citationGapRate, 0.5)
  assert.equal(second.mentionGaps, 2)
  assert.equal(second.citationGaps, 1)
  assert.equal(second.priorityPoints, 4)
  assert.equal(data.citedSources.length, 1)
  assert.equal(data.citedSources[0].domain, 'reviews.example')
  assert.equal(data.citedSources[0].answers, 3)
  assert.deepEqual(data.citedSources[0].examples[0], {
    prompt: low,
    provider: 'openai',
    sample: 1,
    position: 2,
    url: 'https://reviews.example/rankings',
  })
  const raw = await ctx.store.read(data.savedSnapshot)
  assert.doesNotMatch(JSON.stringify(raw), /promptValues|priorityPoints/)
  const score = await runReport(
    'ai.visibility-score',
    { snapshot: data.savedSnapshot, promptValues: values },
    ctx,
  )
  assert.deepEqual(score.data.commercial, data.commercial)
  const brand = score.data.scorecard[0].entities[0]
  assert.equal(brand.citationRate, 0.25)
  assert.equal(brand.averageCitationPosition, 1)
  assert.equal(brand.observedCitations, 1)
  assert.equal(brand.citationAnswers, 4)
  assert.equal(ctx.requests.length, 4)
  const partial = await runReport(
    'ai.visibility-score',
    { snapshot: data.savedSnapshot, promptValues: [{ prompt: low, value: 0 }] },
    ctx,
  )
  assert.deepEqual(
    partial.data.commercial.opportunities.map((x) => x.priorityPoints),
    [0, null],
  )
  assert.equal(ctx.requests.length, 4)
})
test('unknown, repeated and negative prompt values fail before dispatch; paid safeguards remain in force', async (t) => {
  const ctx = await context(t, [])
  for (const id of ['ai.competitor-gaps', 'ai.visibility-score']) {
    assert(describeReport(id).inputSchema.properties.promptValues)
    for (const promptValues of [
      [values[1]],
      [values[0], values[0]],
      [{ prompt: low, value: -1 }],
    ]) {
      await assert.rejects(runReport(id, { ...base, promptValues }, ctx), {
        code: 'INVALID_INPUT',
      })
    }
    await assert.rejects(
      runReport(
        id,
        { ...base, allowPaid: false, promptValues: [values[0]] },
        ctx,
      ),
      { code: 'PAID_CONFIRMATION' },
    )
  }
  assert.equal(ctx.requests.length, 0)
})
test('unobserved searches and incomplete calls stay out of all denominators and historical flags', async (t) => {
  const ctx = await context(t, [
    response('Rival.', [], false),
    response('Acme.', [ours]),
    new Response('busy', { status: 429 }),
  ])
  const score = await runReport(
    'ai.visibility-score',
    { ...base, samples: 3, promptValues: [values[0]] },
    ctx,
  )
  assert.equal(score.data.evidenceCoverage.searchUnobserved, 1)
  assert.equal(score.data.evidenceCoverage.expected, 3)
  assert.equal(score.data.evidenceCoverage.included, 1)
  assert.equal(score.data.scorecard[0].entities[0].mentionRate, 1)
  assert.equal(score.data.scorecard[0].entities[0].citationRate, 1)
  assert.equal(score.data.commercial.opportunities[0].priorityPoints, null)
  const saved = await ctx.store.read(score.data.savedSnapshot)
  assert.equal(saved.data.samplingStats[0].samples, 1)
  saved.data.answers[1].incomplete = true
  const snapshot = await ctx.store.save(saved)
  const gaps = await runReport('ai.competitor-gaps', { snapshot }, ctx)
  assert.equal(gaps.coverage.status, 'unavailable')
  assert.deepEqual(gaps.data.gaps, [])
  assert.equal(gaps.data.evidenceCoverage.incomplete, 1)
  assert.equal(gaps.data.commercial.opportunities[0].mentionGapRate, null)
})
test('empty metadata and model-only answers can support mention counts but never negative citation or retrieval claims', async (t) => {
  const ctx = await context(t, [
    response('Rival.'),
    response('Acme.', [ours]),
    Response.json({ choices: [{ message: { content: 'Rival' } }] }),
  ])
  const score = await runReport(
    'ai.visibility-score',
    { ...base, samples: 2 },
    ctx,
  )
  const stats = (await ctx.store.read(score.data.savedSnapshot)).data
    .samplingStats[0].brand
  assert.equal(stats.citationRate, null)
  assert.equal(stats.citationSamples, 1)
  assert.equal(stats.mentionRate, 0.5)
  assert.equal(score.data.scorecard[0].entities[0].citationRate, null)
  assert.equal(score.data.scorecard[0].entities[0].observedCitations, 1)
  assert.equal(score.data.commercial.opportunities[0].citationGapRate, null)
  const model = await runReport(
    'ai.competitor-gaps',
    { ...base, mode: 'model-only' },
    ctx,
  )
  const m = (await ctx.store.read(model.data.savedSnapshot)).data
    .samplingStats[0].brand
  assert.equal(m.retrievedRate, null)
  assert.equal(m.citationRate, null)
  assert.equal(model.data.gaps.length, 1)
  assert.equal(model.data.gaps[0].citationEvidenceAvailable, false)
  assert.equal(model.data.citedSources.length, 0)
})
test('deployment comparisons use only a pre-deployment baseline and withhold missing, mismatched or partial evidence', async (t) => {
  const ctx = await context(t, [
    response('Acme.', [ours]),
    response('Acme.', [ours]),
    response('Rival.'),
    response('Rival.'),
  ])
  const a = await runReport('ai.prompt-run', { ...base, samples: 2 }, ctx)
  const b = await runReport('ai.prompt-run', { ...base, samples: 2 }, ctx)
  a.generatedAt = '2026-03-01T00:00:00.000Z'
  b.generatedAt = '2026-03-04T00:00:00.000Z'
  const baseline = await ctx.store.save(a)
  await ctx.store.save({ ...b, generatedAt: '2026-03-03T00:00:00.000Z' })
  const changedAt = '2026-03-02T00:00:00Z'
  async function compare() {
    const snapshot = await ctx.store.save(b)
    const out = await runReport(
      'ai.prompt-changes',
      { snapshot, changedAt },
      ctx,
    )
    assert.equal(out.data.previousSnapshot, baseline)
    assert.equal(out.data.rates[0].citationRate.delta, null)
    assert.deepEqual(out.data.changes.brandCitationLost, [])
    assert.match(out.coverage.reasons.join(' '), /causation/)
    return out.data
  }
  // Recompute even if an earlier version had cached incorrect rates.
  b.data.samplingStats[0].brand.citationRate = 0
  const matched = await compare()
  assert.equal(matched.rates[0].comparable, true)
  assert.equal(matched.rates[0].mentionRate.delta, -1)
  assert.equal(matched.changes.brandMentionLost.length, 1)
  b.data.answers[0].model = 'updated-version'
  const model = await compare()
  assert.equal(model.rates[0].comparable, false)
  assert.equal(model.rates[0].mentionRate.delta, null)
  b.data.answers[0].searchObserved = false
  const partial = await compare()
  assert.equal(partial.rates[0].samplesAfter, 1)
  assert.equal(partial.rates[0].mentionRate.delta, null)
  assert.deepEqual(partial.changes.brandMentionLost, [])
  assert.equal(ctx.requests.length, 4)
})

test('verification cannot turn missing attribution or unobserved search into false', async (t) => {
  const ctx = await context(t, [
    response('Rival.', [], false),
    response('Acme.'),
    response('Rival.', [rival]),
  ])
  const { data } = await runReport(
    'ai.prompt-run',
    { ...base, samples: 3, verifyCitations: true },
    ctx,
  )
  assert.deepEqual(
    data.answers.map((a) => a.brand.verified),
    [null, null, false],
  )
  assert.deepEqual(
    data.answers.map((a) => a.evidence.verifiedCitations),
    [null, null, []],
  )
  assert.equal(data.verification.checked, 0)
  assert.equal(data.samplingStats[0].samples, 2)
  assert.equal(data.samplingStats[0].brand.verifiedRate, null)
})
