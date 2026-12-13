import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalStore, runReport } from '../dist/index.js'
import { report } from '../dist/model.js'
import { reviewAnswers } from '../dist/reports/competitor-answers.js'

const question = 'Which tracker fits small teams?'
const domains = ['us.test', 'rival.test']
const own = 'https://us.test/start'
const source = { url: 'https://help.rival.test/pricing', spans: 2 }

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'gwg-citation-review-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const store = new LocalStore(temp)
  const read = async (result, prompt = question) =>
    reviewAnswers(await store.save(result), prompt, domains, {
      store,
      env: {},
      fetch: () => assert.fail('unexpected fetch during review'),
    })
  return { read, store }
}

function answer(sample, changes = {}) {
  return {
    provider: 'openai',
    sample,
    prompt: question,
    mode: 'search',
    searchObserved: true,
    incomplete: false,
    evidence: { citedSources: [source], verifiedCitations: null },
    ...changes,
  }
}

function saved(samples, answers) {
  return report('ai.prompt-changes', {
    brand: { name: 'Us', domain: domains[0] },
    providers: ['openai'],
    prompts: [{ text: question }],
    mode: 'search',
    answers,
    samples,
  })
}

test('saved search output counts unique provider samples without generated, retrieved or raw answer text', async (t) => {
  const { read } = await fixture(t)
  const run = await runReport(
    'ai.prompt-run',
    {
      brand: 'Us',
      domain: domains[0],
      prompts: [question],
      providers: ['openai'],
      samples: 2,
      mode: 'search',
      allowPaid: true,
    },
    {
      env: { OPENAI_API_KEY: 'fixture' },
      fetch: async () =>
        Response.json({
          status: 'completed',
          output: [
            {
              type: 'web_search_call',
              action: {
                type: 'search',
                queries: ['trackers'],
                sources: [{ url: own }],
              },
            },
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: 'Private example https://us.test/start',
                  annotations: [
                    source.url,
                    'https://rival.test/info',
                    'https://notus.test/',
                  ].map((url) => ({
                    type: 'url_citation',
                    url,
                    start_index: 0,
                    end_index: 7,
                  })),
                },
              ],
            },
          ],
        }),
    },
  )
  const result = await read(run)
  assert.equal(result.generatedAt, run.generatedAt)
  assert.deepEqual(result.domains, [
    { domain: domains[0], citedSamples: 0, verifiedSamples: 0 },
    { domain: domains[1], citedSamples: 2, verifiedSamples: 0 },
  ])
  assert.equal(result.expectedSamples, 2)
  assert.equal(result.matchedSamples, 2)
  assert.equal(result.samples[1].pointer, '/data/answers/1/evidence')
  assert.doesNotMatch(JSON.stringify(result), /Private|https:|trackers/)
  const other = await read(run, question.toLowerCase())
  assert.equal(other.matchedSamples, 0)
  assert.match(other.limitations.join(' '), /No exact prompt/)
})

test('unobserved, duplicated, ambiguous and invalid samples never support a domain claim', async (t) => {
  const { read } = await fixture(t)
  const run = saved(10, [
    answer(1),
    answer(1),
    answer(2, { mode: 'model-only' }),
    answer(3, { incomplete: true }),
    answer(4, { searchObserved: false }),
    answer(5, {
      evidence: undefined,
      citedDomains: domains,
      citations: [source.url],
      brand: { cited: true },
      competitors: {},
    }),
    answer(6, {
      evidence: {
        citedSources: [
          source,
          { url: 'https://vertexaisearch.cloud.google.com/hidden', spans: 1 },
        ],
      },
    }),
    answer(7, { evidence: { citedSources: [{ ...source, spans: 0 }] } }),
    answer(8, {
      evidence: {
        citedSources: [{ url: 'https://secret@us.test/', spans: 1 }],
      },
    }),
    answer(9, { evidence: { citedSources: [], generatedUrls: [source.url] } }),
    answer(10),
    answer(11),
    answer(1, { provider: 'gemini' }),
    answer(1, { prompt: 'Other?' }),
  ])
  const result = await read(run)
  assert.equal(result.expectedSamples, 10)
  assert.equal(result.matchedSamples, 1)
  assert.equal(result.samples[0].sample, 10)
  assert.equal(result.domains[1].citedSamples, 1)
  assert.match(result.limitations.join(' '), /partial/)
  run.data.capture = { kind: 'manual' }
  assert.equal((await read(run)).matchedSamples, 0)
})

test('verification requires the same cited URL, brand domain and a successful final destination', async (t) => {
  const { read } = await fixture(t)
  const verified = {
    url: own,
    finalUrl: 'https://site.us.test/final',
    status: 200,
    matchesPage: false,
  }
  const run = saved(
    5,
    [
      verified,
      { ...verified, url: 'https://us.test/unrelated' },
      { ...verified, status: 404 },
      { ...verified, finalUrl: source.url },
      { ...verified, url: source.url, finalUrl: source.url },
    ].map((v, i) =>
      answer(i + 1, {
        evidence: {
          citedSources: [{ url: own, spans: 1 }, source],
          verifiedCitations: [v],
        },
      }),
    ),
  )
  const result = await read(run)
  assert.equal(result.matchedSamples, 5)
  assert.deepEqual(
    result.domains.map((d) => d.verifiedSamples),
    [1, 0],
  )
  assert.match(result.method, /factual support/)
  assert.deepEqual(result.limitations, [])
})

test('missing, wrong-kind and oversize schedules stop at the local snapshot boundary', async (t) => {
  const { read, store } = await fixture(t)
  await assert.rejects(
    reviewAnswers('snapshot-missing', question, domains, { store }),
    { code: 'SNAPSHOT_MISSING' },
  )
  await assert.rejects(read(report('ai.answer-compare', {})), {
    code: 'SNAPSHOT_MISSING',
  })
  await assert.rejects(read(saved(11, [])), { code: 'SNAPSHOT_MISSING' })
  await assert.rejects(
    reviewAnswers('snapshot-missing', question, domains, {}),
    { code: 'STORE_UNAVAILABLE' },
  )
})
