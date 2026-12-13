import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { LocalStore, listReports, runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'

let server, base, dir
const network = { network: { allowPrivate: true } }
const page = (head, body) =>
  `<!doctype html><html lang="en"><head>${head}</head><body>${body}</body></html>`
const ld = (value) =>
  `<script type="application/ld+json">${JSON.stringify(value)}</script>`

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gwg-ai-'))
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const html = (body, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(body)
    }
    const textBody = (body, type = 'text/plain') => {
      res.writeHead(200, { 'Content-Type': type })
      res.end(body)
    }
    switch (path) {
      case '/robots.txt':
        return textBody(
          `User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n\nSitemap: ${base}/sitemap.xml`,
        )
      case '/sitemap.xml':
        return textBody(
          `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${base}/guide</loc></url><url><loc>${base}/about</loc></url></urlset>`,
          'application/xml',
        )
      case '/':
        return html(
          page(
            `<title>Acme | Home</title><meta name="description" content="Acme builds calculators."><meta property="og:site_name" content="Acme"><link rel="alternate" type="text/markdown" href="/index.md">${ld(
              {
                '@context': 'https://schema.org',
                '@graph': [
                  {
                    '@type': 'Organization',
                    name: 'Acme',
                    url: base,
                    logo: `${base}/logo.png`,
                    sameAs: ['https://www.linkedin.com/company/acme'],
                  },
                  { '@type': 'WebSite', name: 'Acme', url: base },
                ],
              },
            )}`,
            `<main><h1>Acme</h1><p>${'word '.repeat(120)}</p><a href="/guide">Guide</a><a href="/about">About us</a><a href="/contact">Contact</a></main>`,
          ),
        )
      case '/guide':
        return html(
          page(
            `<title>Acme guide</title><meta name="description" content="How Acme works."><meta name="author" content="Jane Doe">${ld(
              {
                '@type': 'FAQPage',
                mainEntity: [{ '@type': 'Question', name: 'What is Acme?' }],
              },
            )}${ld({ '@type': 'Article', datePublished: '2026-11-01' })}`,
            `<main><h1>Guide</h1><h2>What is Acme?</h2><p>Acme is a pricing tool that helps small teams plan budgets every single month.</p><ul><li>a</li></ul><table><tr><td>1</td></tr></table><a href="https://example.org/source">Source</a><p>${'pricing '.repeat(100)}</p></main>`,
          ),
        )
      case '/about':
        return html(
          page(
            `<title>About Acme</title>${ld({ '@type': 'Organization', name: 'Acme Inc' })}`,
            `<h1>About</h1><p>${'about '.repeat(100)}</p>`,
          ),
        )
      case '/contact':
        return html(
          page('<title>Contact</title>', '<h1>Contact</h1><p>Email us.</p>'),
        )
      case '/spa':
        return html(
          page(
            '<title>App</title>',
            '<div id="root"></div><script src="/a.js"></script><script src="/b.js"></script><script src="/c.js"></script>',
          ),
        )
      case '/llms.txt':
        return textBody(
          `# Acme\n\n> Acme builds calculators.\n\n## Docs\n\n- [Guide](/guide): how it works\n- [Gone](/missing)\n\n## Empty\n`,
        )
      case '/index.md':
        return textBody('# Acme', 'text/markdown')
      default:
        return html(page('<title>Missing</title>', '<h1>404</h1>'), 404)
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})
after(async () => {
  server.close()
  await rm(dir, { recursive: true, force: true })
})

test('catalog lists all ai reports with requirements', () => {
  const ai = listReports().filter((r) => r.category === 'ai')
  const ids = new Set(ai.map((r) => r.id))
  for (const id of [
    'ai.crawlability',
    'ai.query-coverage',
    'ai.entity-signals',
    'ai.llms-txt-draft',
    'ai.competitor-gaps',
    'ai.llms-txt-check',
    'ai.prompt-run',
    'ai.prompt-changes',
    'ai.answerability',
    'ai.visibility-score',
  ])
    assert(ids.has(id), id)
  assert(ai.find((r) => r.id === 'ai.prompt-run').requires.includes('llm'))
})

