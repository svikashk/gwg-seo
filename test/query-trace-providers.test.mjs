import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'
import { askLlm } from '../dist/providers/llm.js'

const env = {
  OPENAI_API_KEY: 'fixture',
  ANTHROPIC_API_KEY: 'fixture',
  PERPLEXITY_API_KEY: 'fixture',
  GEMINI_API_KEY: 'fixture',
}
const prompt = 'Which calendars sync offline?'
const text = 'Acme supports offline changes.'
const url = 'https://calendar.example/guide'
const message = {
  type: 'message',
  content: [
    {
      type: 'output_text',
      text,
      annotations: [
        { type: 'url_citation', url, start_index: 0, end_index: 4 },
      ],
    },
  ],
}
const openaiBlock = (values) => ({
  type: 'web_search_call',
  action: { type: 'search', queries: values, sources: [{ url }] },
})
const anthropicBlock = (query) => ({
  type: 'server_tool_use',
  name: 'web_search',
  input: { query },
})
const perplexityBlock = (queries) => ({
  type: 'search_results',
  queries,
  results: [{ url }],
})
const payloads = {
  openai: (values) => ({ output: [openaiBlock(values), message] }),
  anthropic: (values) => ({
    content: [
      ...values.map(anthropicBlock),
      {
        type: 'web_search_tool_result',
        content: [{ type: 'web_search_result', url }],
      },
      {
        type: 'text',
        text,
        citations: [{ type: 'web_search_result_location', url }],
      },
    ],
  }),
  perplexity: (values) => ({ output: [perplexityBlock(values), message] }),
  gemini: (values) => ({
    candidates: [
      {
        content: { parts: [{ text }] },
        groundingMetadata: {
          webSearchQueries: values,
          groundingChunks: [{ web: { uri: url } }],
          groundingSupports: [
            { segment: { text }, groundingChunkIndices: [0] },
          ],
        },
      },
    ],
  }),
}
const answer = (provider, body, mode = 'search') =>
  askLlm(
    provider,
    prompt,
    undefined,
    { env, fetch: async () => Response.json(body) },
    { mode },
  )
