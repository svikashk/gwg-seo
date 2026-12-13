import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { runReport, searchConsoleSitemaps } from '../dist/index.js'

const S = 'sc-domain:ex.com'
const NOW = new Date('2026-12-07T00:00:00Z')
let server, base
const hits = []

before(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    hits.push(path)
    const urls = (paths) =>
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((p) => `<url><loc>${base}${p}</loc></url>`).join('')}</urlset>`
    if (path === '/sitemap.xml') res.end(urls(['/', '/pricing', '/guide']))
    else if (path === '/new.xml') res.end(urls(['/launch']))
    else res.writeHead(404).end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => new Promise((resolve) => server.close(resolve)))

const listing = () => ({
  sitemap: [
    {
      path: `${base}/sitemap.xml`,
      lastSubmitted: '2026-11-01T10:00:00.000Z',
      isPending: false,
      isSitemapsIndex: false,
      type: 'sitemap',
      lastDownloaded: '2026-12-05T08:00:00.000Z',
      warnings: '0',
      errors: '0',
      contents: [{ type: 'web', submitted: '2', indexed: '0' }],
    },
    {
      path: `${base}/old.xml`,
      lastSubmitted: '2026-06-01T10:00:00.000Z',
      isPending: false,
      isSitemapsIndex: false,
      type: 'sitemap',
      lastDownloaded: '2026-09-01T00:00:00.000Z',
      warnings: '1',
      errors: '3',
      contents: [
        { type: 'web', submitted: '40' },
        { type: 'image', submitted: '5' },
      ],
    },
    {
      path: `${base}/new.xml`,
      lastSubmitted: '2026-12-06T09:00:00.000Z',
      isPending: true,
      isSitemapsIndex: false,
    },
  ],
})

function sitemapFetch(log, payload = listing) {
  return async (url, init) => {
    log.push({ url: String(url), method: init.method })
    return new Response(JSON.stringify(payload()), { status: 200 })
  }
}
const ctx = (fetch) => ({
  google: { accessToken: 't', fetch },
  now: NOW,
  network: { allowPrivate: true },
})

test('sitemaps lists submitted sitemaps with counts and flags errors, stale and pending ones', async () => {
  const log = []
  hits.length = 0
  const r = await runReport(
    'search.sitemaps',
    { site: S },
    ctx(sitemapFetch(log)),
  )
  assert.deepEqual(log, [
    {
      url: 'https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aex.com/sitemaps',
      method: 'GET',
    },
  ])
  assert.equal(hits.length, 0) // no live fetches by default
  const [main, old, fresh] = r.data.sitemaps
  assert.equal(main.submitted, 2)
  assert.equal(main.daysSinceDownload, 1)
  assert.equal(main.live, null)
  assert.deepEqual(main.contents, [{ type: 'web', submitted: 2 }])
  assert.equal(old.errors, 3)
  assert.equal(old.warnings, 1)
  assert.equal(old.submitted, 45)
  assert.equal(old.daysSinceDownload, 97)
  assert.equal(fresh.lastDownloaded, null)
  assert.deepEqual(r.data.totals, {
    sitemaps: 3,
    submittedUrls: 47,
    withErrors: 1,
    withWarnings: 1,
    pending: 1,
  })
  assert.deepEqual(
    r.findings.map((f) => [f.code, f.url.replace(base, ''), f.severity]),
    [
      ['sitemap-errors', '/old.xml', 'error'],
      ['sitemap-stale', '/old.xml', 'review'],
      ['sitemap-pending', '/new.xml', 'review'],
    ],
  )
  assert.ok(
    r.coverage.reasons.some((x) => /no longer returns indexed counts/.test(x)),
  )
})

test('fetchSitemaps counts live entries per sitemap and records fetch failures', async () => {
  hits.length = 0
  const r = await runReport(
    'search.sitemaps',
    { site: S, fetchSitemaps: true, maxSitemaps: 2 },
    ctx(sitemapFetch([])),
  )
  const [main, old, fresh] = r.data.sitemaps
  assert.deepEqual(main.live, {
    status: 'ok',
    type: 'urlset',
    entries: 3,
    difference: 1,
  })
  assert.equal(old.live.status, 'error')
  assert.match(old.live.message, /HTTP 404/)
  assert.equal(fresh.live, null)
  assert.deepEqual(hits.sort(), ['/old.xml', '/sitemap.xml'])
  assert.ok(r.coverage.reasons.some((x) => /first 2 of 3 sitemaps/.test(x)))
})

test('no submitted sitemaps is unavailable; malformed responses and input are rejected', async () => {
  const empty = await runReport(
    'search.sitemaps',
    { site: S },
    ctx(sitemapFetch([], () => ({}))),
  )
  assert.equal(empty.coverage.status, 'unavailable')
  assert.deepEqual(empty.data.sitemaps, [])
  await assert.rejects(
    searchConsoleSitemaps(S, {
      accessToken: 't',
      fetch: sitemapFetch([], () => ({ sitemap: 'nope' })),
    }),
    /not an array/,
  )
  await assert.rejects(
    searchConsoleSitemaps(S, {
      accessToken: 't',
      fetch: sitemapFetch([], () => ({ sitemap: [{ errors: '1' }] })),
    }),
    /malformed sitemap entry/,
  )
  await assert.rejects(
    runReport(
      'search.sitemaps',
      { site: S, maxSitemaps: 500 },
      ctx(sitemapFetch([])),
    ),
    /maxSitemaps/,
  )
})
