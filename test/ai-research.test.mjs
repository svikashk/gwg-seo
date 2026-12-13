import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { describeReport, LocalStore, runReport } from '../dist/index.js'

const input = {
  brand: 'Acme',
  domain: 'acme.example',
  competitors: [{ name: 'Rival', domain: 'rival.example' }],
  providers: ['openai'],
  prompts: ['Best project tracker?'],
  mode: 'search',
  allowPaid: true,
}
const env = {
  OPENAI_API_KEY: 'mock-openai',
  ANTHROPIC_API_KEY: 'mock-anthropic',
  GEMINI_API_KEY: 'mock-gemini',
  PERPLEXITY_API_KEY: 'mock-perplexity',
  DATAFORSEO_LOGIN: 'mock',
  DATAFORSEO_PASSWORD: 'mock',
}
const response = (text, urls = [], sources = [], queries = ['trackers']) => ({
  status: 'completed',
  usage: { input_tokens: 100, output_tokens: 20 },
  output: [
    {
      type: 'web_search_call',
      action: {
        type: 'search',
        queries,
        sources: sources.map((url) => ({ url })),
      },
    },
    {
      type: 'message',
      content: [
        {
          type: 'output_text',
          text,
          annotations: urls.map((url, i) => ({
            type: 'url_citation',
            url,
            start_index: i * 5,
            end_index: i * 5 + 4,
          })),
        },
      ],
    },
  ],
})
async function local(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-ai-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return new LocalStore(dir)
}
test('preview prices repeated sampling, judge calls and both Google surfaces without secrets or requests', async () => {
  let calls = 0
  const ctx = {
    env: {},
    fetch: () => {
      calls++
      throw Error()
    },
  }
  const plan = {
    ...input,
    providers: ['openai', 'anthropic', 'gemini', 'perplexity'],
    judge: { provider: 'anthropic' },
    samples: 3,
    googleAi: { aiOverview: true, aiMode: true },
  }
  const { data } = await runReport(
    'ai.prompt-run',
    { ...plan, estimateOnly: true },
    ctx,
  )
  assert.equal(data.estimatedCost.paidCalls, 26)
  assert.equal(data.estimatedCost.lines.length, 7)
  assert(data.estimatedCost.high > data.estimatedCost.low)
  await assert.rejects(
    runReport('ai.prompt-run', { ...plan, allowPaid: false }, ctx),
    (e) =>
      e.code === 'PAID_CONFIRMATION' &&
      /26 paid calls/.test(e.message) &&
      e.message.includes('$'),
  )
  for (const missing of [
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'DATAFORSEO_PASSWORD',
  ]) {
    await assert.rejects(
      runReport('ai.prompt-run', plan, {
        ...ctx,
        env: { ...env, [missing]: '' },
      }),
      { code: 'CREDENTIAL_MISSING' },
    )
  }
  await assert.rejects(
    runReport(
      'ai.prompt-run',
      { ...plan, prompts: Array.from({ length: 25 }, (_, i) => `test ${i}`) },
      ctx,
    ),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(
    runReport('ai.prompt-run', { ...input, competitors: ['ACME'] }, ctx),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(
    runReport(
      'ai.citations',
      { fresh: { brand: 'Acme', prompts: input.prompts }, allowPaid: true },
      { ...ctx, env, store: { ids: async () => [] } },
    ),
    { code: 'INVALID_INPUT' },
  )
  assert.equal(calls, 0)
  assert(describeReport('ai.fact-check').inputSchema.properties.facts)
})
test('search tools record different evidence and query fan-out, never converting generated links into citations', async () => {
  const urls = [
    'https://review.example/article',
    'https://acme.example/guide',
    'https://acme.example/guide',
  ]
  const data = response(
    'Rival and Acme. Details https://acme.example/invented',
    urls,
    ['https://rival.example/category'],
    ['software', 'software', 'pricing'],
  )
  const requests = []
  const r = await runReport(
    'ai.prompt-run',
    {
      ...input,
      maxSearches: 2,
      providers: ['openai', 'anthropic', 'perplexity', 'gemini'],
    },
    {
      env,
      fetch: async (url, opts) => {
        const body = JSON.parse(opts.body)
        assert.equal(opts.redirect, 'error')
        requests.push({ url, body })
        if (url.includes('openai')) return Response.json(data)
        if (url.includes('anthropic'))
          return Response.json({
            content: [
              {
                type: 'server_tool_use',
                name: 'web_search',
                input: { query: 'tracker reviews' },
              },
              {
                type: 'web_search_tool_result',
                content: [{ type: 'web_search_result', url: urls[0] }],
              },
              {
                type: 'text',
                text: 'Acme',
                citations: [
                  { type: 'web_search_result_location', url: urls[1] },
                ],
              },
            ],
            stop_reason: 'end_turn',
          })
        if (url.includes('perplexity'))
          return Response.json({
            output: [
              {
                type: 'search_results',
                queries: ['project app'],
                results: [{ url: urls[1] }],
              },
              data.output[1],
            ],
            usage: { cost: { total_cost: 0.01 } },
          })
        return Response.json({
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ text: 'Acme' }] },
              groundingMetadata: {
                webSearchQueries: ['tracker'],
                groundingChunks: [
                  { web: { uri: urls[0], title: 'acme.example' } },
                  {
                    web: {
                      uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/123',
                      title: 'acme.example',
                    },
                  },
                ],
                groundingSupports: [
                  { segment: { text: 'Acme' }, groundingChunkIndices: [0] },
                ],
              },
            },
          ],
        })
      },
    },
  )
  assert.equal(requests.length, 4)
  const by = Object.fromEntries(r.data.answers.map((a) => [a.provider, a]))
  assert.equal(
    requests.find((x) => x.url.includes('openai')).body.max_tool_calls,
    2,
  )
  assert.equal(
    requests.find((x) => x.url.includes('anthropic')).body.tools[0].max_uses,
    2,
  )
  assert.deepEqual(by.openai.queryFanOut, ['software', 'pricing'])
  assert.deepEqual(by.openai.evidence.generatedUrls, [
    'https://acme.example/invented',
  ])
  assert.equal(by.openai.evidence.citedSources[1].spans, 2)
  assert.equal(by.openai.brand.citationPosition, 2)
  assert.equal(by.openai.competitors.Rival.retrieved, true)
  assert.equal(by.openai.competitors.Rival.cited, false)
  assert.equal(by.openai.brand.verified, null)
  assert.deepEqual(by.anthropic.queryFanOut, ['tracker reviews'])
  assert.equal(by.anthropic.brand.cited, true)
  assert.equal(by.gemini.brand.cited, false)
  assert.equal(by.gemini.brand.retrieved, true)
  assert.equal(r.data.usage.gemini.searches, null)
  assert.equal(r.data.usage.perplexity.providerReportedCostUsd, 0.01)
  assert(!JSON.stringify(r).includes('mock-'))
})
test('citation verification follows only permitted redirects on the brand host and distinguishes other pages', async (t) => {
  const paths = []
  const server = createServer((req, res) => {
    paths.push(req.url)
    if (req.url === '/robots.txt')
      return res.end('User-agent: *\nDisallow: /blocked\n')
    if (req.url === '/link')
      return res.writeHead(301, { Location: '/pricing' }).end()
    if (req.url === '/away')
      return res.writeHead(302, { Location: 'https://offsite.invalid/' }).end()
    if (req.url === '/dead') return res.writeHead(404).end()
    res.end('page')
  })
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  )
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  const ctx = {
    network: { allowPrivate: true },
    env,
    fetch: async () =>
      Response.json(
        response(
          'Acme',
          ['/link', '/other', '/dead', '/blocked', '/away'].map(
            (path) => url + path,
          ),
        ),
      ),
  }
  const r = await runReport(
    'ai.prompt-run',
    {
      ...input,
      domain: '127.0.0.1',
      page: `${url}/pricing`,
      verifyCitations: true,
    },
    ctx,
  )
  assert.equal(r.data.verification.checked, 5)
  assert.equal(r.data.verification.confirmed, 2)
  assert.deepEqual(
    r.data.answers[0].evidence.verifiedCitations.map((c) => c.matchesPage),
    [true, false],
  )
  assert.deepEqual(
    r.data.verification.failed.map((x) => x.reason),
    ['HTTP 404', 'ROBOTS_DISALLOWED', 'OFF_DOMAIN'],
  )
  assert(!paths.includes('/blocked'))
})
test('multiple samples exclude provider failures, safety blocks, incomplete text and search errors from rates', async () => {
  let i = 0
  const ctx = {
    env,
    fetch: async (url) => {
      if (url.includes('anthropic'))
        return Response.json({
          stop_reason: 'max_tokens',
          content: [{ type: 'text', text: 'short' }],
        })
      if (url.includes('googleapis'))
        return Response.json({
          candidates: [
            {
              finishReason: 'SAFETY',
              content: { parts: [{ text: 'blocked material' }] },
            },
          ],
        })
      i++
      if (i === 3) return new Response('secret', { status: 429 })
      return Response.json(response(i === 1 ? 'Acme' : 'Rival'))
    },
  }
  const r = await runReport(
    'ai.prompt-run',
    { ...input, samples: 3, providers: ['anthropic', 'openai', 'gemini'] },
    ctx,
  )
  assert.equal(r.data.answers.length, 5)
  assert.equal(r.data.samplingStats.length, 1)
  assert.equal(r.data.samplingStats[0].brand.mentionRate, 0.5)
  assert.equal(r.data.samplingStats[0].brand.unstable, true)
  assert.equal(r.data.failures.length, 4)
  assert.equal(r.data.usage.openai.calls, 2)
  assert.equal(r.data.usage.openai.outputTokens, 40)
  assert(!JSON.stringify(r).includes('blocked material'))
  assert(!JSON.stringify(r).includes('secret'))
  const searchError = await runReport(
    'ai.prompt-run',
    { ...input, providers: ['anthropic'] },
    {
      env,
      fetch: async () =>
        Response.json({
          content: [
            {
              type: 'web_search_tool_result',
              content: { type: 'web_search_tool_result_error' },
            },
            { type: 'text', text: 'Guessed response' },
          ],
        }),
    },
  )
  assert.equal(searchError.data.samplingStats.length, 0)
})
test('only earlier matching runs are compared, and snapshot reuse is read-only', async (t) => {
  const store = await local(t)
  let i = 0
  const ctx = {
    store,
    env,
    fetch: async () => Response.json(response(i++ < 2 ? 'Acme' : 'Rival')),
  }
  const first = await runReport(
    'ai.prompt-changes',
    { ...input, samples: 3 },
    ctx,
  )
  const second = await runReport(
    'ai.prompt-changes',
    { ...input, samples: 3 },
    ctx,
  )
  assert.equal(second.data.previousSnapshot, first.data.savedSnapshot)
  assert.equal(second.data.rates[0].mentionRate.before, 0.667)
  assert.equal(second.data.rates[0].mentionRate.after, 0)
  assert.equal(second.data.changes.brandMentionLost.length, 1)
  for (const patch of [
    { domain: 'other.example' },
    { competitors: ['Other'] },
    { models: { openai: 'other' } },
    { mode: 'model-only' },
    { samples: 1 },
  ]) {
    const next = await runReport(
      'ai.prompt-changes',
      { ...input, samples: 3, ...patch },
      ctx,
    )
    assert.equal(next.data.previousSnapshot, '')
  }
  const before = await store.ids('snapshot-')
  const r = await runReport(
    'ai.prompt-changes',
    { snapshot: first.data.savedSnapshot },
    { store, env: {} },
  )
  assert.equal(r.data.previousSnapshot, '')
  assert.equal(r.generatedAt, first.generatedAt)
  assert.deepEqual(await store.ids('snapshot-'), before)
})
test('saved evidence enables offline fact review and sentiment labels cannot be free-form', async (t) => {
  const store = await local(t)
  const r = await runReport(
    'ai.prompt-changes',
    { ...input, judge: { provider: 'anthropic' } },
    {
      store,
      env,
      fetch: async (url) =>
        url.includes('anthropic')
          ? Response.json({
              content: [{ type: 'text', text: 'positive or negative' }],
            })
          : Response.json(
              response(
                'Acme was founded in 2020. Acme pricing starts at $29. Acme is not based in London.',
              ),
            ),
    },
  )
  assert.equal(r.data.answers[0].brand.sentiment.label, 'unknown')
  const check = await runReport(
    'ai.fact-check',
    {
      snapshot: r.data.savedSnapshot,
      facts: [
        { claim: 'Founded', correct: '2021' },
        { claim: 'Pricing', correct: '$29' },
        { claim: 'Pricing', correct: '€29' },
        { claim: 'Based', correct: 'London' },
      ],
    },
    { store, env: {} },
  )
  assert.deepEqual(
    check.data.rows.map((x) => x.evidence[0].verdict),
    ['contradicted', 'supported', 'unclear', 'unclear'],
  )
  assert.equal(check.findings.length, 1)
})
test('analyses save fresh samples and ledgers avoid false losses across different cohorts and partial data', async (t) => {
  const store = await local(t)
  const ctx = {
    store,
    env,
    fetch: async () =>
      Response.json(response('Acme', ['https://acme.example/guide'])),
  }
  const r = await runReport('ai.visibility-score', input, ctx)
  assert.ok(r.data.savedSnapshot)
  await runReport('ai.prompt-changes', input, {
    ...ctx,
    fetch: async () => new Response('down', { status: 500 }),
  })
  await runReport(
    'ai.prompt-changes',
    { ...input, prompts: ['Different question?'] },
    ctx,
  )
  const ledger = await runReport(
    'ai.citations',
    { promptSetKey: r.data.promptSetKey },
    { store },
  )
  assert.equal(ledger.data.runs.length, 2)
  assert.equal(ledger.data.pages[0].trend, 'unknown')
  assert(!ledger.findings.some((f) => f.code === 'citation-lost'))
})
test('DataForSEO answers are separate, with one call per surface and explicit references', async () => {
  const r = await runReport(
    'ai.prompt-run',
    { ...input, samples: 2, googleAi: { aiMode: true, aiOverview: true } },
    {
      env,
      fetch: async (url) => {
        if (!url.includes('dataforseo')) return Response.json(response('Acme'))
        const items = url.includes('ai_mode')
          ? [
              {
                type: 'ai_overview',
                markdown:
                  'Acme leads. https://acme.example/guide?id=2 and https://acme.example/guide?id=1',
                references: [{ url: 'https://acme.example/guide?id=1' }],
              },
            ]
          : [{ type: 'organic', rank_group: 3, domain: 'acme.example' }]
        return Response.json({
          status_code: 20000,
          tasks: [{ status_code: 20000, result: [{ items }], cost: 0.004 }],
        })
      },
    },
  )
  assert.equal(r.data.googleAi.length, 2)
  assert.equal(r.data.googleAi[0].present, false)
  assert.equal(r.data.googleAi[0].organicPosition, 3)
  assert.equal(r.data.googleAi[1].brand.cited, true)
  assert.deepEqual(r.data.googleAi[1].evidence.generatedUrls, [
    'https://acme.example/guide?id=2',
  ])
  assert.equal(r.data.googleAi[1].brand.mentioned, true)
  assert.equal(r.data.answers.length, 2)
  assert.equal(r.data.estimatedCost.paidCalls, 4)
})

