import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { runReport } from '../dist/index.js'

let server, base
const now = new Date('2026-12-07T00:00:00Z')
const net = { network: { allowPrivate: true }, now }

const page = ({ title, head = '', body = '', lang = 'en' }) =>
  `<!doctype html><html lang="${lang}"><head><title>${title}</title><meta name="description" content="d">${head}</head><body><h1>${title}</h1>${body}</body></html>`
const ld = (obj) =>
  `<script type="application/ld+json">${JSON.stringify(obj)}</script>`
const canon = (p) => `<link rel="canonical" href="${base}${p}">`
const alt = (lang, p) =>
  `<link rel="alternate" hreflang="${lang}" href="${base}${p}">`

const seoText =
  'Technical SEO audit guide: crawl budget, canonical tags, sitemap hygiene, structured data validation, redirect chains and internal linking for growth teams.'

function routes() {
  return {
    '/': page({
      title: 'Home',
      head:
        canon('/') +
        alt('en', '/') +
        alt('de', '/de/') +
        alt('fr', '/fr/') +
        alt('en-UK', '/uk/') +
        ld({
          '@context': 'https://schema.org',
          '@type': 'Organization',
          name: 'Example',
          url: base,
        }),
      body: [
        '/de/',
        '/fr/',
        '/a/',
        '/b/',
        '/c/',
        '/loop1',
        '/loop2',
        '/x',
        '/noidx',
        '/y',
        '/old-2023/',
        '/product/',
        '/guide/',
        '/checklist/',
      ]
        .map((p) => `<a href="${p}">${p}</a>`)
        .join(' '),
    }),
    '/de/': page({
      title: 'Start',
      lang: 'de',
      head: canon('/de/') + alt('en', '/') + alt('de', '/de/'),
    }),
    '/fr/': page({ title: 'Accueil', lang: 'fr', head: canon('/fr/') }),
    '/a/': page({ title: 'A', head: canon('/b/') }),
    '/b/': page({ title: 'B', head: canon('/c/') }),
    '/c/': page({ title: 'C', head: canon('/c/') }),
    '/loop1': page({ title: 'L1', head: canon('/loop2') }),
    '/loop2': page({ title: 'L2', head: canon('/loop1') }),
    '/noidx': page({
      title: 'Hidden',
      head: '<meta name="robots" content="noindex">',
    }),
    '/x': page({ title: 'X', head: canon('/noidx') }),
    '/y': page({
      title: 'Y',
      head: `<link rel="canonical" href="${base.replace('http:', 'https:')}/y">`,
    }),
    '/old-2023/': page({
      title: 'Best tools 2023',
      head:
        canon('/old-2023/') +
        ld({
          '@context': 'https://schema.org',
          '@type': 'Article',
          headline: 'Best tools',
          datePublished: '2023-01-01',
          dateModified: '2023-02-01',
        }),
      body: '<p>The latest pricing is $49 per month as of 2023.</p>',
    }),
    '/product/': page({
      title: 'Widget',
      head:
        canon('/product/') +
        ld({
          '@context': 'https://schema.org',
          '@graph': [
            { '@type': 'Product', name: 'Widget', image: '/w.png' },
            {
              '@type': 'FAQPage',
              mainEntity: [{ '@type': 'Question', name: 'Q?' }],
            },
            {
              '@type': 'Event',
              name: 'Launch',
              startDate: 'next tuesday',
              location: 'Online',
            },
          ],
        }) +
        '<script type="application/ld+json">{bad json</script>',
    }),
    '/guide/': page({
      title: 'Technical SEO audit guide',
      head: canon('/guide/'),
      body: `<p>${seoText} ${seoText}</p>`,
    }),
    '/checklist/': page({
      title: 'Technical SEO audit checklist',
      head: canon('/checklist/'),
      body: `<p>${seoText} Use this checklist with the technical seo audit guide every quarter.</p>`,
    }),
  }
}

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const r = routes()
    if (path === '/robots.txt') {
      res.end(`User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml`)
      return
    }
    if (path === '/sitemap.xml') {
      res.setHeader('Content-Type', 'application/xml')
      const urls = Object.keys(r)
        .map(
          (p) =>
            `<url><loc>${base}${p}</loc><lastmod>2026-12-06</lastmod>${p === '/' ? `<xhtml:link rel="alternate" hreflang="en" href="${base}/"/><xhtml:link rel="alternate" hreflang="de" href="${base}/de/"/>` : ''}</url>`,
        )
        .join('')
      res.end(
        `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${urls}</urlset>`,
      )
      return
    }
    if (path === '/abcdef123456.txt') {
      res.end('abcdef123456\n')
      return
    }
    if (path === '/wrongkey1234.txt') {
      res.end('something-else')
      return
    }
    if (r[path]) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(r[path])
      return
    }
    res.writeHead(404, { 'Content-Type': 'text/html' }).end('nope')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

