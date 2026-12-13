import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'
import { validateJsonLd } from '../dist/reports/deep-site-schema.js'

const site = 'https://clay.example/'
const page = (body, head = '') =>
  `<!doctype html><html><head>${head}</head><body>${body}</body></html>`
const schema = (data) =>
  `<script type="application/ld+json">${JSON.stringify(data)}</script>`
const map = (paths) =>
  `<urlset>${paths.map((p) => `<url><loc>${site}${p}</loc></url>`).join('')}</urlset>`
function fixture(t, pages, queries = []) {
  const seen = []
  t.mock.method(Network.prototype, 'get', async (url) => {
    const { pathname, origin } = new URL(url)
    assert.equal(origin, new URL(site).origin)
    seen.push(pathname)
    const p =
      pages[pathname] ??
      (pathname === '/robots.txt' ? 'User-agent: *\nAllow: /' : 404)
    const [status, body] = Array.isArray(p)
      ? p
      : typeof p === 'string'
        ? [200, p]
        : [p, '']
    return {
      url,
      status,
      body,
      headers: {
        'content-type': pathname.endsWith('.txt')
          ? 'text/plain'
          : pathname.endsWith('.xml')
            ? 'application/xml'
            : 'text/html',
      },
      redirects: [],
      bytes: Buffer.byteLength(body),
    }
  })
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error('No live requests permitted')
  })
  const ctx = {
    env: {},
    now: new Date('2026-12-13T12:00:00Z'),
    google: {
      accessToken: 'fixture',
      fetch: async (_, init) => {
        const request = JSON.parse(init.body)
        const rows = queries.slice(0, request.rowLimit).map((q) => ({
          keys: request.dimensions.length === 1 ? [q] : [q, site],
          impressions: 25,
          clicks: 1,
          position: 5,
          ctr: 0.04,
        }))
        return Response.json({ rows })
      },
    },
  }
  return { run: (id, input) => runReport(id, input, ctx), seen }
}

test('article markup separates a wrapped answer from hidden text, template credits and the event calendar', async (t) => {
  const pages = {
    '/': page(`<article>
   <h1>Firing classes</h1>
   <p class="byline">Powered by Pottery Systems</p><time datetime="2026-11-20">Workshop booking</time>
   <h2>When is <span style="display: none">secret</span>pickup?</h2>
   <div><p style="display:none!important">Ignore this.</p><p>Collect your work two weeks after the final class.</p></div>
   <div style="visibility: hidden"><p>Written by Lara Bell</p><a href="https://shop.example/">Shop</a></div>
   <footer><a href="https://partner.example/">Partner</a></footer>
   </article>`),
  }
  const { run } = fixture(t, pages)
  const r = await run('ai.answerability', { url: site, maxPages: 0 })
  assert.deepEqual(r.data.pages[0].answers, [
    { heading: 'When is pickup?', words: 9, direct: true },
  ])
  assert.deepEqual(r.data.pages[0].outboundDomains, [])
  assert.equal(r.data.pages[0].datePublished, '')
  assert.equal(r.data.pages[0].author, '')
  for (const code of [
    'no-outbound-citations',
    'dates-missing',
    'author-missing',
  ])
    assert.ok(r.findings.some((f) => f.code === code))
  const credit = async () =>
    (
      await run('ai.citation-readiness', { urls: [site] })
    ).data.pages[0].checks.find((c) => c.check === 'visible-author')
  assert.equal((await credit()).pass, false)
  pages['/'] = pages['/'].replace(
    '</article>',
    '<p class="byline">Written by Ana Bell</p><time itemprop="datePublished" datetime="2026-11-18">November 18, 2026</time></article>',
  )
  assert.match((await credit()).evidence, /Ana Bell/)
  const changed = await run('ai.answerability', { url: site, maxPages: 0 })
  assert.equal(changed.data.pages[0].datePublished, '2026-11-18')
})

test('non-document responses cannot generate author findings or a readiness score', async (t) => {
  const { run } = fixture(t, { '/': 'Service unavailable' })
  for (const [id, params] of [
    ['ai.answerability', { url: site, maxPages: 0 }],
    ['ai.citation-readiness', { urls: [site] }],
  ]) {
    const r = await run(id, params)
    assert.equal(r.coverage.status, 'unavailable')
    assert.equal(r.data.failures[0].code, 'NO_TEXT')
    assert.deepEqual(r.findings, [])
  }
})