test('agent readiness reports AI crawler rules, llms.txt, markdown, and raw HTML content', async () => {
  const r = await runReport(
    'ai.crawlability',
    { url: `${base}/`, maxPages: 2 },
    network,
  )
  const gpt = r.data.crawlers.find((c) => c.userAgent === 'GPTBot')
  assert.equal(gpt.homepageAllowed, false)
  assert.equal(
    r.data.crawlers.find((c) => c.userAgent === 'ClaudeBot').homepageAllowed,
    true,
  )
  assert(r.findings.some((f) => f.code === 'ai-crawler-blocked'))
  assert.equal(r.data.llmsTxt.present, true)
  assert.equal(r.data.markdownHome.status, 200)
  assert.equal(r.data.pages.length, 3)
  assert.equal(r.data.pages[0].likelyClientRendered, false)
  assert.equal(r.coverage.status, 'partial')
  assert(r.coverage.reasons.some((x) => x.includes('JavaScript')))

  const spa = await runReport(
    'ai.crawlability',
    { url: `${base}/spa`, maxPages: 0 },
    network,
  )
  assert(spa.findings.some((f) => f.code === 'client-rendered-shell'))
})

test('readiness measures answerability signals', async () => {
  const r = await runReport(
    'ai.answerability',
    { url: `${base}/`, urls: [`${base}/guide`] },
    network,
  )
  assert.equal(r.data.pages.length, 1)
  const g = r.data.pages[0]
  assert.equal(g.questionHeadings, 1)
  assert.equal(g.directAnswers, 1)
  assert.equal(g.faqSchema, true)
  assert.equal(g.author, 'Jane Doe')
  assert.equal(g.datePublished, '2026-11-01')
  assert.deepEqual(g.outboundDomains, ['example.org'])
  assert(!r.findings.some((f) => f.code === 'author-missing'))
})

test('llms.txt audit validates structure and linked URLs', async () => {
  const r = await runReport('ai.llms-txt-check', { url: base }, network)
  assert.equal(r.data.structure.h1[0], 'Acme')
  assert.equal(r.data.structure.summary, 'Acme builds calculators.')
  assert.equal(r.data.structure.sections.length, 2)
  assert(r.findings.some((f) => f.code === 'llms-txt-empty-section'))
  assert(
    r.findings.some(
      (f) => f.code === 'llms-txt-broken-link' && f.url.endsWith('/missing'),
    ),
  )
  assert.equal(r.data.files[1].present, false)
})

test('generate llms.txt drafts grouped sections from the sitemap', async () => {
  const r = await runReport('ai.llms-txt-draft', { url: base }, network)
  assert.equal(r.data.source, 'sitemap')
  assert(r.data.llmsTxt.startsWith('# Acme\n\n> Acme builds calculators.'))
  assert(r.data.llmsTxt.includes(`## Guide\n\n- [Acme guide](${base}/guide)`))
  assert(r.data.llmsTxt.includes('## About'))
})

test('entity readiness finds schema, profiles, and name inconsistencies', async () => {
  const r = await runReport(
    'ai.entity-signals',
    { url: base, name: 'Acme' },
    network,
  )
  assert.equal(r.data.aboutPage, `${base}/about`)
  assert.equal(r.data.contactPage, `${base}/contact`)
  assert.deepEqual(r.data.sameAs, ['https://www.linkedin.com/company/acme'])
  assert.equal(r.data.logo, `${base}/logo.png`)
  assert(r.findings.some((f) => f.code === 'entity-name-inconsistent'))
  assert(!r.findings.some((f) => f.code === 'entity-schema-missing'))
})

