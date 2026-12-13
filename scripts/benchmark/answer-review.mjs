// Local T3 replay. No model access, customer records or outbound requests.
// Run after npm run build with node scripts/benchmark/answer-review.mjs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore, runReport } from '../../dist/index.js'

const prompts = [
  'Which software schedules museum field trips?',
  'How can a school manage a bus waitlist?',
  'Which booking tools handle timed entry?',
  'Compare workshop booking platforms for a library.',
  'What tools collect parent permission slips?',
  'Which ticketing options offer school discounts?',
  'Which systems can limit student group sizes?',
  'What software assigns volunteer tour guides?',
  'Which booking systems synchronize staff calendars?',
  'How can a summer camp reserve classrooms?',
]
const providers = {
  'api.openai.com': 'openai',
  'api.anthropic.com': 'anthropic',
  'generativelanguage.googleapis.com': 'gemini',
  'api.perplexity.ai': 'perplexity',
}
const plan = {
  brand: 'Northquay',
  domain: 'northquay.example',
  competitors: [{ name: 'Redpeak', domain: 'redpeak.example' }],
  prompts,
  providers: Object.values(providers),
  samples: 3,
  mode: 'search',
}
const env = {
  OPENAI_API_KEY: 'mock-openai',
  ANTHROPIC_API_KEY: 'mock-anthropic',
  GEMINI_API_KEY: 'mock-gemini',
  PERPLEXITY_API_KEY: 'mock-perplexity',
  GWG_SEO_TELEMETRY: '0',
}
const key = ({ prompt, provider, sample }) =>
  JSON.stringify([prompt, provider, sample])
const rate = (n, d) => Number((n / d).toFixed(3))

// One character per repetition. These labels determine the source payload,
// independently of report output, and include both citation-only and text-only hits.
const mentions = [
  '111',
  '110',
  '101',
  '010',
  '100',
  '000',
  '111',
  '000',
  '011',
  '011',
]
const citations = [
  '010',
  '111',
  '000',
  '110',
  '001',
  '101',
  '011',
  '100',
  '111',
  '000',
]

function fixture(partial) {
  const slots = new Map()
  for (const [p, prompt] of prompts.entries()) {
    for (const [engine, provider] of plan.providers.entries()) {
      for (let i = 0; i < plan.samples; i++) {
        const j = (p + engine) % prompts.length
        const slot = { prompt, provider, sample: i + 1 }
        const fault =
          partial && i === 2
            ? {
                0: 'missing',
                1: 'truncated',
                2: 'unobserved',
                9: 'no-annotations',
              }[j]
            : undefined
        const mentioned = mentions[j][i] === '1'
        const cited = citations[j][i] === '1'
        const generated = 'https://notes.example/draft'
        const text =
          (mentioned ? 'Northquay' : 'Redpeak') +
          ' offers school bookings. ' +
          generated
        const attached = cited
          ? 'https://northquay.example/guide'
          : 'https://redpeak.example/guide'
        const retrieved = 'https://northquay.example/pricing'
        slots.set(key(slot), {
          ...slot,
          fault,
          mentioned,
          cited,
          generated,
          text,
          attached,
          retrieved,
        })
      }
    }
  }
  return slots
}

// Keep provider-specific evidence types intact through the actual four parsers.
function payload({ provider, text, retrieved, attached, fault }) {
  const query = 'school group reservations'
  const truncated = fault === 'truncated'
  const searched = fault !== 'unobserved'
  const sources = searched ? [retrieved, attached] : []
  const links = searched && fault !== 'no-annotations' ? [attached] : []
  if (provider === 'gemini')
    return {
      candidates: [
        {
          finishReason: truncated ? 'MAX_TOKENS' : 'STOP',
          content: { parts: [{ text }] },
          groundingMetadata: {
            webSearchQueries: searched ? [query] : [],
            groundingChunks: sources.map((uri) => ({ web: { uri } })),
            groundingSupports: links.map(() => ({
              segment: { text },
              groundingChunkIndices: [1],
            })),
          },
        },
      ],
    }
  if (provider === 'anthropic')
    return {
      stop_reason: truncated ? 'max_tokens' : 'end_turn',
      content: [
        ...(searched
          ? [
              { type: 'server_tool_use', name: 'web_search', input: { query } },
              {
                type: 'web_search_tool_result',
                content: sources.map((url) => ({
                  type: 'web_search_result',
                  url,
                })),
              },
            ]
          : []),
        {
          type: 'text',
          text,
          citations: links.map((url) => ({
            type: 'web_search_result_location',
            url,
          })),
        },
      ],
    }
  const results = sources.map((url) => ({ url }))
  const search =
    provider === 'openai'
      ? {
          type: 'web_search_call',
          status: 'completed',
          action: { type: 'search', queries: [query], sources: results },
        }
      : { type: 'search_results', queries: [query], results }
  return {
    status: truncated ? 'incomplete' : 'completed',
    output: [
      ...(searched ? [search] : []),
      {
        type: 'message',
        content: [
          {
            type: 'output_text',
            text,
            annotations: links.map((url) => ({
              type: 'url_citation',
              url,
              start_index: 0,
              end_index: 7,
            })),
          },
        ],
      },
    ],
  }
}