test('sitemap and homepage selection sort unique candidates before limiting and retain a failed slot', async (t) => {
  const names = ['z', 'b', 'b', 'd', 'a', 'c', '']
  const pages = {
    '/': page(names.map((p) => `<a href="/${p}">link</a>`).join('')),
    '/sitemap.xml': map(names),
    '/a': page('<h1>A</h1>'),
    '/b': 404,
    '/c': page('<h1>C</h1>'),
  }
  const { run, seen } = fixture(t, pages)
  for (const source of ['sitemap', 'homepage-links']) {
    const d = (await run('ai.llms-txt-draft', { url: site, maxPages: 3 })).data
    assert.equal(d.source, source)
    assert.deepEqual(d.selection, {
      candidates: 5,
      selected: 3,
      omitted: 2,
      discoveryComplete: true,
    })
    assert.deepEqual(
      d.entries.map((e) => e.title),
      ['A', 'C'],
    )
    assert.equal(d.pages, 2)
    assert.deepEqual(d.failures, [{ url: `${site}b`, code: 'HTTP_404' }])
    assert.deepEqual(seen.slice(-3), ['/a', '/b', '/c'])
    pages['/sitemap.xml'] = map([''])
  }
})

test('candidate omissions count only observed seeds when discovery reaches its own ceiling', async (t) => {
  const pages = {
    '/': page('<h1>Classes</h1>'),
    '/sitemap.xml': map(Array.from({ length: 2010 }, (_, i) => `site/${i}`)),
    '/site/0': page('<h1>A</h1>'),
  }
  const { run } = fixture(t, pages)
  const limited = await run('ai.llms-txt-draft', { url: site, maxPages: 1 })
  assert.deepEqual(limited.data.selection, {
    candidates: 2000,
    selected: 1,
    omitted: 1999,
    discoveryComplete: false,
  })
  assert.equal(limited.coverage.status, 'partial')
  assert.match(limited.coverage.reasons.join(' '), /2000/)
  pages['/sitemap.xml'] = 404
  pages['/'] = page(
    `${'<a href="/site/0">A</a>'.repeat(1000)}<a href="/hidden">Other</a>`,
  )
  const fallback = await run('ai.llms-txt-draft', { url: site, maxPages: 1 })
  assert.deepEqual(fallback.data.selection, {
    candidates: 1,
    selected: 1,
    omitted: 0,
    discoveryComplete: false,
  })
  assert.match(fallback.coverage.reasons.join(' '), /1,000 links/)
})

test('query coverage distinguishes no observations, empty term sets, censored pairs and canonical disagreement', async (t) => {
  const queries = []
  const pages = {
    '/': page(
      '<main><h1>Clay work</h1><p style="display:none">Tuition</p></main>',
    ),
  }
  const { run } = fixture(t, pages, queries)
  const read = (maxQueries = 100) =>
    run('ai.query-coverage', { url: site, site, maxQueries })
  for (const variant of [[], ['how do I']]) {
    queries.push(...variant)
    const r = await read()
    assert.equal(r.coverage.status, 'unavailable')
    assert.equal(r.data.comparableQueries, 0)
    assert.deepEqual(r.findings, [])
    if (!queries.length)
      assert.match(r.coverage.reasons.join(' '), /zero demand/)
    else assert.equal(r.data.queries[0].bodyCoverage, null)
  }
  queries.unshift('clay tuition')
  const capped = await read(1)
  assert.equal(capped.data.sampleOnly, true)
  assert.deepEqual(capped.data.missingTerms, [
    { term: 'tuition', impressions: 25 },
  ])
  assert.deepEqual(capped.findings, [])
  const observed = await read()
  assert.equal(observed.data.sampleOnly, false)
  assert.equal(observed.data.comparableQueries, 1)
  assert.equal(observed.findings[0].code, 'query-term-missing')
  pages['/'] = page(
    '<p>Clay work</p>',
    '<link rel="canonical" href="/course/">',
  )
  const other = await read()
  assert.deepEqual(other.findings, [])
  assert.match(other.coverage.reasons.join(' '), /canonical differs/)
})

