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
  assert.ok(r.coverage.notes.some((x) => /fixed weight/.test(x)))
  assert.ok(r.coverage.notes.some((x) => /JavaScript/.test(x)))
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

test('unseen checks never earn credit and a missing page cannot establish HTTPS', () => {
  const empty = scoreSeoAudit({
    start: 'https://example.test/',
    pages: [],
    robotsFound: false,
    sitemap: { url: null, urls: 0 },
    crawlers: [],
  })
  assert.equal(empty.score, null)
  assert.deepEqual(
    empty.checks.filter((c) => c.status === 'pass'),
    [],
  )
  for (const area of empty.areas.filter((a) => a.id !== 'indexing'))
    assert.equal(area.score, null, area.id)
  assert.equal(empty.points.earned, 0)
  assert.equal(empty.points.possible, 16)
})

test('the audit reports sample counts, exact exceptions and the score denominator', async () => {
  const { data } = await runReport(
    'site.seo-audit',
    { url: `${base}/`, maxPages: 10 },
    ctx(),
  )
  assert.deepEqual(data.sample, {
    attempted: 4,
    returned: 4,
    usable: 3,
    failures: 0,
    truncated: 0,
    limit: 10,
  })
  assert.deepEqual(data.failures, [])
  const map = Object.fromEntries(data.checks.map((c) => [c.id, c.affectedUrls]))
  assert.deepEqual(map.titles, [`${base}/pricing`])
  assert.deepEqual(map.status, [`${base}/gone`])
  assert.deepEqual(map['image-alt'], [`${base}/`])
  assert.deepEqual(map['schema-valid'], [`${base}/guide`])
  assert.deepEqual(map['unique-titles'], [`${base}/`, `${base}/guide`])
  assert.equal(data.pages[0].images, 1)
  assert.equal(data.pages[0].schemaBlocks, 1)
  assert.equal(
    data.points.possible,
    data.checks
      .filter((c) => c.status !== 'skip')
      .reduce((n, c) => n + c.max, 0),
  )
  assert.equal(
    data.score,
    Math.round((100 * data.points.earned) / data.points.possible),
  )
})

test('a passing grade retains the exceptional page and truncated JSON-LD cannot prove absence', async () => {
  const { inspectHtml } = await import('../dist/html.js')
  const start = `${base}/batch-0`
  const sample = Array.from({ length: 10 }, (_, i) => {
    const body = page(
      i === 7 ? 'Short' : `A detailed page title number ${i}`,
      '',
    )
    return inspectHtml({
      url: `${base}/batch-${i}`,
      status: 200,
      headers: {},
      redirects: [],
      body,
      bytes: body.length,
    })
  })
  const input = {
    start,
    pages: sample,
    robotsFound: true,
    sitemap: { url: `${base}/map`, urls: 10 },
    crawlers: [{ agent: 'Googlebot', purpose: 'search', allowed: true }],
  }
  const check = (id) => scoreSeoAudit(input).checks.find((row) => row.id === id)
  assert.equal(check('titles').status, 'pass')
  assert.deepEqual(check('titles').affectedUrls, [`${base}/batch-7`])
  assert.equal(check('answer-crawlers').status, 'skip')
  assert.equal(check('search-crawlers').status, 'pass')
  assert.doesNotMatch(check('search-crawlers').evidence, /Bingbot/)
  assert.equal(check('schema-valid').status, 'skip')
  assert.equal(check('schema-coverage').status, 'fail')
  const graph = Array.from({ length: 51 }, (_, i) => ({
    '@type': i === 50 ? 'Organization' : 'Article',
  }))
  const body = page(
    'One long graph example',
    '',
    `<script type="application/ld+json">${JSON.stringify({ '@graph': graph })}</script>`,
  )
  sample[0] = inspectHtml({
    url: start,
    status: 200,
    headers: {},
    redirects: [],
    body,
    bytes: body.length,
  })
  assert.equal(check('schema-home').status, 'skip')
  assert.equal(check('schema-valid').status, 'pass')
})