function verifyAnswers(data, slots, eligible) {
  const remaining = new Set(slots.keys())
  for (const f of data.failures) {
    assert.ok(remaining.delete(key(f)))
    assert.equal(slots.get(key(f)).fault, 'missing')
  }
  for (const row of data.answers) {
    assert.ok(remaining.delete(key(row)))
    const t = slots.get(key(row))
    assert.notEqual(t.fault, 'missing')
    assert.equal(row.brand.mentioned, t.mentioned)
    assert.equal(row.incomplete, t.fault === 'truncated')
    assert.equal(row.searchObserved, t.fault !== 'unobserved')
    assert.deepEqual(row.evidence.generatedUrls, [t.generated])
    const searched = t.fault !== 'unobserved'
    const citations =
      searched && t.fault !== 'no-annotations' ? [t.attached] : []
    assert.deepEqual(
      row.evidence.retrievedSources.map((r) => r.url),
      searched ? [t.retrieved, t.attached] : [],
    )
    assert.deepEqual(
      row.evidence.citedSources.map((r) => r.url),
      citations,
    )
    assert.deepEqual(row.citations, citations)
    assert.equal(row.brand.verified, null)
    assert.equal(row.evidence.verifiedCitations, null)
    if (citations.length) assert.equal(row.brand.cited, t.cited)
  }
  assert.equal(remaining.size, 0)
  const pairs = new Set()
  for (const group of data.samplingStats) {
    pairs.add(JSON.stringify([group.prompt, group.provider]))
    const rows = eligible.filter(
      (t) => t.provider === group.provider && t.prompt === group.prompt,
    )
    const hits = rows.filter((t) => t.mentioned).length
    const cited = rows.filter((t) => t.cited).length
    assert.equal(group.samples, rows.length)
    assert.equal(group.brand.mentions, hits)
    assert.equal(group.brand.unstable, hits > 0 && hits < rows.length)
    assert.equal(group.brand.mentionRate, rate(hits, rows.length))
    assert.equal(
      group.brand.citationRate,
      rows.some((t) => t.fault) ? null : rate(cited, rows.length),
    )
    assert.equal(group.brand.verifiedRate, null)
  }
  assert.equal(pairs.size, 40)
  assert.equal(data.samplingStats.length, 40)
}