test('content optimization compares page text with its Search Console queries', async () => {
  let body
  const google = {
    accessToken: 'test-only',
    fetch: async (_url, options) => {
      body = JSON.parse(options.body)
      return Response.json({
        rows: [
          {
            keys: ['acme pricing calculator'],
            clicks: 3,
            impressions: 400,
            ctr: 0.0075,
            position: 9.2,
          },
          {
            keys: ['what is acme'],
            clicks: 5,
            impressions: 100,
            ctr: 0.05,
            position: 4,
          },
        ],
      })
    },
  }
  const r = await runReport(
    'ai.query-coverage',
    {
      url: `${base}/guide`,
      site: 'sc-domain:example.com',
      startDate: '2026-11-01',
      endDate: '2026-11-28',
    },
    { ...network, google },
  )
  assert.equal(
    body.dimensionFilterGroups[0].filters[0].expression,
    `${base}/guide`,
  )
  assert.equal(r.data.queries[0].query, 'acme pricing calculator')
  assert.deepEqual(r.data.queries[0].missingFromBody, ['calculator'])
  assert.equal(r.data.queries[1].bodyCoverage, 1)
  assert.equal(r.data.missingTerms[0].term, 'calculator')
  assert(r.findings.some((f) => f.code === 'query-term-missing'))
})

// ---------------------------------------------------------------- LLM reports
const env = {
  OPENAI_API_KEY: 'x',
  ANTHROPIC_API_KEY: 'y',
  PERPLEXITY_API_KEY: 'z',
}
let openaiText =
  'Top picks: Rival and Acme (acme.com). See https://review.example/best.'
const calls = []
const llmFetch = async (url, options) => {
  const body = JSON.parse(options.body)
  calls.push({ url, body, headers: options.headers })
  if (url.includes('api.openai.com'))
    return Response.json({
      choices: [{ message: { content: openaiText } }],
    })
  if (url.includes('api.anthropic.com'))
    return Response.json({
      content: [{ type: 'text', text: 'I recommend Rival for most teams.' }],
    })
  if (url.includes('api.perplexity.ai'))
    return Response.json({
      output: [
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: 'Rival is popular [1].',
              annotations: [
                'https://rival.com/pricing',
                'https://g2.example/list',
              ].map((url) => ({ type: 'url_citation', url })),
            },
          ],
        },
      ],
    })
  if (url.includes('generativelanguage.googleapis.com')) {
    if (geminiReply) return Response.json(geminiReply)
    return Response.json({
      candidates: [
        {
          content: {
            parts: [
              { text: 'Thinking about it.', thought: true },
              { text: 'Rival leads, ' },
              { text: 'and Acme is a solid pick.' },
            ],
          },
          groundingMetadata: {
            groundingSupports: [
              {
                segment: { text: 'Rival leads', startIndex: 0 },
                groundingChunkIndices: [0, 1, 2],
              },
            ],
            groundingChunks: [
              {
                web: {
                  uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbC1',
                  title: 'rival.com',
                },
              },
              {
                web: {
                  uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbC2',
                  title: 'www.Review.example',
                },
              },
              { web: { uri: 'https://direct.example/page', title: 'A guide' } },
              { web: { title: 'Not a domain' } },
              'junk',
            ],
          },
        },
      ],
    })
  }
  return new Response('no', { status: 404 })
}
let geminiReply
const research = {
  brand: 'Acme',
  domain: 'acme.com',
  competitors: [{ name: 'Rival', domain: 'rival.com' }],
  prompts: ['What is the best budgeting calculator?'],
}

test('mention research requires paid confirmation and credentials', async () => {
  await assert.rejects(
    runReport('ai.prompt-run', research, { env, fetch: llmFetch }),
    (e) => e.code === 'PAID_CONFIRMATION',
  )
  await assert.rejects(
    runReport(
      'ai.prompt-run',
      { ...research, allowPaid: true },
      { env: {}, fetch: llmFetch },
    ),
    (e) => e.code === 'CREDENTIAL_MISSING',
  )
  await assert.rejects(
    runReport(
      'ai.prompt-run',
      { ...research, providers: ['anthropic'], allowPaid: true },
      { env: { OPENAI_API_KEY: 'x' }, fetch: llmFetch },
    ),
    (e) => e.code === 'CREDENTIAL_MISSING',
  )
  await assert.rejects(
    runReport(
      'ai.prompt-run',
      { brand: 'Acme', allowPaid: true },
      {
        env,
        fetch: llmFetch,
      },
    ),
    (e) => e.code === 'INVALID_INPUT',
  )
})