const codes = (r) => r.findings.map((f) => f.code)

test('site.schema-validate flags required gaps, formats, restricted types, and invalid JSON', async () => {
  const r = await runReport(
    'site.schema-validate',
    { urls: [`${base}/product/`, `${base}/`] },
    net,
  )
  const c = codes(r)
  assert.ok(c.includes('schema-invalid-json'))
  assert.ok(c.includes('schema-restricted-type'))
  const required = r.findings
    .filter((f) => f.code === 'schema-required-missing')
    .map((f) => f.observation)
    .join('\n')
  assert.match(
    required,
    /Product .*missing required offers or review or aggregateRating/,
  )
  assert.match(required, /Question .*missing required acceptedAnswer/)
  assert.match(required, /Event .*startDate is not an ISO 8601 date/)
  assert.ok(
    r.findings.some(
      (f) =>
        f.code === 'schema-recommended-missing' &&
        /Organization.*logo/.test(f.observation),
    ),
  )
  assert.equal(r.data.pagesWithJsonLd, 2)
  assert.ok(r.coverage.reasons.some((x) => /HowTo rich results/.test(x)))
  await assert.rejects(runReport('site.schema-validate', {}, net), {
    code: 'INVALID_INPUT',
  })
})

test('site.hreflang finds invalid codes, missing return links, broken targets, and source mismatch', async () => {
  const r = await runReport(
    'site.hreflang',
    { url: `${base}/`, maxPages: 20 },
    net,
  )
  const c = codes(r)
  assert.ok(
    r.findings.some(
      (f) => f.code === 'hreflang-invalid-code' && /GB/.test(f.observation),
    ),
  )
  assert.ok(
    r.findings.some(
      (f) => f.code === 'hreflang-no-return' && /\/fr\//.test(f.observation),
    ),
  )
  assert.ok(c.includes('hreflang-target-error')) // /uk/ is a 404
  assert.ok(c.includes('hreflang-no-x-default'))
  assert.ok(c.includes('hreflang-source-mismatch'))
  // /de/ links back, so no return-link finding for it.
  assert.ok(
    !r.findings.some(
      (f) => f.code === 'hreflang-no-return' && /\/de\/ /.test(f.observation),
    ),
  )
  assert.ok(r.data.pagesAnnotated >= 2)
})

test('site.canonical-consistency detects chains, loops, noindex targets, protocol mismatch', async () => {
  const r = await runReport(
    'site.canonical-consistency',
    { url: `${base}/`, maxPages: 30 },
    net,
  )
  const c = codes(r)
  for (const code of [
    'canonical-chain',
    'canonical-loop',
    'canonical-to-noindex',
    'canonical-protocol-mismatch',
    'sitemap-non-canonical',
    'links-to-non-canonical',
  ])
    assert.ok(c.includes(code), code)
  const a = r.data.pages.find((p) => p.url === `${base}/a/`)
  assert.equal(a.status, 'chain')
})

test('site.freshness flags stale, outdated year, time-sensitive wording, autogenerated lastmod', async () => {
  const r = await runReport(
    'site.freshness',
    { url: `${base}/`, maxPages: 30 },
    net,
  )
  const old = r.findings.filter((f) => f.url === `${base}/old-2023/`)
  const oc = old.map((f) => f.code)
  assert.ok(oc.includes('content-stale'))
  assert.ok(oc.includes('title-year-outdated'))
  assert.ok(oc.includes('time-sensitive-stale'))
  assert.ok(oc.includes('date-signals-disagree'))
  assert.ok(codes(r).includes('sitemap-lastmod-autogenerated'))
  assert.ok(codes(r).includes('date-signals-missing'))
  const row = r.data.pages.find((p) => p.url === `${base}/old-2023/`)
  assert.equal(row.published, '2023-01-01')
  assert.ok(row.timeSensitive.includes('price'))
})