async function run(store, partial) {
  const slots = fixture(partial)
  const attempts = new Map()
  const eligible = [...slots.values()].filter(
    (t) => !t.fault || t.fault === 'no-annotations',
  )
  const ctx = {
    store,
    env,
    fetch: async (url, init) => {
      const provider = providers[new URL(url).hostname]
      const request = JSON.parse(init.body)
      const prompt =
        request.input ??
        request.messages?.[0]?.content ??
        request.contents?.[0]?.parts[0]?.text
      const pair = JSON.stringify([prompt, provider])
      const sample = (attempts.get(pair) ?? 0) + 1
      attempts.set(pair, sample)
      const slot = slots.get(key({ provider, prompt, sample }))
      assert.ok(slot)
      if (slot.fault === 'missing') return new Response(null, { status: 400 })
      return Response.json(payload(slot))
    },
  }
  // The engine routes every request to the in-memory responder above.
  const result = await runReport(
    'ai.prompt-run',
    { ...plan, allowPaid: true },
    ctx,
  )
  assert.equal(attempts.size, 40)
  assert.ok([...attempts.values()].every((n) => n === 3))
  assert.equal(result.data.skippedCalls, 0)
  verifyAnswers(result.data, slots, eligible)
  const snapshot = await store.save(result)
  const score = async (review) =>
    (
      await runReport(
        'ai.visibility-score',
        { snapshot, ...(review ? { review } : {}) },
        { store, env: {}, fetch: globalThis.fetch },
      )
    ).data
  const data = await score()
  const coverage = data.evidenceCoverage
  assert.equal(coverage.expected, 120)
  assert.equal(coverage.received, partial ? 116 : 120)
  assert.equal(coverage.included, partial ? 108 : 120)
  assert.equal(coverage.incomplete, partial ? 4 : 0)
  assert.equal(coverage.searchUnobserved, partial ? 4 : 0)
  assert.equal(coverage.citationAnswers, partial ? 104 : 120)
  for (const { provider, entities } of data.scorecard) {
    const selected = eligible.filter(
      (t) => provider === 'all' || t.provider === provider,
    )
    const brand = entities[0]
    const hits = selected.filter((t) => t.mentioned).length
    const cited = selected.filter((t) => !t.fault && t.cited).length
    assert.equal(brand.answers, selected.length)
    assert.equal(brand.mentions, hits)
    assert.equal(brand.mentionRate, rate(hits, selected.length))
    assert.equal(brand.observedCitations, cited)
    assert.equal(
      brand.citationRate,
      partial ? null : rate(cited, selected.length),
    )
  }
  const brand = data.scorecard[0].entities[0]
  const output = {
    expected: coverage.expected,
    received: coverage.received,
    failed: result.data.failures.length,
    incomplete: coverage.incomplete,
    searchUnobserved: coverage.searchUnobserved,
    included: coverage.included,
    mentions: brand.mentions,
    mentionRate: brand.mentionRate,
    groupsWithVaryingMentions: result.data.samplingStats.filter(
      (g) => g.brand.unstable,
    ).length,
    citationAnswers: coverage.citationAnswers,
    brandCitations: brand.observedCitations,
    citationRate: brand.citationRate,
    citedUrls: [
      ...new Set(result.data.answers.flatMap((a) => a.citations)),
    ].sort(),
  }
  const selection = { seed: 't3-fixed', size: 20 }
  const first = (await score(selection)).review
  const again = (await score(selection)).review
  assert.deepEqual(first.rows, again.rows)
  assert.equal(first.rows.length, 20)
  assert.equal(new Set(first.rows.map(key)).size, 20)
  assert.equal(new Set(first.rows.map((r) => r.id)).size, 20)
  assert.equal(first.eligible, eligible.length)
  assert.equal(first.mentions.compared, 0)
  assert.equal(first.mentions.accuracy, null)
  const labels = first.rows.map((row) => {
    const t = eligible.find((t) => key(t) === key(row))
    assert.ok(t)
    assert.equal(row.excerpt, t.text)
    assert.equal(row.excerptComplete, true)
    return {
      id: row.id,
      mentioned: t.mentioned,
      cited: t.fault ? null : t.cited,
    }
  })
  const review = (await score({ ...selection, labels })).review
  for (const [metric, n] of [
    ['mentions', 20],
    ['citations', labels.filter((t) => t.cited !== null).length],
  ]) {
    assert.equal(review[metric].compared, n)
    assert.equal(review[metric].agreements, n)
    assert.equal(review[metric].disagreements, 0)
    assert.equal(review[metric].accuracy, 1)
  }
  // Reverse spreadsheet order, flip one decision and abstain once.
  // This detects a scorer matching labels by row number or dropping dissent.
  const labelsCsv = [
    'id,mentioned,cited',
    ...labels
      .map(({ id, mentioned }, i) =>
        [id, i === 0 ? !mentioned : i === 1 ? '' : mentioned, ''].join(','),
      )
      .reverse(),
  ].join('\n')
  const dissent = (await score({ ...selection, labelsCsv })).review.mentions
  assert.equal(dissent.compared, 19)
  assert.equal(dissent.abstained, 1)
  assert.equal(dissent.agreements, 18)
  assert.deepEqual(dissent.disagreementsById, [labels[0].id])
  return {
    ...output,
    fixtureReview: {
      // Slot selection is stable even though local snapshot IDs change.
      slotDigest: createHash('sha256')
        .update(JSON.stringify(first.rows.map(key)))
        .digest('hex'),
      ...selection,
      mentionMatches: review.mentions.agreements,
      citationMatches: review.citations.agreements,
      citationUnmeasured: review.citations.unmeasured,
      reversedCsv: {
        compared: dissent.compared,
        disagreements: dissent.disagreements,
        abstained: dissent.abstained,
      },
    },
  }
}

const scratch = await mkdtemp(join(tmpdir(), 'gwg-answer-replay-'))
const original = globalThis.fetch
let attempts = 0
globalThis.fetch = async () => {
  attempts++
  throw Error('Outbound requests disabled in offline benchmark')
}
try {
  const store = new LocalStore(scratch)
  const complete = await run(store, false)
  const partial = await run(store, true)
  assert.equal(attempts, 0)
  console.log(
    JSON.stringify(
      {
        scope:
          'Fictional responses and scripted labels only. No human review, live visibility, URL verification or traffic measurement.',
        prompts: prompts.length,
        samples: plan.samples,
        providers: plan.providers,
        outboundRequests: attempts,
        distinctions: {
          generatedOnly: 'https://notes.example/draft',
          retrievedOnly: 'https://northquay.example/pricing',
          verified: null,
        },
        complete,
        partial,
      },
      null,
      2,
    ),
  )
} finally {
  globalThis.fetch = original
  await rm(scratch, { force: true, recursive: true })
}