test('mention research records mentions, positions, and citations per provider', async () => {
  calls.length = 0
  const r = await runReport(
    'ai.prompt-run',
    { ...research, allowPaid: true },
    { env, fetch: llmFetch },
  )
  assert.equal(calls.length, 3)
  const anthropicCall = calls.find((c) => c.url.includes('anthropic'))
  assert.equal(anthropicCall.body.model, 'claude-sonnet-5-5')
  assert.equal(anthropicCall.headers['x-api-key'], 'y')
  const by = Object.fromEntries(r.data.answers.map((a) => [a.provider, a]))
  assert.equal(by.openai.brand.mentioned, true)
  assert.equal(by.openai.brand.position, 2)
  assert.equal(by.openai.competitors.Rival.position, 1)
  assert.deepEqual(by.openai.citedDomains, [])
  assert.deepEqual(by.openai.evidence.generatedUrls, [
    'https://review.example/best',
  ])
  assert.equal(by.anthropic.brand.mentioned, false)
  assert.equal(by.perplexity.competitors.Rival.cited, true)
  assert.equal(r.coverage.status, 'partial')
  assert(r.findings.some((f) => f.code === 'brand-not-mentioned'))

  const generated = await runReport(
    'ai.prompt-run',
    {
      brand: 'Acme',
      category: 'budgeting calculator',
      competitors: ['Rival'],
      providers: ['openai'],
      allowPaid: true,
    },
    { env, fetch: llmFetch },
  )
  assert.equal(generated.data.prompts.length, 5)
  assert(generated.data.prompts.every((p) => p.generated))
})

test('prompt observations snapshot and compare runs; scorecard and gaps reuse snapshots', async () => {
  const store = new LocalStore(join(dir, 'store'))
  const ctx = { env, fetch: llmFetch, store }
  openaiText = 'Top picks: Rival and Acme. https://review.example/best'
  const first = await runReport(
    'ai.prompt-changes',
    { ...research, allowPaid: true },
    ctx,
  )
  assert.equal(first.data.previousSnapshot, '')
  assert(first.data.savedSnapshot.startsWith('snapshot-'))
  await new Promise((r) => setTimeout(r, 5))
  openaiText = 'Rival is the best choice.'
  const second = await runReport(
    'ai.prompt-changes',
    { ...research, allowPaid: true },
    ctx,
  )
  assert.equal(second.data.previousSnapshot, first.data.savedSnapshot)
  assert.deepEqual(second.data.changes.brandMentionLost, [
    { prompt: research.prompts[0], provider: 'openai' },
  ])
  assert(second.findings.some((f) => f.code === 'brand-mention-lost'))

  calls.length = 0
  const score = await runReport(
    'ai.visibility-score',
    { snapshot: first.data.savedSnapshot },
    ctx,
  )
  assert.equal(calls.length, 0)
  const all = score.data.scorecard[0]
  assert.equal(all.provider, 'all')
  const acme = all.entities.find((e) => e.name === 'Acme')
  const rival = all.entities.find((e) => e.name === 'Rival')
  assert.equal(acme.mentions, 1)
  assert.equal(rival.mentions, 3)
  assert.equal(rival.shareOfVoice, 0.75)
  assert(score.findings.some((f) => f.code === 'share-of-voice-behind'))

  const gaps = await runReport(
    'ai.competitor-gaps',
    { snapshot: second.data.savedSnapshot },
    ctx,
  )
  assert.equal(gaps.data.gaps.length, 3)
  assert.equal(gaps.data.citedSources[0].domain, 'g2.example')
  assert(gaps.findings.every((f) => f.code === 'geo-gap'))

  await assert.rejects(
    runReport('ai.competitor-gaps', { snapshot: 'snapshot-missing-1' }, ctx),
    (e) => e.code === 'SNAPSHOT_MISSING',
  )
})