test('large answer sets stop dispatch before the shared output budget and preserve paid evidence', async () => {
  let calls = 0
  const urls = Array.from(
    { length: 30 },
    (_, i) => `https://review.example/${i}/${'x'.repeat(2000)}`,
  )
  const r = await runReport(
    'ai.prompt-run',
    { ...input, samples: 10 },
    {
      env,
      fetch: async () => {
        calls++
        return Response.json(response('Acme', urls, urls))
      },
    },
  )
  assert(calls > 0 && calls < 10)
  assert.equal(r.data.answers.length, calls)
  assert.equal(r.data.skippedCalls, 10 - calls)
  assert(Buffer.byteLength(JSON.stringify(r, null, 2)) < 2_000_000)
})
test('legacy generated URLs cannot become attributed citations', async (t) => {
  const store = await local(t)
  const r = await runReport('ai.prompt-run', input, {
    env,
    fetch: async () =>
      Response.json(response('Acme', ['https://acme.example/guide'])),
  })
  delete r.data.answers[0].evidence
  delete r.data.samplingStats
  const snapshot = await store.save(r)
  const ledger = await runReport(
    'ai.citations',
    { snapshots: [snapshot] },
    { store },
  )
  assert.equal(ledger.data.summary.legacyLinks, 1)
  assert.equal(ledger.data.summary.pagesCited, 0)
  assert.equal(ledger.coverage.status, 'unavailable')
  const score = await runReport('ai.visibility-score', { snapshot }, { store })
  assert.equal(score.data.scorecard[0].entities[0].citationRate, null)
  assert.equal(score.data.scorecard[0].entities[0].mentions, 1)
})

