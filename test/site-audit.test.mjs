import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { listReports, runReport, scoreSeoAudit } from '../dist/index.js'

let server, base
const words = (n) => Array.from({ length: n }, (_, i) => `term${i}`).join(' ')
const page = (title, body, head = '') =>
  `<!doctype html><html lang="en"><head><title>${title}</title><meta name="description" content="A plain description of ${title} that runs long enough to be a useful search snippet for readers.">${head}</head><body><h1>${title}</h1><p>${words(200)}</p>${body}</body></html>`

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    const html = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'text/html' })
      res.end(body)
    }
    if (path === '/robots.txt')
      return res.end(
        `User-agent: *\nAllow: /\n\nUser-agent: Googlebot\nDisallow: /pricing\n\nUser-agent: OAI-SearchBot\nDisallow: /\n\nSitemap: ${base}/sitemap.xml`,
      )
    if (path === '/sitemap.xml') {
      res.setHeader('Content-Type', 'application/xml')
      return res.end(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['/', '/pricing', '/guide'].map((p) => `<url><loc>${base}${p}</loc></url>`).join('')}</urlset>`,
      )
    }
    if (path === '/')
      return html(
        200,
        page(
          'Northwind Analytics: pipeline reporting for RevOps',
          '<a href="/pricing">Pricing</a><a href="/guide">Guide</a><a href="/gone">Old</a><img src="/a.png">',
          `<link rel="canonical" href="${base}/"><script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Northwind"}</script>`,
        ),
      )
    if (path === '/pricing')
      return html(
        200,
        page('Pricing', '', `<link rel="canonical" href="${base}/pricing">`),
      )
    if (path === '/guide')
      return html(
        200,
        page(
          'Northwind Analytics: pipeline reporting for RevOps',
          '',
          '<script type="application/ld+json">{bad json</script>',
        ),
      )
    html(404, '<html><body>Not found</body></html>')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => server.close())

const ctx = () => ({ network: { allowPrivate: true } })

test('site.seo-audit is listed and needs only the web', () => {
  const r = listReports().find((x) => x.id === 'site.seo-audit')
  assert.ok(r)
  assert.deepEqual(r.requires, ['web'])
})

test('scores a small fixture site and names the failing checks', async () => {
  const r = await runReport(
    'site.seo-audit',
    { url: `${base}/`, maxPages: 10 },
    ctx(),
  )
  const by = Object.fromEntries(r.data.checks.map((c) => [c.id, c]))
  assert.equal(r.data.pages.length, 4)
  assert.equal(by.sitemap.status, 'pass')
  assert.match(by.sitemap.evidence, /3 entries/)
  assert.equal(by['unique-titles'].status, 'fail') // home and guide share a title: 2 of 3
  assert.equal(by.titles.status, 'warn') // "Pricing" is under 15 characters: 1 of 3
  assert.equal(by['schema-valid'].status, 'fail')
  assert.equal(by['schema-home'].status, 'pass')
  assert.equal(by.status.status, 'fail') // 1 of 4 crawled pages is a 404
  assert.equal(by.https.status, 'fail') // fixture server is plain http
  assert.equal(by['search-crawlers'].status, 'pass')
  assert.equal(by['answer-crawlers'].status, 'warn')
  assert.match(by['answer-crawlers'].evidence, /OAI-SearchBot/)
  assert.equal(by['image-alt'].status, 'fail')
  assert.ok(r.data.score > 0 && r.data.score < 100)
  const max = r.data.checks
    .filter((c) => c.status !== 'skip')
    .reduce((n, c) => n + c.max, 0)
  const got = r.data.checks.reduce((n, c) => n + c.points, 0)
  assert.equal(r.data.score, Math.round((got / max) * 100))
  assert.equal(r.data.topFixes.length, 3)
  assert.ok(r.findings.every((f) => f.code.startsWith('audit-')))
  assert.ok(r.findings.every((f) => f.verify.length > 20))
  assert.ok(r.coverage.reasons.some((x) => /sample of up to 10/.test(x)))
})

test('an error document is not evidence of a homepage indexing directive or missing identity markup', () => {
  const start = 'https://acme.example/'
  const a = scoreSeoAudit({
    start,
    pages: [
      {
        url: start,
        status: 503,
        redirects: [],
        robots: ['noindex'],
        structuredData: { blocks: 0, types: [] },
      },
    ],
    robotsFound: false,
    sitemap: { url: null, urls: 0 },
    crawlers: [],
    robotsChecked: false,
  })
  assert.equal(a.score, null)
  assert.ok(a.findings.some((f) => f.code === 'audit-start-reachable'))
  assert.ok(
    !a.checks.some((c) => ['start-indexable', 'schema-home'].includes(c.id)),
  )
})

test('scoreSeoAudit gives 100 to a clean sample and skips what it cannot judge', () => {
  const p = (url) => ({
    url,
    status: 200,
    title: `A clear page title for ${url.slice(-6)}`,
    description: 'x'.repeat(130),
    language: 'en',
    headings: ['One'],
    canonicals: [url],
    robots: [],
    links: [],
    hreflang: [],
    images: { total: 0, missingAlt: 0 },
    imageSources: [],
    structuredData: { types: ['Organization'], invalidBlocks: 0, blocks: 1 },
    wordCount: 600,
    bytes: 40000,
    redirects: [],
    truncated: [],
    findings: [],
  })
  const a = scoreSeoAudit({
    start: 'https://acme.example/',
    pages: [p('https://acme.example/'), p('https://acme.example/pricing')],
    robotsFound: true,
    sitemap: { url: 'https://acme.example/sitemap.xml', urls: 40 },
    crawlers: [
      { agent: 'Googlebot', purpose: 'search', allowed: true },
      { agent: 'GPTBot', purpose: 'ai-training', allowed: false },
    ],
  })
  assert.equal(a.score, 100)
  assert.equal(a.findings.length, 0)
  assert.equal(a.checks.find((c) => c.id === 'image-alt').status, 'skip')
})

test('an unreachable start page scores zero on indexing and reports unavailable', () => {
  const a = scoreSeoAudit({
    start: 'https://acme.example/',
    pages: [],
    robotsFound: false,
    sitemap: { url: null, urls: 0 },
    crawlers: [],
  })
  assert.equal(a.areas.find((x) => x.id === 'indexing').score, 0)
  assert.ok(a.findings.some((f) => f.code === 'audit-start-reachable'))
})

test('rejects bad input', async () => {
  await assert.rejects(
    runReport('site.seo-audit', { url: `${base}/`, maxPages: 500 }, ctx()),
  )
})

test('unreadable robots.txt skips the access checks and leaves them out of the score', () => {
  const base = {
    start: 'https://acme.example/',
    pages: [],
    robotsFound: false,
    sitemap: { url: null, urls: 0 },
    crawlers: [],
  }
  const a = scoreSeoAudit({ ...base, robotsChecked: false })
  const access = a.checks.filter((c) => c.area === 'ai-access')
  assert.ok(access.every((c) => c.status === 'skip' && c.points === 0))
  assert.equal(a.areas.find((x) => x.id === 'ai-access').score, null)
})

test('evaluates crawler rules for the requested path even when the root allows search', async () => {
  const report = await runReport(
    'site.seo-audit',
    { url: `${base}/pricing`, maxPages: 1 },
    ctx(),
  )
  const search = report.data.checks.find((c) => c.id === 'search-crawlers')
  assert.equal(search.status, 'fail')
  assert.match(search.evidence, /Googlebot/)
  assert.doesNotMatch(search.evidence, /Bingbot/)
  assert.ok(report.coverage.reasons.some((r) => r.includes('advisory')))
})
