import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { LocalStore, listReports, runReport } from '../dist/index.js'

let server, base, dir, store
let noindexA = false
const filler = (n) =>
  Array.from({ length: n }, (_, i) => `word${i % 50} sentence`).join(' ')
const page = (title, body, extra = '') =>
  `<!doctype html><html lang="en"><head><title>${title}</title><meta name="description" content="Desc ${title}">${extra}</head><body><h1>${title}</h1>${body}</body></html>`

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gwg-tech-'))
  store = new LocalStore(join(dir, 'store'))
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    const html = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'text/html' })
      res.end(body)
    }
    if (path === '/robots.txt')
      return res.end(
        `User-agent: *\nDisallow: /hidden\n\nUser-agent: GPTBot\nDisallow: /\n\nUser-agent: PerplexityBot\nDisallow: /a\n\nSitemap: ${base}/sitemap.xml`,
      )
    if (path === '/sitemap.xml') {
      res.setHeader('Content-Type', 'application/xml')
      return res.end(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['/', '/a', '/orphan', '/p/1', '/p/2', '/p/3', '/p/4'].map((p) => `<url><loc>${base}${p}</loc></url>`).join('')}</urlset>`,
      )
    }
    if (path === '/')
      return html(
        200,
        page(
          'Home',
          `<a href="/a">A</a><a href="/b">click here</a><a href="/old-guide">Old</a><a href="/redir">R</a><a href="/hidden">H</a><a href="/p/1">P1</a><img src="/img.png" alt="x"><img src="/missing.png" alt="y">`,
          `<link rel="canonical" href="${base}/">`,
        ),
      )
    if (path === '/a')
      return html(
        200,
        page(
          'Guide alpha',
          `<a href="/">Home</a><a href="/b">B</a>`,
          noindexA
            ? '<meta name="robots" content="noindex">'
            : `<link rel="canonical" href="${base}/a">`,
        ),
      )
    if (path === '/b') return html(200, page('Bravo', '<a href="/">Home</a>'))
    if (path === '/orphan') return html(200, page('Orphan', 'Alone'))
    if (path.startsWith('/p/'))
      return html(
        200,
        page(
          'Product',
          `<a href="/p/2">n</a><a href="/p/3">n</a><a href="/p/4">n</a> ${filler(60)}`,
        ),
      )
    if (path === '/redir') {
      res.writeHead(301, { Location: '/a' })
      return res.end()
    }
    if (path === '/r1') {
      res.writeHead(302, { Location: '/r2' })
      return res.end()
    }
    if (path === '/r2') {
      res.writeHead(301, { Location: '/r3' })
      return res.end()
    }
    if (path === '/r3') {
      res.writeHead(301, { Location: '/a' })
      return res.end()
    }
    if (path === '/loop1') {
      res.writeHead(301, { Location: '/loop2' })
      return res.end()
    }
    if (path === '/loop2') {
      res.writeHead(301, { Location: '/loop1' })
      return res.end()
    }
    if (path === '/img.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end('png')
    }
    html(404, page('Not found', ''))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(async () => {
  server.close()
  await rm(dir, { recursive: true, force: true })
})
const ctx = () => ({ network: { allowPrivate: true }, store })

test('catalog lists the technical reports with categories', () => {
  const ids = listReports().map((r) => r.id)
  for (const id of [
    'site.url-batch',
    'site.internal-links',
    'site.link-check',
    'site.broken-url-redirects',
    'site.redirects',
    'site.crawl-save',
    'site.crawl-list',
    'site.crawl-compare',
    'site.finding-urls',
    'site.finding-guide',
    'site.crawl-watch',
    'site.bot-access',
    'site.access-logs',
    'site.template-audit',
    'site.pagespeed',
    'index.inspect',
    'index.action-plan',
    'index.changes',
    'setup.status',
  ])
    assert.ok(ids.includes(id), id)
})

test('site.url-batch inspects a list and records robots-blocked URLs as failures', async () => {
  const r = await runReport(
    'site.url-batch',
    { urls: [`${base}/a`, `${base}/hidden`] },
    ctx(),
  )
  assert.equal(r.data.pages.length, 1)
  assert.equal(r.data.failures[0].code, 'ROBOTS_DISALLOWED')
  assert.equal(r.coverage.status, 'partial')
})

test('link-check separates broken, redirected, and blocked targets', async () => {
  const r = await runReport(
    'site.link-check',
    { url: base, maxPages: 3, maxDepth: 0 },
    ctx(),
  )
  const by = Object.fromEntries(r.data.issues.map((i) => [i.target, i]))
  assert.equal(by[`${base}/old-guide`].outcome, 'broken')
  assert.equal(by[`${base}/missing.png`].outcome, 'broken')
  assert.equal(by[`${base}/redir`].outcome, 'redirect')
  assert.equal(by[`${base}/hidden`].outcome, 'blocked')
  assert.ok(r.findings.some((f) => f.code === 'broken-image'))
  assert.ok(r.findings.some((f) => f.code === 'broken-link'))
  assert.ok(!r.findings.some((f) => f.url === `${base}/hidden`))
  assert.equal(r.coverage.status, 'partial')
})

test('internal-links keeps candidates tentative when robots hid a possible linking page', async () => {
  const r = await runReport(
    'site.internal-links',
    { url: base, maxPages: 20 },
    ctx(),
  )
  assert.ok(r.data.orphans.includes(`${base}/orphan`))
  assert.ok(r.data.summary.genericAnchors >= 1)
  const home = r.data.pages.find((p) => p.url === `${base}/`)
  assert.equal(home.depth, 0)
  assert.equal(r.data.orphansConfirmed, false)
  assert.ok(!r.findings.some((f) => f.code === 'orphan-page'))
  assert.match(r.coverage.reasons.join(' '), /could not be inspected/)
  assert.ok(r.data.pages.length >= r.data.summary.sitemapUrls)
})

test('site.broken-url-redirects suggests a live page for a broken URL, including Search Console pages', async () => {
  const fetch = async (url) => {
    assert.match(String(url), /searchAnalytics/)
    return new Response(
      JSON.stringify({
        rows: [
          {
            keys: [`${base}/guide-alpha-old`],
            clicks: 3,
            impressions: 90,
            ctr: 0.03,
            position: 8,
          },
        ],
      }),
    )
  }
  const r = await runReport(
    'site.broken-url-redirects',
    {
      url: base,
      maxPages: 6,
      site: `${base}/`,
      startDate: '2026-01-01',
      endDate: '2026-01-31',
    },
    { ...ctx(), google: { accessToken: 't', fetch } },
  )
  const gsc = r.data.broken.find((b) => b.url === `${base}/guide-alpha-old`)
  assert.equal(gsc.impressions, 90)
  assert.equal(gsc.suggestions[0].url, `${base}/a`)
  assert.ok(r.data.broken.some((b) => b.url === `${base}/old-guide`))
})

test('redirect-trace detects chains, temporary hops, and loops', async () => {
  const r = await runReport(
    'site.redirects',
    { urls: [`${base}/r1`, `${base}/loop1`], variants: false },
    ctx(),
  )
  const chain = r.data.traces.find((t) => t.input === `${base}/r1`)
  assert.equal(chain.hops.length, 3)
  assert.equal(chain.final.url, `${base}/a`)
  assert.equal(chain.temporary, true)
  const codes = r.findings.map((f) => f.code)
  for (const c of ['redirect-chain', 'temporary-redirect', 'redirect-loop'])
    assert.ok(codes.includes(c), c)
})

test('snapshots: history, diff, finding-urls, and crawl-watch', async () => {
  const opts = { url: `${base}/a`, maxPages: 3, maxDepth: 1 }
  const first = await runReport('site.crawl-save', opts, ctx())
  assert.match(first.data.savedAs, /^crawl-/)
  noindexA = true
  const watch = await runReport('site.crawl-watch', opts, ctx())
  noindexA = false
  assert.equal(watch.data.previous, first.data.savedAs)
  assert.ok(watch.findings.some((f) => f.code === 'noindex-added'))
  const history = await runReport(
    'site.crawl-list',
    { url: `${base}/a` },
    ctx(),
  )
  assert.equal(history.data.crawls.length, 2)
  const diff = await runReport(
    'site.crawl-compare',
    { url: `${base}/a` },
    ctx(),
  )
  assert.ok(diff.data.changes.some((c) => c.field === 'indexable'))
  const ids = { before: first.data.savedAs, after: watch.data.savedAs }
  for (const params of [{ before: ids.before }, { after: ids.after }])
    await assert.rejects(
      runReport('site.crawl-compare', { url: opts.url, ...params }, ctx()),
      { code: 'INVALID_INPUT' },
    )
  const explicit = await runReport(
    'site.crawl-compare',
    { url: opts.url, ...ids },
    ctx(),
  )
  assert.deepEqual(explicit.data, diff.data)
  await assert.rejects(
    runReport('site.crawl-compare', { url: `${base}/other`, ...ids }, ctx()),
    { code: 'SCOPE_MISMATCH' },
  )
  await assert.rejects(
    runReport(
      'site.finding-urls',
      { code: 'indexing-directive', url: `${base}/other`, snapshot: ids.after },
      ctx(),
    ),
    { code: 'SCOPE_MISMATCH' },
  )
  const affected = await runReport(
    'site.finding-urls',
    { code: 'indexing-directive', snapshot: watch.data.savedAs },
    ctx(),
  )
  assert.deepEqual(
    affected.data.urls.map((u) => u.url),
    [`${base}/a`],
  )
  await assert.rejects(
    runReport('site.crawl-compare', { url: `${base}/never` }, ctx()),
    /Fewer than two/,
  )
})

test('site.finding-guide covers codes emitted by reports', async () => {
  const all = await runReport('site.finding-guide', {}, ctx())
  const codes = all.data.issues.map((i) => i.code)
  for (const c of [
    'broken-link',
    'orphan-page',
    'duplicate-title',
    'index-crawled-not-indexed',
  ])
    assert.ok(codes.includes(c), c)
  await assert.rejects(
    runReport('site.finding-guide', { code: 'nope' }),
    /Unknown finding/,
  )
})

test('site.bot-access evaluates AI and search crawlers separately', async () => {
  const r = await runReport(
    'site.bot-access',
    { url: base, paths: ['/', '/a'] },
    ctx(),
  )
  const get = (a) => r.data.crawlers.find((c) => c.agent === a)
  assert.equal(get('GPTBot').specificGroup, true)
  assert.equal(get('GPTBot').paths[0].allowed, false)
  assert.equal(get('Googlebot').paths[1].allowed, true)
  assert.equal(get('PerplexityBot').paths[1].allowed, false)
  assert.ok(r.findings.some((f) => f.code === 'ai-crawler-blocked'))
  assert.ok(!r.findings.some((f) => f.code === 'search-crawler-blocked'))
})

test('server-logs requires permission and summarizes crawler families', async () => {
  const file = join(dir, 'access.log')
  const lines = []
  for (let i = 0; i < 30; i++)
    lines.push(
      `66.249.66.1 - - [0${(i % 3) + 1}/Dec/2026:10:00:00 +0000] "GET /p/${i % 4} HTTP/1.1" ${i % 2 ? 404 : 200} 512 "-" "Mozilla/5.0 (compatible; Googlebot/2.1)"`,
    )
  lines.push(
    '1.2.3.4 - - [01/Dec/2026:10:00:00 +0000] "GET / HTTP/1.1" 200 10 "-" "GPTBot/1.1"',
    'garbage line',
  )
  await writeFile(file, lines.join('\n'))
  await assert.rejects(
    runReport('site.access-logs', { file }, ctx()),
    /disabled/,
  )
  const r = await runReport(
    'site.access-logs',
    { file },
    { ...ctx(), allowFiles: true },
  )
  const google = r.data.crawlers.find((c) => c.family === 'Google')
  assert.equal(google.hits, 30)
  assert.equal(google.days, 3)
  assert.equal(
    r.data.crawlers.find((c) => c.family === 'OpenAI GPTBot').hits,
    1,
  )
  assert.ok(r.findings.some((f) => f.code === 'crawler-errors'))
  assert.equal(r.coverage.status, 'partial')
})

test('site.template-audit groups templates and flags near-duplicates and thin pages', async () => {
  const r = await runReport(
    'site.template-audit',
    { url: base, maxPages: 15 },
    ctx(),
  )
  const t = r.data.templates.find((x) => x.pattern === '/p/*')
  assert.equal(t.pages, 4)
  assert.ok(t.nearDuplicatePairs >= 1)
  assert.ok(r.findings.some((f) => f.code === 'near-duplicate'))
  assert.ok(r.findings.some((f) => f.code === 'thin-page'))
  assert.ok(!JSON.stringify(r).includes('"text"'))
})

test('performance reads PSI lab and field data through the provider client', async () => {
  const calls = []
  const fetch = async (url) => {
    calls.push(String(url))
    return new Response(
      JSON.stringify({
        lighthouseResult: {
          categories: { performance: { score: 0.61 } },
          audits: { 'largest-contentful-paint': { numericValue: 3900.4 } },
        },
        loadingExperience: {
          metrics: {
            LARGEST_CONTENTFUL_PAINT_MS: { percentile: 4200, category: 'SLOW' },
            CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5, category: 'FAST' },
          },
        },
      }),
    )
  }
  const r = await runReport(
    'site.pagespeed',
    { urls: ['https://example.com/'], strategies: ['mobile'] },
    { fetch, env: { PAGESPEED_API_KEY: 'k' } },
  )
  assert.match(calls[0], /strategy=mobile/)
  assert.match(calls[0], /key=k/)
  assert.equal(r.data.results[0].score, 61)
  assert.equal(r.data.results[0].field.cls.p75, 0.05)
  assert.ok(
    r.findings.some((f) => f.code === 'cwv-field' && f.severity === 'error'),
  )
  const failed = await runReport(
    'site.pagespeed',
    { urls: ['https://example.com/'], strategies: ['desktop'] },
    { fetch: async () => new Response('no', { status: 429 }), env: {} },
  )
  assert.equal(failed.coverage.status, 'unavailable')
})

const inspection = (verdict, coverageState, extra = {}) => ({
  inspectionResult: {
    indexStatusResult: {
      verdict,
      coverageState,
      robotsTxtState: 'ALLOWED',
      pageFetchState: 'SUCCESSFUL',
      ...extra,
    },
  },
})
function googleFake(state) {
  return async (url, init) => {
    const u = String(url)
    if (u.endsWith('/webmasters/v3/sites'))
      return new Response(
        JSON.stringify({
          siteEntry: [{ siteUrl: `${base}/`, permissionLevel: 'siteOwner' }],
        }),
      )
    if (u.includes('urlInspection')) {
      const target = JSON.parse(init.body).inspectionUrl
      const path = new URL(target).pathname
      return new Response(
        JSON.stringify(
          state[path] ?? inspection('PASS', 'Submitted and indexed'),
        ),
      )
    }
    return new Response('{}', { status: 404 })
  }
}

test('index inspect, coverage plan, and watch', async () => {
  const state = {
    '/a': inspection('NEUTRAL', 'Crawled - currently not indexed'),
    '/orphan': inspection(
      'NEUTRAL',
      'Duplicate, Google chose different canonical than user',
      {
        googleCanonical: `${base}/a`,
        userCanonical: `${base}/orphan`,
      },
    ),
  }
  const google = { accessToken: 't', fetch: googleFake(state) }
  const site = `${base}/`
  const inspected = await runReport(
    'index.inspect',
    { site, sitemap: `${base}/sitemap.xml`, maxUrls: 3 },
    { ...ctx(), google },
  )
  assert.equal(inspected.data.results.length, 3)
  assert.ok(
    inspected.coverage.reasons.some((r) => r.includes('Inspected 3 of 7')),
  )
  const plan = await runReport(
    'index.action-plan',
    { site, sitemap: `${base}/sitemap.xml` },
    { ...ctx(), google },
  )
  const buckets = Object.fromEntries(
    plan.data.plan.map((p) => [p.bucket, p.urls]),
  )
  assert.deepEqual(buckets['crawled-not-indexed'], [`${base}/a`])
  assert.deepEqual(buckets['canonical-mismatch'], [`${base}/orphan`])
  assert.ok(
    plan.findings.some(
      (f) => f.code === 'index-crawled-not-indexed' && f.severity === 'error',
    ),
  )
  const urls = [`${base}/`, `${base}/b`]
  const w1 = await runReport(
    'index.changes',
    { site, urls },
    { ...ctx(), google },
  )
  assert.equal(w1.data.previous, null)
  state['/b'] = inspection('NEUTRAL', 'Excluded by noindex tag')
  const w2 = await runReport(
    'index.changes',
    { site, urls },
    { ...ctx(), google },
  )
  assert.equal(w2.data.previous, w1.data.savedAs)
  assert.ok(
    w2.findings.some(
      (f) => f.code === 'index-dropped' && f.url === `${base}/b`,
    ),
  )
})

test('setup.status reports access and credential presence without values', async () => {
  const r = await runReport(
    'setup.status',
    { url: base, site: `${base}/` },
    {
      ...ctx(),
      google: { accessToken: 't', fetch: googleFake({}) },
      env: { PAGESPEED_API_KEY: 'secret-value' },
    },
  )
  const status = Object.fromEntries(
    r.data.checks.map((c) => [c.check, c.status]),
  )
  assert.equal(status['google-access'], 'ok')
  assert.equal(status['search-console-property'], 'ok')
  assert.equal(status.robots, 'ok')
  assert.equal(status.sitemap, 'ok')
  assert.equal(r.data.credentials.PAGESPEED_API_KEY, true)
  assert.equal(r.data.credentials.OPENAI_API_KEY, false)
  assert.ok(!JSON.stringify(r).includes('secret-value'))
  const bad = await runReport(
    'setup.status',
    { site: 'sc-domain:other.com' },
    { ...ctx(), google: { accessToken: 't', fetch: googleFake({}) }, env: {} },
  )
  assert.ok(
    bad.findings.some((f) => f.code === 'setup-search-console-property'),
  )
})