test('Gemini answers are grounded with Google Search and cite source domains', async () => {
  calls.length = 0
  geminiReply = undefined
  const genv = { GEMINI_API_KEY: 'g-secret' }
  const r = await runReport(
    'ai.prompt-run',
    { ...research, providers: ['gemini'], allowPaid: true },
    { env: genv, fetch: llmFetch },
  )
  assert.equal(calls.length, 1)
  assert.equal(
    calls[0].url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
  )
  assert.equal(calls[0].headers['x-goog-api-key'], 'g-secret')
  assert.deepEqual(calls[0].body.tools, [{ google_search: {} }])
  assert.equal(calls[0].body.contents[0].parts[0].text, research.prompts[0])
  const a = r.data.answers[0]
  assert.equal(a.provider, 'gemini')
  assert.equal(a.model, 'gemini-3.8-flash')
  assert.equal(a.excerpt, 'Rival leads, and Acme is a solid pick.')
  assert.equal(a.brand.mentioned, true)
  assert.equal(a.brand.position, 2)
  assert.equal(a.competitors.Rival.cited, true)
  assert.deepEqual(a.citedDomains, [
    'direct.example',
    'review.example',
    'rival.com',
  ])
  assert.equal(a.citations.length, 3)
  assert.ok(r.coverage.reasons.some((x) => /Google bills/.test(x)))
  assert.ok(!JSON.stringify(r).includes('g-secret'))
})

test('Gemini model override, invalid model, and malformed responses', async () => {
  calls.length = 0
  geminiReply = undefined
  const genv = { GEMINI_API_KEY: 'g', GEMINI_MODEL: 'gemini-env-model' }
  await runReport(
    'ai.prompt-run',
    { ...research, providers: ['gemini'], allowPaid: true },
    { env: genv, fetch: llmFetch },
  )
  assert.match(calls[0].url, /models\/gemini-env-model:generateContent$/)
  await runReport(
    'ai.prompt-run',
    {
      ...research,
      providers: ['gemini'],
      models: { gemini: 'gemini-2.5-pro' },
      allowPaid: true,
    },
    { env: genv, fetch: llmFetch },
  )
  assert.match(calls[1].url, /models\/gemini-2\.5-pro:generateContent$/)
  await assert.rejects(
    runReport(
      'ai.prompt-run',
      {
        ...research,
        providers: ['gemini'],
        models: { gemini: '../evil' },
        allowPaid: true,
      },
      { env: genv, fetch: llmFetch },
    ),
    { code: 'INVALID_INPUT' },
  )
  assert.equal(calls.length, 2)
  geminiReply = { candidates: 'nope' }
  const malformed = await runReport(
    'ai.prompt-run',
    { ...research, providers: ['gemini'], allowPaid: true },
    { env: genv, fetch: llmFetch },
  )
  assert.equal(malformed.data.failures[0].code, 'LLM_EMPTY')
  assert.equal(malformed.coverage.status, 'unavailable')
  geminiReply = undefined
  await assert.rejects(
    runReport(
      'ai.prompt-run',
      { ...research, providers: ['gemini'], allowPaid: true },
      { env: {}, fetch: llmFetch },
    ),
    (e) => e.code === 'CREDENTIAL_MISSING' && /GEMINI_API_KEY/.test(e.message),
  )
})

// Offline llms.txt status matrix. Endpoint fixtures never reach the network.
const evidenceSite = 'https://docs.example'
const evidenceText = '# Acme\n\n> Docs\n\n## Guides\n\n- [Start](/start)'
const evidenceMap =
  '<urlset><url><loc>https://docs.example/docs/page</loc></url></urlset>'
function evidenceFixtures(t, fixtures) {
  const seen = []
  t.mock.method(Network.prototype, 'get', async (url) => {
    const path = new URL(url).pathname
    seen.push(path)
    const [status, body = '', type = 'text/plain'] = fixtures[path] || [404]
    if (status === 0) throw new Error('offline')
    return {
      url,
      status,
      body,
      bytes: Buffer.byteLength(body),
      headers: { 'content-type': type },
      redirects: [],
    }
  })
  return seen
}

