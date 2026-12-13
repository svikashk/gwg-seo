import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'

const url = 'https://sample.example/'
const html = (body, head = '') => [
  200,
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`,
  'text/html',
]
const schema = (node) =>
  `<script type="application/ld+json">${JSON.stringify(node)}</script>`
function fixtures(t, pages) {
  t.mock.method(Network.prototype, 'get', async (raw) => {
    const [status, body = '', type = 'text/plain', final = raw] = pages[
      new URL(raw).pathname
    ] ?? [404]
    return {
      status,
      body,
      url: final,
      headers: { 'content-type': type },
      bytes: Buffer.byteLength(body),
      redirects: [],
    }
  })
}

test('answerability accepts wrappers and respects question boundaries, navigation, hidden blocks and footers', async (t) => {
  fixtures(t, {
    '/': html(`<nav><h2>How?</h2></nav><section><h2>Why here?</h2></section><div><p>One two three four five six seven eight.</p></div>
 <h2>When?</h2><div hidden><p>One two three four five six seven eight.</p></div><h2>Where?</h2><ul><li>One two three four</li><li>five six seven eight.</li></ul>
 <footer><a href="https://outside.example/">Profile</a></footer>`),
  })
  const r = await runReport('ai.answerability', { url, maxPages: 0 })
  const page = r.data.pages[0]
  assert.equal(page.questionHeadings, 3)
  assert.equal(page.directAnswers, 2)
  assert.deepEqual(
    page.answers.map((a) => a.words),
    [8, null, 8],
  )
  assert.deepEqual(page.outboundDomains, [])
})

test('citation checklist requires an H1 and excludes footer evidence, credits and arbitrary times', async (t) => {
  fixtures(t, {
    '/': html(`<p>First sentence with enough words to count as an answer.</p>
 <p>Powered by WordPress</p><address>Office</address><time>6 pm</time>
 <p>10 hours</p><p>20 hours</p><footer><a href="https://outside.example/">Contact</a><p>2025</p><time>May 1, 2026</time></footer>`),
  })
  const r = await runReport('ai.citation-readiness', { urls: [url] })
  assert.deepEqual(
    r.data.pages[0].checks.filter((c) => c.pass).map((c) => c.check),
    ['short-paragraphs'],
  )
  assert.equal(r.data.pages[0].score, 10)
  assert.equal(r.findings[0].code, 'citation-readiness-low')
})

test('crawlability checks the policy on additional paths independently of the home page', async (t) => {
  fixtures(t, {
    '/robots.txt': [200, 'User-agent: GPTBot\nDisallow: /private/'],
    '/': html('<h1>Home</h1>'),
    '/private/a': html('<h1>Test</h1>'),
  })
  const r = await runReport('ai.crawlability', {
    url,
    urls: [`${url}private/a`],
  })
  assert.deepEqual(
    r.data.crawlerAccess.map(
      (p) => p.rules.find((a) => a.userAgent === 'GPTBot').allowed,
    ),
    [true, false],
  )
  assert.deepEqual(
    r.findings.filter((f) => f.code === 'ai-crawler-blocked').map((f) => f.url),
    [`${url}private/a`],
  )
})

test('declared entity roles exclude authors and embedded subjects, exact names avoid substring matches', async (t) => {
  const data = {
    '@graph': [
      {
        '@type': 'Organization',
        name: 'Compass',
        sameAs: ['bad', 'https://outside.example/company'],
      },
      {
        '@type': 'Person',
        '@id': '#writer',
        name: 'Sam',
        sameAs: 'https://outside.example/personal',
      },
      {
        '@type': 'Article',
        author: [
          { '@id': '#writer' },
          { '@type': 'Organization', name: 'Writer' },
        ],
        publisher: { '@type': 'Organization', name: 'Press' },
        mainEntity: { '@type': 'Organization', name: 'Profiled' },
      },
    ],
  }
  fixtures(t, {
    '/': html('<a href="/about">About</a>', schema(data)),
    '/about': [
      404,
      ...html(
        'Missing',
        schema({ '@type': 'Organization', name: 'Missing' }),
      ).slice(1),
    ],
  })
  const r = await runReport('ai.entity-signals', { url, name: 'Pass' })
  assert.deepEqual(r.data.sameAs, ['https://outside.example/company'])
  assert.deepEqual(r.data.names, ['Compass'])
  assert.ok(r.findings.some((f) => f.code === 'entity-name-mismatch'))
  assert.ok(!r.findings.some((f) => f.code === 'entity-logo-missing'))
  assert.deepEqual(r.data.failures, [{ url: `${url}about`, code: 'HTTP_404' }])
  const failed = await runReport('ai.entity-signals', { url: `${url}missing` })
  assert.equal(failed.coverage.status, 'unavailable')
  assert.equal(failed.findings.length, 0)
})

test('query coverage preserves adjacent terms and distinguishes stop-only queries and failed requests', async (t) => {
  const pages = {
    '/': html(
      '<article><h1>Café</h1><p>bus</p></article><footer>train</footer>',
    ),
  }
  fixtures(t, pages)
  const run = () =>
    runReport(
      'ai.query-coverage',
      { url, site: url, maxQueries: 2 },
      {
        google: {
          accessToken: 'fixture',
          fetch: async () =>
            Response.json({
              rows: ['café bus train', 'how do I'].map((q, i) => ({
                keys: [q],
                clicks: 2,
                impressions: 20 - i,
                ctr: 0.1,
                position: 5,
              })),
            }),
        },
      },
    )
  const result = await run()
  assert.deepEqual(
    result.data.queries.map((r) => r.bodyCoverage),
    [0.67, null],
  )
  assert.deepEqual(result.data.missingTerms, [
    { term: 'train', impressions: 20 },
  ])
  assert.ok(result.coverage.reasons.some((r) => /Row limit/.test(r)))
  pages['/'] = [...html('elsewhere'), `${url}elsewhere`]
  await assert.rejects(run(), { code: 'PAGE_REDIRECT' })
  pages['/'] = [404, '<p>missing</p>', 'text/html']
  await assert.rejects(run(), { code: 'PAGE_UNAVAILABLE' })
})

test('entity graph requires observation, distinguishes name variants and prioritizes exact domain plus name', async () => {
  const item = (id, name, score, website) => ({
    result: { '@id': id, name, url: website },
    resultScore: score,
  })
  const run = (itemListElement, status = 200) =>
    runReport(
      'ai.entity-graph',
      { name: 'Compass', domain: 'sample.example' },
      {
        env: { GOOGLE_API_KEY: 'fixture' },
        fetch: async () => Response.json({ itemListElement }, { status }),
      },
    )
  for (const request of [
    run([], 404),
    run(undefined),
    run([item('one', 'Compass')]),
  ])
    await assert.rejects(request, { code: 'KNOWLEDGE_GRAPH_SEARCH_API' })
  const variant = await run([item('one', 'Compass Inc.', 4)])
  assert.equal(variant.data.nameVariants.length, 1)
  assert.equal(variant.data.bestMatch, null)
  assert.deepEqual(variant.findings, [])
  const d = (
    await run([
      item('one', 'Wrong', 50, url),
      item('two', 'Compass', 0, url),
      item('three', 'Compass', 0),
    ])
  ).data
  assert.equal(d.bestMatch.id, 'two')
  assert.deepEqual(d.ambiguousWith, [])
})

test('full-text links and image syntax cannot supply short-file coverage, missing destinations or status checks', async (t) => {
  const pages = {
    '/llms.txt': [
      200,
      '# Index\n## Guides\n- [Shop](/shop/)\n- ![Photo](/docs/image.jpg)',
    ],
    '/llms-full.txt': [
      200,
      'Read [the guide](/docs/guide/) and ![photo](/docs/image.jpg). [Elsewhere](https://other.example/)',
    ],
    '/sitemap.xml': [
      200,
      '<urlset><url><loc>https://sample.example/shop/</loc></url><url><loc>https://sample.example/docs/guide/</loc></url></urlset>',
      'application/xml',
    ],
    '/shop/': html('Shop'),
  }
  fixtures(t, pages)
  const run = () => runReport('ai.llms-coverage', { url, minSectionPages: 1 })
  const r = await run()
  assert.deepEqual(
    r.data.linkChecks.map((x) => x.url),
    ['https://sample.example/shop/'],
  )
  assert.equal(r.data.coverage, 0.5)
  assert.equal(r.data.llmsLinks, 1)
  assert.equal(r.data.externalLinks, 0)
  assert.deepEqual(r.data.fullFile, {
    llmsLinks: 1,
    externalLinks: 1,
    sitemapUrlsLinked: 1,
    coverage: 0.5,
  })
  assert.deepEqual(r.data.sectionsWithoutCoverage, ['docs'])
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ['llms-section-missing'],
  )
  pages['/llms.txt'] = [
    200,
    `# Index\n## Guides\n- [Shop](/shop/)\n${'\n'.repeat(5000)}- [Late](/docs/guide/)`,
  ]
  const partial = await run()
  assert.equal(partial.data.linksComplete, false)
  assert.equal(partial.data.coverage, null)
  assert.deepEqual(partial.data.sectionsWithoutCoverage, [])
})

