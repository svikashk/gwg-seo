import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { runReport, suggestStructuredData } from '../dist/index.js'

let server, base

const footer = `<footer><img src="/img/acme-logo.png" alt="Acme logo"><a href="https://www.linkedin.com/company/acme-example">LinkedIn</a><a href="https://github.com/acme-example">GitHub</a><a href="/about">About</a></footer>`

const PAGES = {
  '/': `<html><head><title>Acme</title><meta property="og:site_name" content="Acme"></head><body><header><img src="/img/acme-logo.png" alt="Acme logo"></header><h1>Acme analytics</h1>${footer}</body></html>`,
  '/blog/launch-notes/': `<html><head><title>Launch notes</title></head><body>
    <nav aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li><a href="/blog/">Blog</a></li><li aria-current="page">Launch notes</li></ol></nav>
    <article><h1>Launch notes for December</h1>
      <p class="byline">By <a rel="author" href="/authors/jo">Jo Rivera</a></p>
      <p>Published <time class="published" datetime="2026-12-01">Dec 1</time>, updated <time class="updated" datetime="2026-12-05">Dec 5</time></p>
      <img src="/img/launch.png" alt="chart">
      <h2>Does it work offline?</h2><p>Yes, reports run locally.</p>
      <h2>Is there a free plan?</h2><p>Yes, for one site.</p>
    </article>${footer}</body></html>`,
  '/pricing/pro': `<html><head><title>Pro</title></head><body><h1>Acme Pro</h1><div class="plan"><span class="price">USD 49</span> per user / month for software</div><div hidden><span class="price">$1</span></div></body></html>`,
  '/widgets/blue-widget': `<html><head><title>Blue widget</title></head><body><h1>Blue widget</h1><p class="product-price">€12.50</p></body></html>`,
  '/plain': `<html><head><title>Plain</title></head><body><p>No heading here.</p></body></html>`,
}

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, base).pathname
    if (path === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end('User-agent: *\nDisallow: /private\n')
    }
    const body = PAGES[path]
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html' })
    res.end(body ?? '<html><body>missing</body></html>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())
const ctx = { network: { allowPrivate: true } }

test('site.schema-generate builds JSON-LD from visible facts with sources', async () => {
  const r = await runReport(
    'site.schema-generate',
    { urls: [`${base}/`, `${base}/blog/launch-notes/`, `${base}/pricing/pro`] },
    ctx,
  )
  assert.equal(r.data.pages.length, 3)
  const [home, post, pro] = r.data.pages
  const type = (p, t) => p.entities.find((e) => e.type === t)

  const org = type(home, 'Organization')
  assert.deepEqual(org.jsonLd, {
    '@type': 'Organization',
    name: 'Acme',
    url: `${base}/`,
    logo: `${base}/img/acme-logo.png`,
    sameAs: [
      'https://www.linkedin.com/company/acme-example',
      'https://github.com/acme-example',
    ],
  })
  assert.match(org.sources.sameAs, /footer/)
  assert.ok(type(home, 'WebSite'))
  assert.equal(type(home, 'BreadcrumbList'), undefined)
  assert.equal(home.jsonLd['@context'], 'https://schema.org')

  const article = type(post, 'BlogPosting')
  assert.equal(article.jsonLd.headline, 'Launch notes for December')
  assert.deepEqual(article.jsonLd.author, {
    '@type': 'Person',
    name: 'Jo Rivera',
    url: `${base}/authors/jo`,
  })
  assert.equal(article.jsonLd.datePublished, '2026-12-01')
  assert.equal(article.jsonLd.dateModified, '2026-12-05')
  assert.equal(article.sources.headline, 'h1')
  assert.deepEqual(article.toFill, [])
  const crumbs = type(post, 'BreadcrumbList').jsonLd.itemListElement
  assert.deepEqual(
    crumbs.map((c) => [c.position, c.name]),
    [
      [1, 'Home'],
      [2, 'Blog'],
      [3, 'Launch notes'],
    ],
  )
  const faq = type(post, 'FAQPage')
  assert.equal(faq.jsonLd.mainEntity.length, 2)
  assert.equal(
    faq.jsonLd.mainEntity[0].acceptedAnswer.text,
    'Yes, reports run locally.',
  )
  assert.ok(faq.notes.some((n) => /May 7, 2026/.test(n)))
  assert.equal(type(post, 'Product'), undefined)

  const app = type(pro, 'SoftwareApplication')
  assert.deepEqual(app.jsonLd.offers, {
    '@type': 'Offer',
    price: '49',
    priceCurrency: 'USD',
  })
  assert.deepEqual(app.toFill, ['aggregateRating or review'])
  const crumbPath = type(pro, 'BreadcrumbList')
  assert.match(crumbPath.sources.itemListElement, /URL path/)
  assert.deepEqual(
    r.findings.map((f) => [f.code, f.url]),
    [['schema-suggestion-incomplete', `${base}/pricing/pro`]],
  )
})

test('site.schema-generate never invents: no price, no heading, failures reported', async () => {
  const r = await runReport(
    'site.schema-generate',
    { urls: [`${base}/plain`, `${base}/missing`, `${base}/private/x`] },
    ctx,
  )
  assert.equal(r.data.pages.length, 1)
  assert.deepEqual(r.data.pages[0].entities, [])
  assert.equal(r.data.pages[0].jsonLd, null)
  assert.deepEqual(
    r.data.failures.map((f) => f.code),
    ['HTTP_404', 'ROBOTS_DISALLOWED'],
  )
  const none = await runReport(
    'site.schema-generate',
    { urls: [`${base}/missing`] },
    ctx,
  )
  assert.equal(none.coverage.status, 'unavailable')
  await assert.rejects(runReport('site.schema-generate', { urls: [] }, ctx), {
    code: 'INVALID_INPUT',
  })
})

test('suggestStructuredData: product price currency and hidden prices', () => {
  const product = suggestStructuredData(
    PAGES['/widgets/blue-widget'],
    'https://acme.example/widgets/blue-widget',
  )
  const p = product.entities.find((e) => e.type === 'Product')
  assert.deepEqual(p.jsonLd.offers, {
    '@type': 'Offer',
    price: '12.50',
    priceCurrency: 'EUR',
  })
  assert.deepEqual(p.toFill, [])
  const hidden = suggestStructuredData(
    '<html><body><h1>Thing</h1><div hidden><span class="price">$5</span></div></body></html>',
    'https://acme.example/thing',
  )
  assert.equal(
    hidden.entities.find((e) => e.type === 'Product'),
    undefined,
  )
})

test('recurring physical products do not imply software, and ambiguous prices require review', () => {
  const draft = (html) =>
    suggestStructuredData(
      `<html><body><h1>Coffee</h1><div>${html}</div></body></html>`,
      'https://example.com/coffee',
    ).entities.find((e) => e.type === 'Product')
  const monthly = draft('<span class="price">$1200.50</span> CAD per month')
  assert.equal(monthly.jsonLd.offers.price, '1200.50')
  assert.equal(monthly.jsonLd.offers.priceCurrency, 'CAD')
  for (const unknown of [
    '<span class="price">$25</span> per month',
    '<span class="price">$25</span> USD or CAD',
    '<span class="price">$25</span><b hidden>USD software</b>',
  ]) {
    const d = draft(unknown)
    assert.ok(d.toFill.some((s) => s.includes('priceCurrency')))
    assert.equal(d.jsonLd.offers.priceCurrency, undefined)
  }
  assert.equal(draft('<span class="price">$24,95</span>'), undefined)
})