const all = Object.entries(payloads)
test('four provider fixtures preserve complete query strings without merging long prefixes or losing citations', async () => {
  const shared = 's'.repeat(300)
  for (const [provider, build] of all) {
    const body = build([
      `${shared}a`,
      `${shared}b`,
      ' calendar ',
      'calendar',
      'Calendar',
      'team  calendar',
      'team calendar',
      '',
      null,
      {},
      '\ud800',
    ])
    const a = await answer(provider, body)
    assert.deepEqual(
      a.searchQueries,
      ['calendar', 'Calendar', 'team  calendar', 'team calendar'],
      provider,
    )
    assert.equal(a.queryTraceLimited, true, provider)
    assert.equal(a.incomplete, false, provider)
    assert.equal(a.text, text)
    assert.deepEqual(a.citations, [url])
    assert.equal(a.retrievedSources[0].url, url)
    const boundary = await answer(
      provider,
      build([shared, '🔥'.repeat(150), shared]),
    )
    assert.deepEqual(boundary.searchQueries, [shared, '🔥'.repeat(150)])
    assert.equal(boundary.queryTraceLimited, undefined)
  }
})
test('an omitted or malformed provider trace never becomes a disclosed zero', async () => {
  for (const [provider, build] of all) {
    const missing = await answer(provider, build([]))
    assert.equal(missing.searchQueries, null, provider)
    assert.equal(missing.queryTraceLimited, undefined)
    const bad = await answer(provider, build([{}, '  ']))
    assert.equal(bad.searchQueries, null, provider)
    assert.equal(bad.queryTraceLimited, true)
    assert.equal(bad.incomplete, false)
    const malformed = await answer(
      provider,
      build(provider === 'anthropic' ? [['unexpected array']] : 'not a list'),
    )
    assert.equal(malformed.searchQueries, null, provider)
    assert.equal(malformed.queryTraceLimited, true)
  }
})
test('query limits count distinct disclosures while usage counts search calls separately', async () => {
  const values = Array.from({ length: 30 }, (_, i) => `calendar ${i}`)
  for (const [provider, build] of all) {
    const exact = await answer(provider, build([...values, values[0]]))
    assert.deepEqual(exact.searchQueries, values)
    assert.equal(exact.queryTraceLimited, undefined)
    assert.equal(
      exact.searchCalls,
      { openai: 1, anthropic: 31, gemini: null, perplexity: 1 }[provider],
    )
    const limited = await answer(provider, build([...values, 'one more']))
    assert.deepEqual(limited.searchQueries, values)
    assert.equal(limited.queryTraceLimited, true)
    assert.equal(limited.incomplete, false)
  }
  const hidden = await answer(
    'gemini',
    payloads.gemini(['one more', 'x'.repeat(320)]),
    'model-only',
  )
  assert.equal(hidden.searchQueries, null)
  assert.equal(hidden.searchCalls, 0)
  assert.equal(hidden.queryTraceLimited, undefined)
})
test('a second undisclosed block keeps the first trace partial and duplicate singular fields count once', async () => {
  const block = openaiBlock(['first', 'first'])
  block.action.query = 'first'
  const response = await answer('openai', {
    output: [
      block,
      {
        type: 'web_search_call',
        action: { type: 'open_page', query: 'ignored' },
      },
      message,
    ],
  })
  assert.deepEqual(response.searchQueries, ['first'])
  assert.equal(response.searchCalls, 1)
  assert.equal(response.queryTraceLimited, undefined)
  const cases = {
    openai: { output: [block, openaiBlock(undefined), message] },
    perplexity: {
      output: [perplexityBlock(['first']), perplexityBlock([]), message],
    },
    anthropic: payloads.anthropic([undefined, 'first']),
  }
  for (const [provider, body] of Object.entries(cases)) {
    const a = await answer(provider, body)
    assert.deepEqual(a.searchQueries, ['first'])
    assert.equal(a.searchCalls, 2)
    assert.equal(a.queryTraceLimited, true)
    assert.equal(a.incomplete, false)
  }
})
test('discarded response blocks and contradictory counters cannot supply complete search counts', async () => {
  for (const provider of ['openai', 'perplexity', 'anthropic']) {
    const body = payloads[provider](['first'])
    const blocks = body.output ?? body.content
    blocks.push(
      ...Array.from({ length: provider === 'anthropic' ? 500 : 200 }, () => ({
        type: 'ignored',
      })),
    )
    const a = await answer(provider, body)
    assert.equal(a.incomplete, true)
    assert.equal(a.searchCalls, null)
    assert.equal(a.queryTraceLimited, true)
  }
  for (const count of [-1, 0, 1.5, 'one']) {
    const examples = {
      anthropic: { server_tool_use: { web_search_requests: count } },
      perplexity: { tool_calls_details: { search_web: { invocation: count } } },
    }
    for (const [provider, usage] of Object.entries(examples)) {
      const a = await answer(provider, {
        ...payloads[provider](['first']),
        usage,
      })
      assert.equal(a.searchCalls, null)
      assert.equal(a.queryTraceLimited, true)
      assert.deepEqual(a.searchQueries, ['first'])
      assert.equal(a.incomplete, false)
    }
  }
})
test('a limited provider trace reaches the answer without invalidating the independent annotation', async () => {
  const result = await runReport(
    'ai.prompt-run',
    {
      brand: 'Acme',
      domain: 'calendar.example',
      prompts: [prompt],
      providers: ['openai'],
      mode: 'search',
      allowPaid: true,
    },
    {
      env,
      fetch: async () =>
        Response.json(payloads.openai(['x'.repeat(301), 'business calendar'])),
    },
  )
  const a = result.data.answers[0]
  assert.equal(a.queryTraceLimited, true)
  assert.deepEqual(a.queryFanOut, ['business calendar'])
  assert.equal(a.incomplete, false)
  assert.equal(a.brand.cited, true)
  assert.equal(a.brand.mentioned, true)
})

test('a malformed Gemini trace alone cannot establish an observed search', async () => {
  const result = await runReport(
    'ai.prompt-run',
    {
      brand: 'Acme',
      domain: 'calendar.example',
      prompts: [prompt],
      providers: ['gemini'],
      mode: 'search',
      allowPaid: true,
    },
    {
      env,
      fetch: async () =>
        Response.json({
          candidates: [
            {
              content: { parts: [{ text }] },
              groundingMetadata: { webSearchQueries: [{ invalid: true }] },
            },
          ],
        }),
    },
  )
  const a = result.data.answers[0]
  assert.equal(a.queryTraceLimited, true)
  assert.equal(a.queryFanOut, null)
  assert.equal(a.searchCalls, null)
  assert.equal(a.searchObserved, false)
  assert.equal(result.data.samplingStats.length, 0)
  assert.equal(result.coverage.status, 'unavailable')
})