test('llms.txt file status preserves missing, HTML fallback, empty, text and unknown separately', async (t) => {
  const routes = {}
  evidenceFixtures(t, routes)
  for (const [fixture, state, present, code] of [
    [[404], 'absent', false, 'llms-txt-absent'],
    [[410], 'absent', false, 'llms-txt-absent'],
    [[200, '   \n'], 'empty', false, 'llms-txt-empty'],
    [
      [200, '<!-- edge --><!doctype html><title>Fallback</title>'],
      'html',
      false,
      'llms-txt-html',
    ],
    [
      [200, 'Missing', 'text/html; charset=UTF-8'],
      'html',
      false,
      'llms-txt-html',
    ],
    [[200, evidenceText, 'text/markdown'], 'text', true],
    [[200, '{}', 'application/json'], 'unknown', null],
    [[403], 'unknown', null],
    [[429], 'unknown', null],
    [[503], 'unknown', null],
    [[0], 'unknown', null],
  ]) {
    routes['/llms.txt'] = fixture
    const r = await runReport('ai.llms-txt-check', {
      url: evidenceSite,
      maxLinks: 0,
    })
    const file = r.data.files[0]
    assert.equal(file.state, state)
    assert.equal(file.present, present)
    assert.equal(r.coverage.status === 'unavailable', present === null)
    assert.equal(!!r.data.structure, present === true)
    assert.deepEqual(
      r.findings.map((f) => f.code),
      code ? [code] : [],
    )
    if (fixture[0] === 0) assert.equal(file.bytes, null)
  }
})

test('llms link findings require a final 404 or 410, and a failed sitemap cannot prove a gap', async (t) => {
  const statuses = [403, 404, 410, 429, 500, 0, 200]
  evidenceFixtures(t, {
    '/llms.txt': [
      200,
      evidenceText +
        '\n' +
        statuses.map((n) => `- [Page](/page${n})`).join('\n'),
    ],
    '/sitemap.xml': [503],
    '/start': [200, 'ok'],
    ...Object.fromEntries(statuses.map((n) => [`/page${n}`, [n]])),
  })
  for (const id of ['ai.llms-txt-check', 'ai.llms-coverage']) {
    const r = await runReport(id, { url: evidenceSite })
    assert.deepEqual(
      r.data.linkChecks.map((c) => c.state),
      ['ok', 'unknown', 'dead', 'dead', 'unknown', 'unknown', 'unknown', 'ok'],
    )
    assert.deepEqual(
      r.findings.map((f) => f.url),
      [404, 410].map((n) => `${evidenceSite}/page${n}`),
    )
    if (id === 'ai.llms-coverage') {
      assert.equal(r.data.sitemapUrls, null)
      assert.equal(r.data.sitemapUrlsLinked, null)
      assert.equal(r.data.coverage, null)
      assert.equal(r.data.sitemapComplete, false)
    }
  }
})

test('llms coverage withholds gap claims across partial sitemap and full-file reads', async (t) => {
  const routes = {
    '/llms.txt': [200, evidenceText],
    '/sitemap.xml': [
      200,
      '<sitemapindex><sitemap><loc>https://docs.example/one.xml</loc></sitemap><sitemap><loc>https://docs.example/two.xml</loc></sitemap></sitemapindex>',
    ],
    '/one.xml': [200, evidenceMap],
    '/two.xml': [403],
  }
  evidenceFixtures(t, routes)
  const compare = () =>
    runReport('ai.llms-coverage', {
      url: evidenceSite,
      maxLinks: 0,
      minSectionPages: 1,
    })
  const partial = await compare()
  assert.equal(partial.data.sitemapUrls, 1)
  assert.equal(partial.data.coverage, null)
  assert.deepEqual(partial.data.notInSitemap, [])
  assert.deepEqual(partial.findings, [])
  routes['/two.xml'] = [200, evidenceMap]
  routes['/llms-full.txt'] = [503]
  const full = await compare()
  assert.equal(full.data.sitemapComplete, true)
  assert.equal(full.data.linksComplete, false)
  assert.equal(full.data.coverage, null)
  assert.deepEqual(full.data.sectionsWithoutCoverage, [])
  assert.deepEqual(
    full.findings.map((f) => f.code),
    ['llms-not-in-sitemap'],
  )
  routes['/llms.txt'] = [403]
  const unavailable = await compare()
  assert.equal(unavailable.data.llmsLinks, null)
  assert.equal(unavailable.coverage.status, 'unavailable')
})