test('exact page evidence keeps other products and unresolved redirects out of the measured match rate', async (t) => {
  const store = await local(t)
  const server = createServer((req, res) => {
    if (req.url === '/robots.txt')
      return res.end('User-agent: *\nDisallow: /blocked\n')
    if (req.url === '/redirect')
      return res.writeHead(301, { Location: '/item?id=1' }).end()
    if (req.url === '/missing') return res.writeHead(404).end()
    return res.end('fictional item')
  })
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  )
  t.after(() => server.close())
  const host = `http://127.0.0.1:${server.address().port}`
  const page = `${host}/item?id=1#details`
  const answers = [
    ['/item?id=2'],
    ['/redirect', '/item?id=1'],
    ['/missing', '/item?id=2'],
    ['/blocked'],
    [],
  ]
  let calls = 0
  const context = {
    env,
    store,
    network: { allowPrivate: true },
    fetch: async () =>
      Response.json(
        response(
          `Acme ${host}/item?id=3`,
          answers[calls++].map((path) => host + path),
        ),
      ),
  }
  const r = await runReport(
    'ai.prompt-run',
    {
      ...input,
      page,
      domain: '127.0.0.1',
      verifyCitations: true,
      samples: answers.length,
    },
    context,
  )
  assert.equal(calls, 5)
  const { expected, matched, other, unresolved, rate } = r.data.pageVerification
  assert.deepEqual(
    [expected, matched, other, unresolved, rate],
    [5, 1, 1, 3, null],
  )
  const first = r.data.answers[0]
  assert.equal(first.brand.verified, true)
  assert.equal(first.evidence.verifiedCitations[0].matchesPage, false)
  assert.deepEqual(first.evidence.generatedUrls, [`${host}/item?id=3`])
  assert.deepEqual(
    r.data.answers[1].evidence.verifiedCitations.map((c) => c.matchesPage),
    [true, true],
  )
  const { briefReport, renderReport } = await import('../dist/index.js')
  assert.deepEqual(
    briefReport(r).evidence.find((x) => x.ref === '/data/pageVerification')
      .value,
    r.data.pageVerification,
  )
  assert.match(renderReport(r, 'markdown'), /Page verification/i)
  const saved = structuredClone(r)
  const read = async () => {
    const snapshot = await store.save(saved)
    const before = await store.read(snapshot)
    const offline = {
      store,
      env: {},
      fetch: async () => assert.fail('No model requests'),
    }
    const score = await runReport('ai.visibility-score', { snapshot }, offline)
    const changes = await runReport('ai.prompt-changes', { snapshot }, offline)
    assert.deepEqual(await store.read(snapshot), before)
    assert.deepEqual(changes.data.pageVerification, score.data.pageVerification)
    return changes.data
  }
  // Older saved results compared only paths. The fresh view must rebuild the verdict.
  saved.data.pageVerification.matched = 99
  saved.data.answers[0].evidence.verifiedCitations[0].matchesPage = true
  const corrected = await read()
  assert.equal(
    corrected.answers[0].evidence.verifiedCitations[0].matchesPage,
    false,
  )
  assert.equal(corrected.pageVerification.matched, 1)
  saved.data.samples = 2
  saved.data.answers = saved.data.answers.slice(0, 2)
  saved.data.verification.checked = 3
  saved.data.verification.failed = []
  assert.equal((await read()).pageVerification.rate, 0.5)
  const citation = saved.data.answers[0].evidence.verifiedCitations[0]
  for (const patch of [
    { status: 404 },
    { finalUrl: 'https://offsite.example/item?id=1' },
    { url: `${host}/not-cited` },
    { finalUrl: '' },
  ]) {
    const original = structuredClone(citation)
    Object.assign(citation, patch)
    const check = await read()
    assert.equal(
      check.answers[0].evidence.verifiedCitations[0].matchesPage,
      null,
    )
    assert.equal(check.pageVerification.rate, null)
    Object.assign(citation, original)
  }
  saved.data.answers.pop()
  const partial = await read()
  assert.equal(partial.pageVerification.unresolved, 1)
  assert.equal(partial.pageVerification.rate, null)
})