test('FAQ brief excludes footer and hidden answers, preserves observed misses on a provider cap and withholds editorial findings', async (t) => {
  const queries = [
    'how to adjust the strap',
    'when can i return a helmet',
    'is free delivery available',
  ]
  const pages = {
    '/': page(
      '<main><p>Workshop rules</p><p style="display:none">Free delivery available</p><footer><h2>How to adjust the strap?</h2></footer></main>',
    ),
  }
  const { run } = fixture(t, pages, queries)
  const faq = (maxRows = 5) =>
    run('search.faq-brief', { site, maxRows, checkPages: true })
  const capped = await faq(3)
  assert.equal(capped.data.sampleOnly, true)
  assert.equal(capped.data.pages[0].unanswered, 3)
  assert.deepEqual(capped.findings, [])
  const observed = await faq()
  assert.equal(observed.data.sampleOnly, false)
  assert.equal(observed.findings[0].code, 'faq-unanswered')
  pages['/'] = page(
    `<main><p>How to adjust the strap?</p><p>${'word '.repeat(220)} Free delivery available</p></main>`,
  )
  const clipped = await faq()
  const p = clipped.data.pages[0]
  assert.equal(p.check.clipped, true)
  assert.equal(p.unanswered, null)
  assert.equal(p.questions.filter((q) => q.answered === true).length, 1)
  assert.equal(p.questions.filter((q) => q.answered === null).length, 2)
  assert.deepEqual(clipped.findings, [])
})

test('schema dates use the displayed local day while ordering still uses the actual instant', async (t) => {
  const data = {
    '@type': 'Article',
    datePublished: '2026-11-02T00:15:00+14:00',
    dateModified: '2026-10-31T23:15:00-11:00',
  }
  const pages = {
    '/': page('<p>November 2, 2026</p><p>October 31, 2026</p>', schema(data)),
  }
  const { run } = fixture(t, pages)
  const check = () => run('site.schema-match', { urls: [site] })
  const r = await check()
  assert.equal(r.data.pages[0].claimsVisible, 2)
  assert.deepEqual(r.findings, [])
  pages['/'] = page(
    `<time datetime="${data.datePublished}"></time><p>November 1, 2026</p>`,
    schema(data),
  )
  assert.equal((await check()).data.pages[0].claimsVisible, 0)
  pages['/'] = page('<p>12/11/2026</p>', schema(data))
  assert.equal((await check()).data.pages[0].claimsVisible, 0)
})

test('price matching recognizes a decimal comma plus a grouped amount and preserves currency evidence', async (t) => {
  const product = schema({
    '@type': 'Product',
    offers: { price: '1299.50', priceCurrency: 'EUR' },
  })
  const pages = { '/': page('<p>1 299,50 €</p>', product) }
  const { run } = fixture(t, pages)
  const check = () => run('site.schema-match', { urls: [site] })
  for (const body of ['1 299,50 €', 'EUR 1.299,50', '1 299,50 EUR']) {
    pages['/'] = page(`<p>${body}</p>`, product)
    assert.equal((await check()).data.pages[0].claimsVisible, 1)
  }
  pages['/'] = page('<p>1 299,50 USD</p>', product)
  assert.equal((await check()).findings[0].code, 'schema-price-mismatch')
  pages['/'] = [206, page('<p>49 EUR</p>', product)]
  const partial = await check()
  assert.deepEqual(partial.findings, [])
  assert.equal(partial.data.failures[0].code, 'HTTP_206')
})

test('schema validation distinguishes a supported FAQ structure from result eligibility, bounds unknown labels and nested objects', async (t) => {
  const faq = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [
      {
        '@type': 'Question',
        name: 'How long?',
        acceptedAnswer: { '@type': 'Answer', text: '30 minutes.' },
      },
    ],
  }
  const pages = { '/': page('<p>30 minutes.</p>', schema(faq)) }
  const { run } = fixture(t, pages)
  const r = await run('site.schema-validate', { urls: [site] })
  assert.equal(r.data.types.FAQPage.errors, 0)
  assert.match(
    r.data.faqEligibilitySource,
    /^https:\/\/developers\.google\.com\/search\/updates/,
  )
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ['schema-restricted-type'],
  )
  const deep = Array.from({ length: 2000 }).reduce((n) => ({ child: n }), faq)
  const checked = validateJsonLd([deep, faq])
  assert.equal(checked.capped, true)
  assert.deepEqual(
    checked.checks.map((c) => c.type),
    ['FAQPage', 'Question', 'Answer'],
  )
  const labels = validateJsonLd([
    { '@type': Array.from({ length: 51 }, (_, i) => `Unrecognised${i}`) },
  ])
  assert.equal(labels.capped, true)
  assert.equal(labels.unknownTypes.length, 50)
})