test('site.link-suggestions proposes unlinked related pages with anchors and a demand boost', async () => {
  const fetch = async (url, init) => {
    assert.match(String(url), /searchAnalytics/)
    assert.equal(JSON.parse(init.body).dimensions[0], 'page')
    return new Response(
      JSON.stringify({
        rows: [
          {
            keys: [`${base}/guide/`],
            clicks: 5,
            impressions: 1000,
            ctr: 0.005,
            position: 8,
          },
        ],
      }),
      { status: 200 },
    )
  }
  const r = await runReport(
    'site.link-suggestions',
    {
      urls: [
        `${base}/guide/`,
        `${base}/checklist/`,
        `${base}/c/`,
        `${base}/b/`,
      ],
      site: 'sc-domain:example.com',
      minScore: 0.05,
    },
    { ...net, google: { accessToken: 't', fetch } },
  )
  const toGuide = r.data.suggestions.find(
    (s) => s.source === `${base}/checklist/` && s.target === `${base}/guide/`,
  )
  assert.ok(toGuide, 'checklist -> guide suggested')
  assert.ok(toGuide.demandBoost > 1)
  assert.equal(toGuide.anchorFoundInSource, true)
  assert.match(toGuide.anchor, /technical seo audit guide/)
  assert.ok(toGuide.sharedTerms.length)
  assert.ok(r.coverage.reasons.some((x) => /demandBoost/.test(x)))
})

test('site.indexnow dry run verifies the key and sends nothing; submit posts once', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(null, { status: 202 })
  }
  const ctx = { ...net, fetch, env: {} }
  const dry = await runReport(
    'site.indexnow',
    { url: `${base}/`, since: '2026-12-01', key: 'abcdef123456' },
    ctx,
  )
  assert.equal(dry.data.dryRun, true)
  assert.equal(dry.data.keyVerified, true)
  assert.ok(dry.data.urlCount >= 10)
  assert.equal(calls.length, 0)
  assert.match(dry.coverage.reasons[0], /Dry run/)

  const sent = await runReport(
    'site.indexnow',
    {
      url: `${base}/`,
      urls: [`${base}/c/`, 'https://other.example/x'],
      key: 'abcdef123456',
      submit: true,
    },
    ctx,
  )
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.indexnow.org/indexnow')
  assert.deepEqual(calls[0].body.urlList, [`${base}/c/`])
  assert.equal(calls[0].body.host, new URL(base).host)
  assert.equal(sent.data.submission.accepted, true)
  assert.equal(sent.data.rejected.length, 1)

  await assert.rejects(
    runReport(
      'site.indexnow',
      {
        url: `${base}/`,
        urls: [`${base}/c/`],
        key: 'wrongkey1234',
        submit: true,
      },
      ctx,
    ),
    { code: 'INDEXNOW_KEY_UNVERIFIED' },
  )
  await assert.rejects(
    runReport(
      'site.indexnow',
      { url: `${base}/`, urls: [`${base}/c/`], submit: true },
      ctx,
    ),
    { code: 'CREDENTIAL_MISSING' },
  )
  const missing = await runReport(
    'site.indexnow',
    { url: `${base}/`, urls: [`${base}/c/`] },
    ctx,
  )
  assert.ok(codes(missing).includes('indexnow-key-missing'))
  assert.equal(calls.length, 1)
})

test('deep-site finding codes are all explained', async () => {
  const r = await runReport('site.explain-issue', {}, {})
  const known = new Set(r.data.issues.map((i) => i.code))
  for (const code of [
    'canonical-loop',
    'hreflang-no-return',
    'schema-required-missing',
    'time-sensitive-stale',
    'indexnow-rejected',
  ])
    assert.ok(known.has(code), code)
})
