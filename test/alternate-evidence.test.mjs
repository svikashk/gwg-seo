import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { runReport } from '../dist/index.js'

let server, base
const net = { network: { allowPrivate: true } }
const alternates = (pairs) =>
  pairs
    .map(
      ([language, path]) =>
        `<link rel="alternate" hreflang="${language}" href="${base}${path}"/>`,
    )
    .join('')
const xml = (path, pairs) =>
  `<url><loc>${base}${path}</loc>${alternates(pairs).replaceAll('<link', '<xhtml:link')}</url>`
before(async () => {
  server = createServer((req, res) => {
    const path = req.url
    if (path === '/robots.txt') return res.end('User-agent: *\nAllow: /')
    if (path === '/map.xml') {
      res.setHeader('Content-Type', 'application/xml')
      return res.end(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${xml(
          '/en',
          [
            ['en', '/en'],
            ['fr', '/fr'],
            ['de', '/gone'],
            ['es', '/es'],
            ['es', '/es2'],
          ],
        )}${xml('/fr', [['fr', '/fr']])}</urlset>`,
      )
    }
    if (path.startsWith('/move/'))
      return res.writeHead(302, { Location: path.slice(5) }).end()
    res.setHeader('Content-Type', 'text/html')
    if (/^\/\d+$/.test(path))
      return res.writeHead(Number(path.slice(1))).end('<h1>Unavailable</h1>')
    if (path === '/gone') return res.writeHead(404).end('<h1>Removed</h1>')
    const links =
      path === '/en'
        ? alternates([
            ['en', '/en'],
            ['de', '/404'],
            ['it', '/429'],
          ])
        : ''
    res.end(
      `<html><head><title>Test</title>${links}</head><body><h1>Page</h1></body></html>`,
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

test('robots rules apply only to the selected scheme, host and port', async () => {
  for (const path of [
    '//other.example/pricing',
    base.replace('http:', 'https:'),
    'http://127.0.0.1:1/',
  ]) {
    await assert.rejects(
      runReport('site.bot-access', { url: base, paths: [path] }, net),
      { code: 'INVALID_INPUT' },
    )
  }
  const ok = await runReport(
    'site.bot-access',
    { url: base, paths: ['/pricing', `${base}/docs`] },
    net,
  )
  assert.deepEqual(
    ok.data.crawlers[0].paths.map((p) => p.url),
    [`${base}/pricing`, `${base}/docs`],
  )
})

test('blocked HTTP responses preserve status and chain without implying a broken redirect', async () => {
  const statuses = [401, 403, 407, 429, 451]
  const paths = statuses.flatMap((n) => [`/${n}`, `/move/${n}`])
  const r = await runReport(
    'site.redirects',
    { urls: [...paths, '/move/404'].map((p) => base + p), variants: false },
    net,
  )
  for (const trace of r.data.traces.slice(0, -1)) {
    assert.equal(trace.outcome, 'blocked')
    assert.equal(trace.reason, `HTTP_${trace.final.status}`)
    assert.equal(trace.hops.length, trace.input.includes('/move/') ? 1 : 0)
  }
  assert.deepEqual(
    r.findings.filter((f) => f.code === 'redirect-to-error').map((f) => f.url),
    [`${base}/move/404`],
  )
  assert.equal(r.coverage.status, 'partial')
})

test('hreflang on a supplied list checks known 404s and the explicit sitemap, including sitemap-only alternates', async () => {
  const r = await runReport(
    'site.hreflang',
    {
      urls: ['/en', '/404', '/429', '/fr'].map((p) => base + p),
      sitemap: `${base}/map.xml`,
    },
    net,
  )
  assert.equal(r.data.sitemapUrlsAnnotated, 2)
  const has = (code, pattern) =>
    r.findings.some((f) => f.code === code && pattern.test(f.observation))
  assert.ok(has('hreflang-target-error', /\/404 returned HTTP 404/))
  assert.ok(has('hreflang-target-error', /\/gone returned HTTP 404/))
  assert.ok(has('hreflang-source-mismatch', /sitemap/))
  assert.ok(has('hreflang-conflict', /es2/))
  assert.ok(has('hreflang-no-return', /sitemap entry.*\/fr/))
  assert.ok(!has('hreflang-no-return', /\/404|\/429/))
  assert.ok(!has('hreflang-target-error', /\/429/))
  assert.deepEqual(r.data.unverifiedSample, [`${base}/429`])
})

test('hreflang keeps blocked status and budget omissions separate from a proven missing target', async () => {
  const r = await runReport('site.hreflang', { urls: [`${base}/en`] }, net)
  assert.equal(r.data.targetsUnverified, 1)
  assert.ok(
    r.findings.some(
      (f) =>
        f.code === 'hreflang-target-error' && f.observation.includes('404'),
    ),
  )
  const budget = await runReport(
    'site.hreflang',
    { urls: [`${base}/en`], maxTargets: 0 },
    net,
  )
  assert.equal(budget.data.targetsProbed, 0)
  assert.equal(budget.data.targetsUnverified, 2)
  assert.ok(!budget.findings.some((f) => f.code === 'hreflang-target-error'))
})

test('sitemap parsers reject crossed URL and index entry types', async () => {
  const { parseSitemap } = await import('../dist/crawl.js')
  const { parseSitemapDetailed } = await import(
    '../dist/reports/deep-site-lib.js'
  )
  for (const parse of [parseSitemap, parseSitemapDetailed]) {
    for (const [root, entry] of [
      ['urlset', 'sitemap'],
      ['sitemapindex', 'url'],
    ]) {
      const body = `<${root}><${entry}><loc>https://example.com/</loc></${entry}></${root}>`
      assert.throws(() => parse(body, 100), { code: 'SITEMAP_FORMAT' })
    }
  }
})

test('sitemap seeding reports omitted declarations and invalid entries alongside usable URLs', async () => {
  const { seedFromSitemaps } = await import('../dist/crawl.js')
  const maps = Array.from({ length: 12 }, (_, i) => `${base}/${i}.xml`)
  const reasons = []
  const result = await seedFromSitemaps(
    {
      policy: async () => ({ getSitemaps: () => maps }),
      network: {
        get: async (url) => ({
          status: 200,
          body: `<urlset><url><loc>${url}/p</loc></url><url><loc>/invalid</loc></url></urlset>`,
        }),
      },
    },
    base,
    base,
    reasons,
  )
  assert.deepEqual(result.sitemaps, maps.slice(0, 10))
  assert.equal(result.urls.length, 10)
  assert.match(reasons.join(' '), /first 10 of 12/)
  assert.match(reasons.join(' '), /Invalid URL entries/)
})
