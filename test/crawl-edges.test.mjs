import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CrawlSession } from '../dist/crawl.js'
import { coverageGaps, LocalStore, runReport } from '../dist/index.js'
import { GwgError } from '../dist/model.js'
import { Network } from '../dist/network.js'
import { scopeKey } from '../dist/reports/technical-crawl.js'

const origin = 'https://kiln.example'
const start = `${origin}/`
const allow = 'User-agent: *\nAllow: /'
const env = { GOOGLE_API_KEY: 'fixture' }
const run = (id, params, ctx = {}) =>
  runReport(id, params, {
    env,
    fetch: async () => {
      throw new Error('Unexpected external provider request')
    },
    ...ctx,
  })
async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-crawl-edges-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return new LocalStore(root)
}
function web(t, routes = {}) {
  const calls = []
  t.mock.method(
    Network.prototype,
    'once',
    async (url, _maxBody, method = 'GET') => {
      calls.push([url, method])
      const { pathname } = new URL(url)
      const item =
        routes[url] ??
        routes[pathname] ??
        (pathname === '/robots.txt' ? allow : 404)
      if (item instanceof Error) throw item
      const type = pathname.endsWith('.xml')
        ? 'application/xml'
        : pathname.endsWith('.txt')
          ? 'text/plain'
          : 'text/html'
      const {
        status = 200,
        body = '',
        headers = {},
      } = typeof item === 'number'
        ? { status: item }
        : typeof item === 'string'
          ? { body: item }
          : item
      return {
        url,
        status,
        body,
        bytes: Buffer.byteLength(body),
        headers: { 'content-type': type, ...headers },
      }
    },
  )
  return calls
}
test('site.crawl-list preserves readable history when older local records are damaged and separates the preview limit', async (t) => {
  const store = await temp(t)
  web(t, { '/': '<title>Home</title>' })
  const id = (await run('site.crawl-save', { url: start }, { store })).data
    .savedAs
  const broken = `crawl-${scopeKey(start)}-1-a`
  await writeFile(
    join(store.root, `${broken}.json`),
    '{"private":"do-not-print"',
  )
  await store.write(`crawl-${scopeKey(start)}-2-a`, {
    kind: 'gwg-crawl',
    pages: [],
  })
  const list = (limit) =>
    run('site.crawl-list', { url: start, limit }, { store })
  const r = await list(3)
  assert.equal(r.coverage.status, 'partial')
  assert.equal(r.data.total, 3)
  assert.equal(r.data.skippedCount, 2)
  assert.deepEqual(
    r.data.crawls.map((c) => c.id),
    [id],
  )
  assert.deepEqual(
    r.data.skipped.map((s) => s.code),
    ['STORE_FORMAT', 'STORE_FORMAT'],
  )
  assert.ok(!JSON.stringify(r).includes('do-not-print'))
  const preview = await list(1)
  assert.deepEqual(
    [preview.data.total, preview.data.inspected, preview.data.skippedCount],
    [3, 1, 0],
  )
  assert.deepEqual(coverageGaps(preview.coverage), [])
  await store.remove(id)
  assert.equal((await list(3)).coverage.status, 'unavailable')
})
test('site.crawl-list isolates damaged disk-backed metadata and keeps a valid paused frontier', async (t) => {
  const store = await temp(t)
  const ids = [1, 2].map((i) => `large-${scopeKey(start)}-${i}-b`)
  for (const id of ids) {
    const dir = await store.crawlDir(id)
    await writeFile(
      join(dir, 'meta.json'),
      JSON.stringify({ id, kind: 'gwg-large-crawl', version: 1, start }),
    )
    await writeFile(
      join(dir, 'state.json'),
      id === ids[0]
        ? 'damaged'
        : JSON.stringify({
            status: 'paused',
            records: 400,
            frontierRemaining: true,
            updatedAt: '2026-12-01T00:00:00Z',
          }),
    )
  }
  const r = await run('site.crawl-list', { url: start, large: true }, { store })
  assert.equal(r.data.skippedCount, 1)
  assert.equal(r.data.crawls[0].frontierRemaining, true)
  assert.equal(r.data.crawls[0].id, ids[1])
})
test('site.crawl-save can recover from an oversized compact record without leaving a partial write', async (t) => {
  const store = await temp(t)
  const targets = Array.from(
    { length: 390 },
    (_, i) => `${start}${i}?ref=${'%C3%A9'.repeat(356)}`,
  )
  let verbose = false
  t.mock.method(CrawlSession.prototype, 'page', async (url) => ({
    url,
    status: 200,
    canonicals: [url],
    headings: ['Title'],
    title: url.slice(0, 300),
    description: '"'.repeat(300),
    wordCount: 300,
    robots: [],
    truncated: [],
    redirects: [],
    links: url === start ? targets.map((url) => ({ url })) : [],
    findings: Array.from({ length: verbose ? 30 : 2 }, () => ({
      url,
      code: 'title-missing',
      observation: '"'.repeat(300),
      severity: 'error',
      verify: 'é'.repeat(verbose ? 4000 : 100),
    })),
  }))
  const save = (maxPages) =>
    run('site.crawl-save', { url: start, maxPages }, { store })
  await assert.rejects(
    save(391),
    (error) =>
      error.code === 'OUTPUT_LIMIT' &&
      /maxPages.*site.crawl-large/.test(error.message),
  )
  assert.deepEqual(await readdir(store.root), [])
  const small = await save(2)
  assert.ok((await store.read(small.data.savedAs)).pages.length === 2)
  verbose = true
  const kept = await save(10)
  assert.ok(kept.data.savedAs)
  assert.equal(kept.coverage.status, 'partial')
  assert.match(kept.coverage.reasons.join(' '), /site.finding-urls/)
  const issues = await run(
    'site.finding-urls',
    { snapshot: kept.data.savedAs, code: 'title-missing' },
    { store },
  )
  assert.equal(issues.data.total, 300)
})
test('site.finding-urls carries page-limit evidence through a zero-match filter and preserves method notes', async (t) => {
  const store = await temp(t)
  web(t, { '/': '<a href="/next">Next</a>', '/next': '<title>Course</title>' })
  for (const maxPages of [1, 2]) {
    const snapshot = (
      await run('site.crawl-save', { url: start, maxPages }, { store })
    ).data.savedAs
    const r = await run(
      'site.finding-urls',
      { snapshot, code: 'not-observed' },
      { store },
    )
    assert.equal(r.data.total, 0)
    assert.equal(r.coverage.status, maxPages === 1 ? 'partial' : 'complete')
    assert.ok(r.coverage.notes.some((n) => n.includes('JavaScript')))
    if (maxPages === 1)
      assert.match(coverageGaps(r.coverage).join(' '), /unvisited/)
    else assert.deepEqual(coverageGaps(r.coverage), [])
  }
})
test('site.robots combines repeated matching groups and identifies a missing policy as an evidence gap', async (t) => {
  const routes = {
    '/robots.txt':
      'User-agent: GWG-SEO\nDisallow: /one\nUser-agent: *\nDisallow: /\nUser-agent: gwg-seo\nDisallow: /two',
  }
  const calls = web(t, routes)
  const check = (path) => run('site.robots', { url: start + path })
  for (const path of ['one', 'two'])
    assert.equal((await check(path)).data.allowed, false)
  assert.equal((await check('public')).data.allowed, true)
  routes['/robots.txt'] = 404
  const missing = await check('two')
  assert.equal(missing.coverage.status, 'partial')
  assert.match(coverageGaps(missing.coverage).join(' '), /404/)
  assert.ok(calls.every(([u]) => u === `${start}robots.txt`))
})
const xml = (kind, ...paths) => {
  const tag = kind === 'sitemapindex' ? 'sitemap' : 'url'
  return `<${kind}>${paths.map((p) => `<${tag}><loc>${p.startsWith('/') ? origin + p : p}</loc></${tag}>`).join('')}</${kind}>`
}
test('site.sitemap counts bad locations even beyond the display cap and never requests the listed pages', async (t) => {
  const calls = web(t, {
    '/map.xml': xml(
      'urlset',
      '/first',
      '/second',
      'relative',
      'ftp://wrong.example/',
      '/last',
    ),
  })
  const r = await run('site.sitemap', { url: `${start}map.xml`, maxUrls: 1 })
  assert.deepEqual(
    [r.data.total, r.data.entries.length, r.data.invalidLocations],
    [5, 1, 2],
  )
  assert.equal(calls.length, 1)
  assert.match(coverageGaps(r.coverage).join(' '), /Invalid URL/)
})
test('declared sitemap children and redirects respect robots, nested indexes are disclosed and valid siblings seed the crawl', async (t) => {
  const calls = web(t, {
    '/robots.txt': `User-agent: *\nDisallow: /private/\nSitemap: ${start}map.xml`,
    '/map.xml': xml(
      'sitemapindex',
      '/child.xml',
      '/private/no.xml',
      '/move.xml',
      '/good.xml',
    ),
    '/child.xml': xml('sitemapindex', '/deep.xml'),
    '/move.xml': {
      status: 301,
      headers: { location: '/private/redirected.xml' },
    },
    '/good.xml': xml('urlset', '/lesson'),
    '/': '<title>Catalog</title>',
    '/lesson': '<title>Lesson</title>',
  })
  const inspected = await run('site.sitemap', { url: `${start}map.xml` })
  assert.equal(calls.length, 1)
  assert.equal(inspected.data.entries.length, 4)
  const r = await run('site.crawl', { url: start, seedSitemaps: true })
  assert.equal(r.data.sitemapSeeds.urls, 1)
  assert.ok(r.data.pages.some((p) => p.url === `${start}lesson`))
  for (const report of [
    r,
    await run('site.hreflang', { urls: [start], sitemap: `${start}map.xml` }),
  ]) {
    const reasons = coverageGaps(report.coverage).join(' ')
    assert.match(reasons, /Nested sitemap/)
    assert.match(reasons, /ROBOTS_DISALLOWED/)
  }
  assert.ok(
    !calls.some(([u]) => u.includes('/private/') || u.endsWith('/deep.xml')),
  )
})
test('site.url-batch keeps unrelated responses when a host is blocked and a redirect chain exceeds the budget', async (t) => {
  const routes = {
    'https://blocked.example/robots.txt': 'User-agent: *\nDisallow: /',
    '/': '<title>Home</title>',
    '/other': '<title>Other</title>',
  }
  for (let i = 0; i < 6; i++)
    routes[`/${i}`] = { status: 301, headers: { location: `/${i + 1}` } }
  const calls = web(t, routes)
  const r = await run('site.url-batch', {
    urls: [
      start,
      'https://blocked.example/secret',
      `${start}0`,
      'https://courses.example/other',
    ],
  })
  assert.deepEqual(
    r.data.failures.map((f) => f.code),
    ['ROBOTS_DISALLOWED', 'REDIRECT_LIMIT'],
  )
  assert.deepEqual(
    r.data.pages.map((p) => p.title),
    ['Home', 'Other'],
  )
  assert.equal(r.coverage.status, 'partial')
  assert.ok(!calls.some(([u]) => u.endsWith('/secret') || u.endsWith('/6')))
})
test('site.broken-url-redirects flags a tied overlap and leaves a timeout unresolved beside a verified 404', async (t) => {
  const calls = web(t, {
    '/': '<title>Start</title><a href="/kiln-firing-east">One</a><a href="/kiln-firing-west">Two</a><a href="/kiln-firing-old">Old</a><a href="/timeout">Unknown</a><a href="https://other.example/kiln-firing-old">Different site</a>',
    '/kiln-firing-east': '<title>Kiln firing</title>',
    '/kiln-firing-west': '<title>Kiln firing</title>',
    '/timeout': new GwgError('TIMEOUT', 'Synthetic timeout'),
  })
  const r = await run(
    'site.broken-url-redirects',
    { url: start, site: start, seedSitemaps: false, maxPages: 6 },
    {
      google: {
        accessToken: 'fixture',
        fetch: async () =>
          Response.json({
            rows: [
              {
                keys: ['https://other.example/kiln-firing-old'],
                clicks: 2,
                impressions: 700,
                ctr: 2 / 700,
                position: 3,
              },
            ],
          }),
      },
    },
  )
  assert.equal(r.data.outsideOrigin, 1)
  assert.equal(r.data.broken.length, 1)
  const b = r.data.broken[0]
  assert.equal(b.status, 404)
  assert.equal(b.tiedTopSuggestion, true)
  assert.deepEqual(
    b.suggestions.map((s) => s.url),
    ['east', 'west'].map((side) => `${start}kiln-firing-${side}`),
  )
  assert.match(
    r.findings.find((f) => f.code === 'broken-url-recoverable').observation,
    /tied/,
  )
  assert.equal(b.impressions, null)
  assert.equal(r.data.unresolved[0].reason, 'TIMEOUT')
  assert.ok(calls.every(([u]) => u.startsWith(start)))
})
test('site.hreflang reads HTTP Link on HTML independent of HTML base, and status alone cannot prove a return edge', async (t) => {
  const en = `${start}en`,
    fr = `${start}fr,ca`
  const links =
    '</en>; rel=alternate; hreflang="en", </fr,ca>; title="French, Canada; \\"shop\\""; hreflang="fr-CA"; rel="alternate", </en>; rel="alternate"; hreflang=x-default'
  const response = {
    headers: { link: links },
    body: '<html><head><base href="https://other.example/"></head><body>Catalog</body></html>',
  }
  const calls = web(t, { '/en': response, '/fr,ca': response })
  const incomplete = await run('site.hreflang', { urls: [en] })
  assert.equal(incomplete.data.targetsProbed, 1)
  assert.equal(incomplete.data.targetsUnverified, 0)
  assert.equal(incomplete.data.returnTargetsUnobserved, 1)
  assert.deepEqual(incomplete.data.returnTargetsSample, [fr])
  assert.ok(!incomplete.findings.some((f) => f.code === 'hreflang-no-return'))
  const complete = await run('site.hreflang', { urls: [en, fr] })
  assert.equal(complete.coverage.status, 'complete')
  assert.equal(complete.data.pagesWithHttpAlternates, 2)
  assert.equal(complete.data.returnTargetsUnobserved, 0)
  assert.deepEqual(complete.findings, [])
  assert.deepEqual(
    complete.data.pages[0].alternates.map((h) => h.language),
    ['en', 'fr-ca', 'x-default'],
  )
  assert.ok(calls.every(([u]) => u.startsWith(start)))
})
test('hreflang ignores unrelated links and withholds missing-return assertions when an anchored or incomplete HTTP header was omitted', async (t) => {
  const en = `${start}en`,
    fr = `${start}fr`
  const enPage =
    '<link rel="alternate" href="/en" hreflang="en"><link rel="alternate" href="/fr" hreflang="fr"><link rel="stylesheet" href="/css" hreflang="es">'
  const frPage = {
    body: '<title>Français</title>',
    headers: {
      link: '</en>; rel=alternate; hreflang=en; anchor="/other", </en>; rel=alternate; hreflang="en',
    },
  }
  web(t, { '/en': enPage, '/fr': frPage })
  const r = await run('site.hreflang', { urls: [en, fr] })
  assert.equal(r.data.pages[0].alternates.length, 2)
  assert.equal(r.data.returnTargetsUnobserved, 1)
  assert.match(r.coverage.reasons.join(' '), /truncated/)
  assert.ok(!r.findings.some((f) => f.code === 'hreflang-no-return'))
})
test('site.pagespeed keeps mobile lab and field scopes when desktop hits quota and suppresses sensitive provider output', async () => {
  const calls = []
  const r = await run(
    'site.pagespeed',
    { urls: [start], strategies: ['mobile', 'desktop'] },
    {
      fetch: async (url) => {
        const strategy = new URL(url).searchParams.get('strategy')
        calls.push(strategy)
        return strategy === 'desktop'
          ? Response.json({ message: 'do-not-print' }, { status: 429 })
          : Response.json({
              lighthouseResult: {
                categories: { performance: { score: 0.75 } },
              },
              originLoadingExperience: {
                metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 4350 } },
              },
            })
      },
    },
  )
  assert.deepEqual(calls, ['mobile', 'desktop'])
  assert.equal(r.data.observed, 1)
  assert.equal(r.coverage.status, 'partial')
  assert.equal(r.data.results[0].score, 75)
  assert.equal(r.data.results[0].fieldScope, 'origin')
  assert.match(r.data.results[1].error.message, /429/)
  assert.ok(!JSON.stringify(r).includes('do-not-print'))
  assert.ok(r.findings.every((f) => f.url === origin))
})
test('site.cwv-history keeps same-band mobile growth separate from a regression and treats sparse and absent origin windows explicitly', async () => {
  const inp = [90, 90, 100, 110, 190]
  const series = (p75s) => ({ percentilesTimeseries: { p75s } })
  const record = {
    key: { origin, formFactor: 'PHONE' },
    collectionPeriods: [1, 8, 15, 22, 29].map((day) => ({
      firstDate: {
        year: 2026,
        month: day === 29 ? 11 : 10,
        day: day === 29 ? 2 : day + 4,
      },
      lastDate: { year: 2026, month: 11, day },
    })),
    metrics: {
      interaction_to_next_paint: series(inp),
      largest_contentful_paint: series([1200, 1200, 1300, 1300, 2300]),
      cumulative_layout_shift: series([0.01, 0.01, 0.02, 0.03, 0.09]),
    },
  }
  const check = (status = 200) =>
    run(
      'site.cwv-history',
      { origin, formFactor: 'PHONE', collectionPeriodCount: 5 },
      { fetch: async () => Response.json({ record }, { status }) },
    )
  const full = await check()
  assert.equal(full.data.assessment.status, 'good')
  assert.deepEqual(full.findings, [])
  inp[4] = null
  const sparse = await check()
  assert.equal(sparse.data.assessment.status, 'insufficient')
  assert.deepEqual(sparse.data.assessment.missing, ['INP'])
  const missing = await check(404)
  assert.equal(missing.coverage.status, 'unavailable')
  assert.equal(missing.data.available, false)
  assert.deepEqual(missing.findings, [])
})