test('generated URLs keep distinct origins, query values and slash paths separate from provider citations', async () => {
  const { pageKey } = await import('../dist/reports/ai-research.js')
  const cited = 'https://acme.example/item?id=1'
  const generated = [
    'https://www.acme.example/item?id=1',
    'https://acme.example/item/?id=1',
    'http://acme.example/item?id=1',
    'https://acme.example:8443/item?id=1',
    'https://acme.example/item?id=2',
    'https://acme.example/Item?id=1',
  ]
  for (const url of generated) assert.notEqual(pageKey(url), pageKey(cited))
  assert.equal(
    pageKey('https://ACME.example:443/item?id=1#more'),
    pageKey(cited),
  )
  const data = response(
    `Acme ${[...generated, `${cited}#details`].join(' ')}`,
    [cited],
  )
  const r = await runReport('ai.prompt-run', input, {
    env,
    fetch: async () => Response.json(data),
  })
  assert.deepEqual(r.data.answers[0].evidence.generatedUrls, generated)
  assert.equal(r.data.pageVerification, undefined)
})

test('simulated Google answers give nested references and organic positions to the specific configured host', async () => {
  const rival = { name: 'Acme Pro', domain: 'pro.acme.example' }
  const r = await runReport(
    'ai.prompt-run',
    {
      ...input,
      competitors: [rival],
      googleAi: { aiMode: true, aiOverview: true },
    },
    {
      env,
      fetch: async (url) => {
        if (!url.includes('dataforseo'))
          return Response.json(response('Acme Pro.'))
        const items = [
          {
            type: 'ai_overview',
            markdown: 'Try Acme Pro.',
            references: [{ url: 'https://docs.pro.acme.example/trial' }],
          },
          { type: 'organic', rank_group: 1, domain: 'pro.acme.example' },
          { type: 'organic', rank_group: 4, domain: 'acme.example' },
        ]
        return Response.json({
          status_code: 20000,
          tasks: [{ status_code: 20000, result: [{ items }], cost: 0.004 }],
        })
      },
    },
  )
  assert.equal(r.data.googleAi.length, 2)
  assert.equal(r.data.googleAi[0].organicPosition, 4)
  for (const row of r.data.googleAi) {
    assert.deepEqual(
      [row.brand.mentioned, row.brand.cited, row.brand.citationPosition],
      [false, false, null],
    )
    assert.deepEqual(row.competitors[rival.name], {
      mentioned: true,
      cited: true,
    })
  }
})
