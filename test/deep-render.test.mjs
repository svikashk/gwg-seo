import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, test } from 'node:test'
import { setRenderer } from '../dist/browser.js'
import { listReports, runReport } from '../dist/index.js'
import { setDnsResolver } from '../dist/reports/deep-render-verify.js'

let server, base, dir
const words = (n) =>
  Array.from({ length: n }, (_, i) => `token${i} appears here`).join(' ')
const doc = (head, body) =>
  `<!doctype html><html lang="en"><head>${head}</head><body>${body}</body></html>`

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gwg-render-'))
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    if (path === '/robots.txt')
      return res.end(
        `User-agent: *\nDisallow: /hidden\n\nUser-agent: GPTBot\nDisallow: /b\n\nSitemap: ${base}/sitemap.xml`,
      )
    if (path === '/sitemap.xml') {
      res.setHeader('Content-Type', 'application/xml')
      return res.end(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['/', '/a', '/b', '/c'].map((p) => `<url><loc>${base}${p}</loc></url>`).join('')}</urlset>`,
      )
    }
    res.writeHead(path === '/hidden' ? 200 : 200, {
      'Content-Type': 'text/html',
    })
    if (path === '/')
      return res.end(
        doc(
          `<title>Shell</title><link rel="canonical" href="${base}/">`,
          '<h1>Loading</h1><div id="app"></div><a href="/a">A</a>',
        ),
      )
    return res.end(
      doc(
        `<title>Page ${path}</title><meta name="description" content="d">`,
        `<h1>Page</h1><p>${words(60)}.</p>`,
      ),
    )
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(async () => {
  server.close()
  await rm(dir, { recursive: true, force: true })
})
afterEach(() => {
  setRenderer(undefined)
  setDnsResolver(undefined)
})

const net = { network: { allowPrivate: true } }

function fakeRenderer(log = []) {
  setRenderer(async () => ({
    async render(url, options) {
      log.push({ url, options })
      const path = new URL(url).pathname
      const links = Array.from(
        { length: 8 },
        (_, i) => `<a href="/js-${i}">J${i}</a>`,
      ).join('')
      const html =
        path === '/'
          ? doc(
              `<title>Real title</title><link rel="canonical" href="${base}/home"><script type="application/ld+json">{"@type":"Organization","name":"X"}</script>`,
              `<h1>Welcome</h1><p>${words(120)}.</p>${links}<a href="/a">A</a>`,
            )
          : doc(
              `<title>Page ${path}</title><meta name="description" content="d">`,
              `<h1>Page</h1><p>${words(60)}.</p>`,
            )
      return {
        url,
        finalUrl: url,
        status: 200,
        html,
        blockedRequests: 0,
        requests: 4,
        timeMs: 12,
      }
    },
    async close() {},
  }))
}

test('catalog lists the deep-render reports', () => {
  const ids = listReports().map((r) => r.id)
  for (const id of ['site.render-compare', 'site.ai-bot-coverage'])
    assert.ok(ids.includes(id), id)
})

test('render-compare flags JS-only content, links, canonical and schema', async () => {
  const calls = []
  fakeRenderer(calls)
  const r = await runReport(
    'site.render-compare',
    { url: `${base}/`, maxPages: 2 },
    net,
  )
  assert.equal(r.data.pages.length, 2)
  const home = r.data.pages.find((p) => p.url === `${base}/`)
  assert.ok(home.rawWordShare < 0.2)
  assert.ok(home.linksOnlyRendered.count >= 8)
  assert.deepEqual(home.structuredDataOnlyRendered, ['Organization'])
  assert.ok(home.changedFields.includes('canonical'))
  assert.ok(home.textOnlyRendered.length > 0)
  const codes = r.findings.map((f) => f.code)
  for (const code of [
    'js-dependent-content',
    'js-only-links',
    'js-canonical-change',
    'js-only-structured-data',
    'js-metadata-change',
  ])
    assert.ok(codes.includes(code), code)
  assert.equal(
    r.findings.find((f) => f.code === 'js-dependent-content').severity,
    'error',
  )
  // The second page renders identically, so it produces no findings.
  assert.ok(!r.findings.some((f) => f.url === `${base}/a`))
  assert.equal(calls[0].options.allowPrivate, true)
  assert.match(calls[0].options.userAgent, /GWG-SEO/)
})

test('render-compare respects robots and records failures', async () => {
  fakeRenderer()
  const r = await runReport(
    'site.render-compare',
    { url: `${base}/`, urls: [`${base}/hidden`, `${base}/a`] },
    net,
  )
  assert.equal(r.data.pages.length, 1)
  assert.equal(r.data.failures[0].code, 'ROBOTS_DISALLOWED')
  assert.equal(r.coverage.status, 'partial')
})

test('render-compare reports RENDERER_MISSING when Playwright is absent', async () => {
  await assert.rejects(
    runReport('site.render-compare', { url: `${base}/a` }, net),
    (error) =>
      error.code === 'RENDERER_MISSING' && /playwright/i.test(error.message),
  )
})

const RANGES = {
  'https://developers.google.com/static/crawling/ipranges/common-crawlers.json':
    {
      prefixes: [
        { ipv4Prefix: '66.249.64.0/19' },
        { ipv6Prefix: '2001:4860:4801::/48' },
      ],
    },
  'https://developers.google.com/static/crawling/ipranges/special-crawlers.json':
    { prefixes: [] },
  'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers.json':
    { prefixes: [] },
  'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers-google.json':
    { prefixes: [] },
  'https://openai.com/gptbot.json': {
    prefixes: [{ ipv4Prefix: '20.15.240.64/28' }],
  },
}
function fakeFetch(seen = []) {
  return async (url) => {
    seen.push(String(url))
    const body = RANGES[String(url)]
    if (!body) return new Response('missing', { status: 404 })
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }
}
function fakeDns() {
  setDnsResolver({
    async reverse(ip) {
      if (ip === '157.55.39.1') return ['msnbot-157-55-39-1.search.msn.com.']
      if (ip === '40.77.0.9') return ['evil.example.com']
      const e = new Error('nx')
      e.code = 'ENOTFOUND'
      throw e
    },
    async lookup(host) {
      if (host === 'msnbot-157-55-39-1.search.msn.com') return ['157.55.39.1']
      return []
    },
  })
}
const line = (ip, path, status, agent, day = '01') =>
  `${ip} - - [${day}/Dec/2026:10:00:00 +0000] "GET ${path} HTTP/1.1" ${status} 100 "-" "${agent}"`

async function writeLog() {
  const file = join(dir, `access-${Math.random()}.log`)
  const lines = [
    line('66.249.66.1', '/a', 200, 'Mozilla/5.0 (compatible; Googlebot/2.1)'),
    line('2001:4860:4801:10::1', '/', 200, 'Googlebot/2.1'),
    line('1.2.3.4', '/a', 200, 'Googlebot/2.1'),
    line('20.15.240.70', '/a', 200, 'GPTBot/1.1', '02'),
    line('20.15.240.70', '/b', 200, 'GPTBot/1.1', '03'),
    line('5.6.7.8', '/c', 200, 'GPTBot/1.1'),
    line('9.9.9.9', '/a', 200, 'ClaudeBot/1.0'),
    line('157.55.39.1', '/', 200, 'bingbot/2.0'),
    line('40.77.0.9', '/', 200, 'bingbot/2.0'),
    'not a log line',
  ]
  for (let i = 0; i < 6; i++)
    lines.push(line('3.3.3.3', '/c', 403, 'PerplexityBot/1.0'))
  await writeFile(file, lines.join('\n'))
  return file
}

test('server-logs verify separates verified, spoofed and unverifiable crawlers', async () => {
  const file = await writeLog()
  const seen = []
  fakeDns()
  const r = await runReport(
    'site.server-logs',
    { file, verify: true },
    { allowFiles: true, fetch: fakeFetch(seen) },
  )
  const by = Object.fromEntries(r.data.crawlers.map((c) => [c.family, c]))
  assert.deepEqual(by.Google.verification.hits, {
    verified: 2,
    spoofed: 1,
    unverifiable: 0,
  })
  assert.equal(by.Google.verification.spoofedIps[0].ip, '1.2.3.4')
  assert.deepEqual(by['OpenAI GPTBot'].verification.hits, {
    verified: 2,
    spoofed: 1,
    unverifiable: 0,
  })
  assert.equal(by.Anthropic.verification.method, 'none')
  assert.equal(by.Anthropic.verification.hits.unverifiable, 1)
  // bingbot.json is unavailable here: reverse DNS verifies one IP; the
  // other has a non-Microsoft PTR but the range list could not be checked.
  assert.equal(by.Bing.verification.hits.verified, 1)
  assert.equal(by.Bing.verification.hits.unverifiable, 1)
  // Perplexity range files are missing, so its IP stays unverifiable.
  assert.equal(by.Perplexity.verification.hits.unverifiable, 6)
  assert.ok(r.findings.some((f) => f.code === 'spoofed-crawler'))
  assert.ok(r.coverage.reasons.some((x) => /bingbot\.json/.test(x)))
  assert.ok(seen.every((u) => u.startsWith('https://')))
  assert.equal(r.data.verified, true)
})

test('server-logs without verify keeps the unverified behaviour', async () => {
  const file = await writeLog()
  const r = await runReport('site.server-logs', { file }, { allowFiles: true })
  assert.equal(r.data.verified, false)
  assert.ok(!('verification' in r.data.crawlers[0]))
  await assert.rejects(runReport('site.server-logs', { file }, {}), /disabled/)
})

test('ai-bot-coverage maps AI crawler fetches to sitemap pages', async () => {
  const file = await writeLog()
  fakeDns()
  const ctx = { ...net, allowFiles: true, fetch: fakeFetch() }
  const r = await runReport('site.ai-bot-coverage', { file, url: base }, ctx)
  const fam = Object.fromEntries(r.data.families.map((f) => [f.family, f]))
  assert.equal(r.data.sitemap.pages, 4)
  assert.equal(fam['OpenAI GPTBot'].sitemapPagesFetched, 3)
  assert.equal(fam['OpenAI GPTBot'].robotsForStart.GPTBot, 'allowed')
  assert.equal(fam.Anthropic.sitemapPagesFetched, 1)
  assert.equal(fam.Perplexity.requests, 6)
  const codes = r.findings.map((f) => f.code)
  assert.ok(codes.includes('ai-bot-errors'))
  assert.ok(codes.includes('ai-bot-ignores-robots'))
  assert.ok(codes.includes('ai-bot-never-fetched'))
  assert.deepEqual(r.data.neverFetched.sample, [`${base}/`])

  const v = await runReport(
    'site.ai-bot-coverage',
    { file, url: base, verify: true },
    ctx,
  )
  const vf = Object.fromEntries(v.data.families.map((f) => [f.family, f]))
  assert.equal(vf['OpenAI GPTBot'].sitemapPagesFetched, 2)
  assert.equal(vf.Anthropic.requests, 0)
  assert.equal(vf['OpenAI GPTBot'].lastDay, '2026-12-03')
  assert.ok(v.data.neverFetched.sample.includes(`${base}/c`))
  assert.ok(v.coverage.reasons.some((x) => /excluded/.test(x)))
})

test('ai-bot-coverage needs file permission', async () => {
  await assert.rejects(
    runReport('site.ai-bot-coverage', { file: '/tmp/x.log', url: base }, net),
    (e) => e.code === 'FILES_NOT_ALLOWED',
  )
})
