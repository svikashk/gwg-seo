import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  appendFile,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  LocalStore,
  largeCrawl,
  listReports,
  loadIndex,
  pageRank,
  runReport,
} from '../dist/index.js'
import { csvCell, edgeBlock } from '../dist/large-store.js'
import { setDnsResolver } from '../dist/reports/deep-render-verify.js'

const page = (title, body, head = '') =>
  `<!doctype html><html><head><title>${title}</title>${head}</head><body><h1>${title}</h1>${body}</body></html>`
const links = (...paths) =>
  paths.map((path) => `<a href="${path}">Visit</a>`).join('')
const options = { requestsPerSecond: 5000, checkpointEvery: 2 }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-crawl-'))
  const hits = []
  const settings = { policy: 200, after: false }
  const server = createServer((req, res) => {
    const p = req.url
    hits.push(p)
    function reply(status, text = '', type = 'text/html', extra = {}) {
      res.writeHead(status, { 'Content-type': type, ...extra })
      return res.end(text)
    }
    if (p === '/robots.txt')
      return reply(
        settings.policy,
        `User-agent: *\nDisallow: /hidden\nDisallow: /banned-map.xml\n\nUser-agent: ClaudeBot\nDisallow: /a\n\nUser-agent: Claude-User\nDisallow: /a?private=\n\nSitemap: ${base}/index.xml`,
        'text/plain',
      )
    if (p === '/index.xml')
      return reply(
        200,
        `<sitemapindex><sitemap><loc>${base}/s.xml</loc></sitemap><sitemap><loc>${base}/banned-map.xml</loc></sitemap></sitemapindex>`,
        'application/xml',
      )
    if (p === '/s.xml')
      return reply(
        200,
        `<urlset><url><loc>${base}/orphan</loc></url><url><loc>${base}/a</loc></url></urlset>`,
        'application/xml',
      )
    if (p === '/')
      return reply(
        200,
        page(
          'Home',
          `${links(
            '/a',
            '/a#frag',
            '/b',
            '/old',
            '/loop',
            '/hidden',
            '/empty',
            '/external',
            '/missing',
          )}<a rel="nofollow" href="/nofollow">Skip</a>`,
        ),
      )
    if (p === '/a')
      return reply(
        200,
        page(
          '=test',
          'Shared',
          settings.after ? '<meta name="robots" content="noindex">' : '',
        ),
      )
    if (p === '/b')
      return reply(settings.after ? 503 : 200, page('=test', 'Shared'))
    if (p === '/orphan') return reply(200, page('Lost', 'Page'))
    if (p === '/old') return reply(301, '', 'text/html', { location: '/move' })
    if (p === '/move') return reply(302, '', 'text/html', { location: '/a' })
    if (p === '/loop') return reply(302, '', 'text/html', { location: '/loop' })
    if (p === '/external')
      return reply(301, '', 'text/html', {
        location: 'http://127.0.0.1:1/path',
      })
    if (p === '/empty') return reply(200, 'x', 'application/pdf')
    if (p === '/big') return reply(200, 'x'.repeat(2000001))
    if (p === '/heavy') return reply(200, 'x'.repeat(1100000))
    if (p === '/start') return reply(200, page('Start', links('/big', '/a')))
    if (p === '/weighted')
      return reply(200, page('Weighted', links('/a', '/old')))
    return reply(404, page('Missing', 'Oops'))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const ctx = { network: { allowPrivate: true }, store: new LocalStore(root) }
  t.after(async () => {
    server.close()
    await rm(root, { recursive: true, force: true })
  })
  return {
    base,
    hits,
    ctx,
    root,
    settings,
    run: (params) =>
      runReport('site.crawl-large', { ...options, url: base, ...params }, ctx),
  }
}

test('large crawl resumes torn files, protects scope, exports every page, and skips prohibited paths', async (t) => {
  const { run, ctx, base, hits } = await fixture(t)
  for (const id of [
    'site.crawl-large',
    'site.crawl-budget',
    'site.link-equity',
  ])
    assert(listReports().some((r) => r.id === id))
  const paused = (await run({ runLimit: 3 })).data
  assert.equal(paused.status, 'paused')
  assert.equal(paused.totals.records, 3)
  assert.equal(paused.exports, null)
  const { directory, crawlId } = paused
  const list = await runReport(
    'site.crawl-list',
    { url: base, large: true },
    ctx,
  )
  assert.equal(list.data.crawls[0].id, crawlId)
  await assert.rejects(runReport('site.link-equity', { crawlId }, ctx), {
    code: 'CRAWL_UNFINISHED',
  })
  await assert.rejects(run({ crawlId, resume: true, url: `${base}/x` }), {
    code: 'SCOPE_MISMATCH',
  })
  await assert.rejects(run({ crawlId, resume: true, exclude: ['/a'] }), {
    code: 'SCOPE_MISMATCH',
  })
  const lock = join(directory, `writer-${process.pid}-test`)
  await writeFile(lock, '')
  await assert.rejects(run({ resume: true }), { code: 'CRAWL_BUSY' })
  await unlink(lock)
  for (const file of ['records.jsonl', 'frontier.jsonl'])
    await appendFile(join(directory, file), '{"incomplete":')
  await appendFile(join(directory, 'edges.bin'), edgeBlock(3, [[1, 2]]))
  await appendFile(join(directory, 'edges.bin'), Buffer.from([9, 1]))
  const done = (await run({ resume: true })).data
  assert.equal(done.status, 'complete')
  const s = done.summary
  assert.equal(s.records, 11)
  assert.deepEqual(s.statusCodes, { 0: 1, 200: 5, 301: 2, 302: 2, 404: 1 })
  assert.equal(s.indexability.blocked, 1)
  assert.equal(s.indexability['not-html'], 1)
  assert.equal(s.duplicates.title.pages, 2)
  assert.equal(s.duplicates.content.groups, 1)
  assert.equal(s.redirects.loops, 1)
  assert.equal(s.redirects.chains, 1)
  assert.deepEqual(s.orphans.examples, [`${base}/orphan`])
  for (const p of ['/hidden', '/nofollow', '/banned-map.xml'])
    assert(!hits.includes(p))
  assert.equal(hits.filter((p) => p === '/a').length, 1)
  const rows = (await readFile(done.exports.pagesJsonl, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(new Set(rows.map((r) => r.url)).size, s.records)
  assert.equal(rows.find((r) => r.url === `${base}/a`).inlinks, 2)
  assert.equal(rows.find((r) => r.url === `${base}/orphan`).depth, -1)
  assert.match(await readFile(done.exports.pagesCsv, 'utf8'), /,'=test,/)
  assert.equal(csvCell('=2+2'), "'=2+2")
  for (const path of Object.values(done.exports))
    assert.equal((await stat(path)).mode & 0o077, 0)
  await unlink(done.exports.summaryJson)
  const repeat = (await run({ resume: true, crawlId })).data
  assert.equal(repeat.thisRun.requests, 0)
  assert.equal(repeat.summary.records, s.records)
  assert((await stat(done.exports.summaryJson)).size > 0)
})

test('PageRank conserves mass and identifies sources and destinations, including redirects', async (t) => {
  const { run, ctx, base } = await fixture(t)
  const { directory, crawlId, totals } = (
    await run({ url: `${base}/weighted`, seedSitemaps: false })
  ).data
  const index = loadIndex(directory, totals.records)
  const pr = pageRank(directory, index)
  assert.equal(pr.edges, 4)
  assert.equal(pr.indeg[index.nodeOf(`${base}/a`)], 2)
  assert(Math.abs(pr.rank.reduce((a, b) => a + b, 0) - 1) < 1e-10)
  assert(pr.delta < 1e-9)
  const equity = await runReport(
    'site.link-equity',
    { crawlId, importantUrls: [`${base}/weighted`, `${base}/other`] },
    ctx,
  )
  assert.equal(equity.data.topPages[0].url, `${base}/a`)
  assert.equal(equity.data.importantPages[0].inlinks, 0)
  assert.deepEqual(equity.data.importantMissing, [`${base}/other`])
})

test('large snapshot diff distinguishes noindex from HTTP failure', async (t) => {
  const { run, ctx, base, settings } = await fixture(t)
  const first = await run({})
  settings.after = true
  const later = await run({})
  for (const ids of [
    { before: first.data.crawlId },
    { after: later.data.crawlId },
  ])
    await assert.rejects(
      runReport('site.crawl-compare', { url: base, large: true, ...ids }, ctx),
      { code: 'INVALID_INPUT' },
    )
  const diff = await runReport(
    'site.crawl-compare',
    { before: first.data.crawlId, after: later.data.crawlId },
    ctx,
  )
  assert.deepEqual(
    diff.findings.filter((f) => f.code === 'noindex-added').map((f) => f.url),
    [`${base}/a`],
  )
  assert.deepEqual(
    diff.findings
      .filter((f) => f.code === 'status-regressed')
      .map((f) => f.url),
    [`${base}/b`],
  )
  assert.equal(diff.data.totals.removed, 0)
})

test('ordinary and large crawls continue past a single oversized page and 401/403 robots, back off on 429 and 5xx', async (t) => {
  const { run, ctx, base, settings } = await fixture(t)
  settings.policy = 401
  const small = await runReport('site.crawl', { url: `${base}/start` }, ctx)
  assert.equal(small.data.failures[0].code, 'BODY_LIMIT')
  assert(small.data.pages.some((p) => p.url === `${base}/a`))
  assert(!small.coverage.reasons.includes('Network budget reached.'))
  settings.policy = 403
  const big = await run({
    url: `${base}/start`,
    seedSitemaps: false,
    concurrency: 1,
  })
  assert.equal(big.data.summary.errors.BODY_LIMIT, 1)
  assert.equal(big.data.summary.statusCodes[200], 2)
  assert(big.coverage.reasons.some((r) => r.includes('403')))
  for (const status of [429, 503]) {
    settings.policy = status
    await assert.rejects(run({}), { code: 'ROBOTS_UNAVAILABLE' })
  }
})

test('path scope, page/byte ceilings, rate validation and resume with increased budget', async (t) => {
  const { run, ctx, base, hits } = await fixture(t)
  const limited = await run({
    maxPages: 1,
    include: ['/a*', '/b'],
    exclude: ['/b'],
  })
  assert.equal(limited.data.status, 'stopped')
  const done = await run({
    resume: true,
    crawlId: limited.data.crawlId,
    maxPages: 10,
  })
  assert.equal(done.data.summary.records, 2)
  assert(!hits.includes('/b'))
  const heavy = await run({
    url: `${base}/heavy`,
    maxBytes: 1000000,
    seedSitemaps: false,
  })
  assert.equal(heavy.data.status, 'stopped')
  assert.equal(heavy.data.totals.records, 0)
  const more = await run({
    url: `${base}/heavy`,
    resume: true,
    maxBytes: 3000000,
  })
  assert.equal(more.data.summary.records, 1)
  await assert.rejects(
    largeCrawl({ url: base, requestsPerSecond: 51 }, ctx.store),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(run({ include: ['*'] }), { code: 'INVALID_INPUT' })
  await assert.rejects(run({ runLimit: 0 }), { code: 'INVALID_INPUT' })
})

const line = (path, agent = 'Googlebot/2.1', ip = '192.0.2.15', status = 200) =>
  `${ip} - - [02/Dec/2026:12:34:56 +0000] "GET ${path} HTTP/1.1" ${status} 190 "-" "${agent}"`

test('verified crawler logs use matching origin paths, exclude spoofers, and disclose unknown coverage', async (t) => {
  const { run, ctx, base, root } = await fixture(t)
  const { crawlId } = (await run({})).data
  const file = join(root, 'log')
  const params = { crawlId, file, importantUrls: [`${base}/a`, `${base}/b`] }
  await writeFile(
    file,
    [
      line('/a'),
      line('/b', 'Googlebot', '198.51.100.3'),
      line('/a?paid=1'),
      line('/missing', 'Googlebot', '192.0.2.15', 404),
    ].join('\n'),
  )
  await assert.rejects(runReport('site.crawl-budget', params, ctx), {
    code: 'FILES_NOT_ALLOWED',
  })
  const verified = {
    ...ctx,
    allowFiles: true,
    fetch: async () =>
      Response.json({ prefixes: [{ ipv4Prefix: '192.0.2.0/24' }] }),
  }
  setDnsResolver({ reverse: async () => [], lookup: async () => [] })
  t.after(() => setDnsResolver(undefined))
  const report = await runReport('site.crawl-budget', params, verified)
  const google = report.data.crawlers.find((c) => c.family === 'Google')
  assert.equal(google.hits, 3)
  assert.equal(google.unverifiedHits, 1)
  assert.equal(google.wasted.errors, 1)
  assert.equal(google.wasted.parameters, 1)
  assert.equal(report.data.important.fetched, 1)
  assert.equal(report.data.important.successfulGet, 1)
  assert.equal(report.data.important.notFetched, 1)
  assert.deepEqual(report.data.important.unfetchedExamples, [`${base}/b`])
  const claims = await runReport(
    'site.crawl-budget',
    { ...params, verify: false },
    verified,
  )
  assert.equal(claims.data.important.fetched, 2)
  assert.equal(claims.data.verified, false)
  await writeFile(file, line('/a', 'Googlebot', '198.51.100.3'))
  const unknown = await runReport('site.crawl-budget', params, verified)
  assert.equal(unknown.coverage.status, 'unavailable')
  assert.equal(unknown.data.important.notFetched, null)
  assert.equal(unknown.data.important.successfulGet, null)
  assert.equal(unknown.data.important.getUrlsByStatus, null)
  assert.deepEqual(unknown.findings, [])
  const alias = join(root, 'alias')
  await symlink(file, alias)
  await assert.rejects(
    runReport('site.crawl-budget', { ...params, file: alias }, verified),
    { code: 'FILE_READ' },
  )
})

test('AI log checks the claimed token and complete request target against robots', async (t) => {
  const { ctx, base, root } = await fixture(t)
  const file = join(root, 'ai')
  await writeFile(
    file,
    [
      line('/a', 'Claude-User'),
      line('/a?private=1', 'Claude-User'),
      line('/a', 'ClaudeBot'),
    ].join('\n'),
  )
  const result = await runReport(
    'site.ai-bot-fetches',
    { file, url: base },
    { ...ctx, allowFiles: true },
  )
  const f = result.findings.find((f) => f.code === 'ai-bot-ignores-robots')
  assert.match(f.observation, /^2 Anthropic/)
  assert(!f.observation.includes('private=1'))
})

test('crawl budget distinguishes attempted URLs, GET outcomes and retries without following redirects', async (t) => {
  const { run, ctx, base, root } = await fixture(t)
  const { crawlId } = (await run({})).data
  const file = join(root, 'responses')
  const paths = [
    '/a',
    '/b',
    '/old',
    '/loop',
    '/missing',
    '/orphan',
    '/empty',
    '/external',
  ]
  const params = {
    crawlId,
    file,
    verify: false,
    importantUrls: paths.map((p) => base + p),
  }
  const hit = (path, status, method = 'GET') =>
    line(path, 'Googlebot', '192.0.2.1', status).replace('"GET ', `"${method} `)
  await writeFile(
    file,
    [
      hit('/a', 503),
      hit('/a', 200),
      hit('/a', 200),
      hit('/b', 200, 'HEAD'),
      hit('/b', 201, 'POST'),
      hit('/old', 301),
      hit('/loop', 304),
      hit('/missing', 404),
      hit('/orphan', 500),
      hit('/empty', 206),
      hit('/external?ad=1', 200),
      hit('/', 200),
    ].join('\n'),
  )
  const result = await runReport('site.crawl-budget', params, {
    ...ctx,
    allowFiles: true,
  })
  const m = result.data.important
  assert.equal(m.total, 8)
  assert.equal(m.fetched, 7)
  assert.equal(m.notFetched, 1)
  assert.equal(m.successfulGet, 2)
  assert.equal(m.unknownMethodRequests, 0)
  assert.deepEqual(m.getUrlsByStatus, {
    '2xx': 2,
    '3xx': 2,
    '4xx': 1,
    '5xx': 2,
    other: 0,
  })
  assert.deepEqual(m.getRequestsByStatus, {
    '2xx': 3,
    '3xx': 2,
    '4xx': 1,
    '5xx': 2,
    other: 0,
  })
  assert.deepEqual(m.unfetchedExamples, [`${base}/external`])
  assert.equal(
    m.byDepth.reduce((n, r) => n + r.successfulGet, 0),
    2,
  )
  assert.equal(
    result.data.crawlers.find((x) => x.family === 'Google').wasted.redirects,
    1,
  )
})

test('CDN method omissions keep GET coverage unknown and partial fields identify lower bounds', async (t) => {
  const { run, ctx, base, root } = await fixture(t)
  const { crawlId } = (await run({})).data
  const file = join(root, 'cdn')
  const params = {
    crawlId,
    file,
    verify: false,
    importantUrls: [`${base}/a`, `${base}/b`],
  }
  const cloudflare = (method) =>
    JSON.stringify({
      ClientIP: '192.0.2.1',
      ClientRequestURI: '/a',
      ClientRequestMethod: method,
      ClientRequestUserAgent: 'Googlebot',
      EdgeResponseStatus: 200,
      EdgeStartTimestamp: '2026-12-02T12:00:00Z',
    })
  const read = async (lines) => {
    await writeFile(file, lines.join('\n'))
    return runReport('site.crawl-budget', params, { ...ctx, allowFiles: true })
  }
  const missing = await read([cloudflare()])
  assert.equal(missing.data.important.fetched, 1)
  assert.equal(missing.data.important.successfulGet, null)
  assert.equal(missing.data.important.getRequestsByStatus, null)
  assert.equal(missing.data.important.byDepth[0].successfulGet, null)
  const mixed = await read([
    cloudflare(),
    cloudflare('HEAD'),
    cloudflare('GET'),
    '#Fields: date c-ip cs-method cs-uri-stem sc-status cs(User-Agent)',
    '2026-12-02\t192.0.2.1\tGET\t/b\t200\tGooglebot',
    '2026-12-02\t192.0.2.1\tHEAD\t/b\t404\tGooglebot',
  ])
  assert.equal(mixed.data.important.successfulGet, 2)
  assert.equal(mixed.data.important.unknownMethodRequests, 1)
  assert.equal(mixed.data.important.getRequestsByStatus['2xx'], 2)
  assert.equal(mixed.data.important.getRequestsByStatus['4xx'], 0)
  assert.match(mixed.coverage.reasons.join(' '), /lower bounds/)
})