test('draft excludes failed homepage links and titles, retaining usable sitemap entries', async (t) => {
  const routes = {
    '/': [
      404,
      '<html><title>Fallback error</title><body><a href="/trap">Trap</a></body></html>',
      'text/html',
    ],
    '/docs/page': [
      200,
      '<html><title>Documentation</title></html>',
      'text/html',
    ],
  }
  const seen = evidenceFixtures(t, routes)
  const draft = () => runReport('ai.llms-txt-draft', { url: evidenceSite })
  const empty = await draft()
  assert.equal(empty.data.llmsTxt, '')
  assert.equal(empty.data.failures[0].code, 'HTTP_404')
  assert.equal(empty.coverage.status, 'unavailable')
  assert(!seen.includes('/trap'))
  routes['/sitemap.xml'] = [200, evidenceMap]
  const partial = await draft()
  assert.match(partial.data.llmsTxt, /^# docs\.example/)
  assert(!partial.data.llmsTxt.includes('Fallback error'))
  assert.equal(partial.data.entries[0].title, 'Documentation')
  routes['/'] = [
    200,
    '<html><title>Home</title><body><a href="/docs/page">Guide</a></body></html>',
    'text/html',
  ]
  routes['/sitemap.xml'] = [200, evidenceMap.replace('/docs/page', '/')]
  const fallback = await draft()
  assert.equal(fallback.data.source, 'homepage-links')
  assert.equal(fallback.data.pages, 1)
})

test('crawlability distinguishes unavailable robots and sitemap evidence from observed absence', async (t) => {
  const routes = {
    '/robots.txt': [403],
    '/llms.txt': [503],
    '/sitemap.xml': [404],
    '/': [200, '<html><h1>Good page</h1></html>', 'text/html'],
    '/index.md': [200, '<html>fallback</html>', 'text/html'],
  }
  evidenceFixtures(t, routes)
  const audit = () =>
    runReport('ai.crawlability', { url: evidenceSite, maxPages: 0 })
  const denied = await audit()
  assert(denied.data.crawlers.every((c) => c.homepageAllowed === null))
  assert.equal(denied.data.llmsTxt.present, null)
  assert.equal(denied.data.markdownHome.state, 'html')
  assert(
    !denied.findings.some((f) =>
      ['llms-txt-absent', 'sitemap-missing'].includes(f.code),
    ),
  )
  routes['/robots.txt'] = [404]
  routes['/llms.txt'] = [410]
  const missing = await audit()
  assert(missing.findings.some((f) => f.code === 'sitemap-missing'))
  assert(missing.findings.some((f) => f.code === 'llms-txt-absent'))
  for (const [fixture, status] of [
    [[403], 'unknown'],
    [[200, '<html>oops</html>'], 'unknown'],
    [[200, evidenceMap], 'pass'],
  ]) {
    routes['/sitemap.xml'] = fixture
    const r = await audit()
    assert.equal(
      r.data.checks.find((c) => c.check === 'sitemap').status,
      status,
    )
    assert(!r.findings.some((f) => f.code === 'sitemap-missing'))
  }
  routes['/robots.txt'] = [503]
  const paused = await audit()
  assert.equal(paused.coverage.status, 'unavailable')
  assert(paused.data.checks.every((c) => c.status === 'unknown'))
  assert.deepEqual(paused.findings, [])
})