test('answer comparison matches across adjacent content blocks, never substrings or surrounding navigation', async (t) => {
  fixtures(t, {
    '/': html(
      '<h1>What was said?</h1><p>Chair</p><p>sales</p><nav>AI</nav><footer>AI <a href="https://social.example/">Profile</a></footer>',
    ),
    '/alt/': html(
      '<h1>AI chair sales</h1><p>Documentation about all products.</p><a href="https://manual.example/">Manual</a>',
    ),
  })
  const r = await runReport('ai.answer-compare', {
    url,
    competitors: [`${url}alt/`],
    question: 'AI chair sales',
  })
  assert.deepEqual(
    r.data.pages.map((p) => p.metrics.questionTermCoverage),
    [0.67, 1],
  )
  assert.deepEqual(
    r.data.pages.map((p) => p.metrics.citations),
    [0, 1],
  )
  assert.ok(r.data.gaps.some((g) => g.metric === 'citations'))
})

test('Bing citation and grounding query columns exclude other metrics in any order', async () => {
  const check = async (headers, values) =>
    (await runReport('ai.bing-citations', { csv: `${headers}\n${values}` }))
      .data
  for (const [headers, values] of [
    [
      'Query count,Cited URL,Times Cited,Grounding Query',
      '128,https://sample.example/a,7,alpha',
    ],
    [
      'Page,Grounding Query,Query count,Citations',
      'https://sample.example/a,alpha,128,7',
    ],
    [
      'Page count,Query count,Count,Grounding Query,Page,Citation count',
      '9,128,5,alpha,https://sample.example/a,7',
    ],
    [
      'Page,Grounding Query,Total AI Citations,Query count',
      'https://sample.example/a,alpha,7,128',
    ],
  ]) {
    const r = await check(headers, values)
    assert.equal(r.countBasis, 'citations')
    assert.equal(r.totalCitations, 7)
    assert.equal(r.columns.query, 'Grounding Query')
    assert.deepEqual(r.byQuery, [{ query: 'alpha', citations: 7 }])
    assert.equal(r.byPage[0].page, 'https://sample.example/a')
  }
  const absent = await check(
    'Page,Query count,Impression count',
    'https://sample.example/a,128,700',
  )
  assert.equal(absent.countBasis, 'rows')
  assert.equal(absent.columns.citations, '')
  assert.equal(absent.byQuery, null)
  const ambiguous = await check(
    'Page,Queries,Query count',
    'https://sample.example/a,alpha,128',
  )
  assert.equal(ambiguous.countBasis, 'rows')
  assert.equal(ambiguous.columns.query, 'Queries')
  assert.equal(
    (await check('Page,Count', 'https://sample.example/a,7')).totalCitations,
    7,
  )
})

test('coverage considers curated links in section 101 even when the structure preview is shorter', async (t) => {
  const sections = Array.from(
    { length: 101 },
    (_, i) => `## Guide ${i + 1}\n- [Page](/docs/${i + 1}/)`,
  ).join('\n')
  fixtures(t, {
    '/llms.txt': [200, `# List\n> Index\n${sections}`],
    '/sitemap.xml': [
      200,
      `<urlset>${Array.from({ length: 101 }, (_, i) => `<url><loc>${url}docs/${i + 1}/</loc></url>`).join('')}</urlset>`,
      'application/xml',
    ],
  })
  const input = { url, maxLinks: 0 }
  const r = await runReport('ai.llms-coverage', input)
  assert.equal(r.data.llmsLinks, 101)
  assert.equal(r.data.sitemapUrlsLinked, 101)
  assert.equal(r.data.coverage, 1)
  assert.equal(r.data.linksComplete, true)
  assert.deepEqual(r.findings, [])
  const audit = await runReport('ai.llms-txt-check', input)
  assert.equal(audit.data.structure.linkCount, 101)
  assert.equal(audit.data.structure.sections.length, 100)
  assert.ok(audit.coverage.reasons.some((r) => r.includes('100 sections')))
})