test('audit keeps HTTP refusals, malformed locations, capped evidence and a missing file separate', async (t) => {
  let robots = 403,
    sitemap = 503
  const local = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(robots)
      return res.end('')
    }
    if (req.url === '/sitemap.xml') {
      res.writeHead(sitemap, { 'Content-Type': 'application/xml' })
      return res.end('<urlset><url><loc>/invalid</loc></url></urlset>')
    }
    if (req.url === '/file.pdf') {
      res.writeHead(200, { 'Content-Type': 'application/pdf' })
      return res.end('fixture')
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(
      page(
        'Audited store catalog example',
        '<a href="/file.pdf">Catalog download</a>',
        `${'<meta name="robots" content="index">'.repeat(20)}<meta name="robots" content="noindex">${'<script type="application/ld+json">{}</script>'.repeat(31)}`,
      ),
    )
  })
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve))
  t.after(() => local.close())
  const url = `http://127.0.0.1:${local.address().port}/`
  const run = async () => {
    const r = await runReport('site.seo-audit', { url, maxPages: 2 }, ctx())
    const checks = Object.fromEntries(
      r.data.checks.map((c) => [c.id, c.status]),
    )
    return { r, checks }
  }
  const { r, checks } = await run()
  assert.deepEqual(r.data.sample, {
    attempted: 2,
    returned: 1,
    usable: 1,
    failures: 1,
    truncated: 1,
    limit: 2,
  })
  assert.equal(r.data.pages[0].indexable, null)
  assert.deepEqual(r.data.failures, [
    { url: `${url}file.pdf`, code: 'NOT_HTML' },
  ])
  for (const id of [
    'search-crawlers',
    'answer-crawlers',
    'sitemap',
    'start-indexable',
    'schema-home',
    'schema-valid',
  ])
    assert.equal(checks[id], 'skip', id)
  assert.ok(!r.findings.some((f) => f.code === 'audit-sitemap'))
  assert.equal(r.coverage.status, 'partial')
  robots = 404
  sitemap = 404
  const missing = await run()
  assert.equal(missing.checks['search-crawlers'], 'pass')
  assert.equal(missing.checks.sitemap, 'fail')
  sitemap = 200
  const malformed = await run()
  assert.equal(malformed.checks.sitemap, 'warn')
  assert.equal(malformed.r.data.sitemap.retained, 0)
  assert.equal(malformed.r.data.sitemap.invalid, true)
  const inspect = await runReport(
    'site.sitemap',
    { url: `${url}sitemap.xml` },
    ctx(),
  )
  assert.equal(inspect.data.invalidLocations, 1)
  assert.equal(inspect.data.entries.length, 0)
  const policy = await runReport('site.robots', { url }, ctx())
  assert.equal(policy.data.allowed, true)
  assert.match(policy.coverage.reasons.join(' '), /404/)
})

test('the ten-page audit lesson reproduces raw deductions, areas and the skipped-image denominator', async () => {
  const { inspectHtml } = await import('../dist/html.js')
  const start = 'https://example.test/0'
  const pages = Array.from({ length: 10 }, (_, i) => {
    const url = `https://example.test/${i}`
    const title =
      i < 2 ? `Tiny ${i}` : `Long product page title number ${i === 3 ? 2 : i}`
    const schema = i === 4 ? '{' : '{"@type":"Organization"}'
    const body = page(
      title,
      i === 6 ? '<img src="/product.png">' : '<img src="/logo.png" alt="">',
      `<link rel="canonical" href="${url}"><script type="application/ld+json">${schema}</script>`,
    )
    return inspectHtml({
      url,
      status: 200,
      headers: {},
      redirects: [],
      body,
      bytes: body.length,
    })
  })
  const run = () =>
    scoreSeoAudit({
      start,
      pages,
      robotsFound: true,
      sitemap: { url: 'https://example.test/sitemap.xml', urls: 10 },
      crawlers: [
        { agent: 'Googlebot', purpose: 'search', allowed: true },
        { agent: 'OAI-SearchBot', purpose: 'ai-search', allowed: true },
      ],
    })
  const scored = run()
  assert.equal(scored.score, 90)
  assert.deepEqual(scored.points, { earned: 99, possible: 110, skipped: 0 })
  assert.equal(scored.areas.find((a) => a.id === 'on-page').score, 79)
  assert.equal(scored.areas.find((a) => a.id === 'structured-data').score, 67)
  assert.deepEqual(
    scored.checks.find((c) => c.id === 'image-alt').affectedUrls,
    [pages[6].url],
  )
  pages[0].title = 'A complete title for the first product'
  assert.equal(run().score, 94)
  for (const p of pages) p.images = { total: 0, missingAlt: 0 }
  assert.deepEqual(run().points, { earned: 100, possible: 107, skipped: 1 })
  assert.equal(run().score, 93)
})
