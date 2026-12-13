import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  briefReport,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const id = 'site.hreflang'
const alt = (lang, url) =>
  `<link rel="alternate" hreflang="${lang}" href="${url}">`
const pair = {
  '/en': alt('en', '/en') + alt('fr', '/fr') + alt('x-default', '/en'),
  '/fr': alt('fr', '/fr') + alt('en', '/en') + alt('x-default', '/fr'),
}

async function capture(
  t,
  pages = pair,
  { headers = {}, sitemap, settings, resume = false } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-saved-lang-'))
  const store = new LocalStore(root)
  const visited = []
  const target = (path) => new URL(path, url).href
  const paths = Object.keys(pages)
  const server = createServer((req, res) => {
    const path = req.url
    visited.push(path)
    if (path === '/robots.txt')
      return res.end('User-agent: *\nDisallow: /private\n')
    if (path === '/sitemap.xml' && sitemap) {
      res.setHeader('Content-Type', 'application/xml')
      const entries = Object.entries(sitemap)
        .map(
          ([loc, links]) =>
            `<url><loc>${target(loc)}</loc>${links
              .map(
                ([lang, href]) =>
                  `<xhtml:link rel="alternate" hreflang="${lang}" href="${target(href)}"/>`,
              )
              .join('')}</url>`,
        )
        .join('')
      return res.end(
        `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">${entries}</urlset>`,
      )
    }
    if (path === '/old') {
      res.writeHead(302, { Location: '/fr' })
      return res.end()
    }
    if (path === '/file') {
      res.setHeader('Content-Type', 'application/pdf')
      return res.end('File')
    }
    if (path === '/gone') res.statusCode = 404
    if (path === '/limited') res.statusCode = 429
    if (headers[path]) res.setHeader('Link', headers[path])
    res.setHeader('Content-Type', 'text/html')
    const nav =
      path === '/' ? paths.map((p) => `<a href="${p}">Read</a>`).join('') : ''
    res.end(
      `<!doctype html><html><head><title>Studio</title>${pages[path] ?? ''}</head><body>${nav}</body></html>`,
    )
  })
  t.after(async () => {
    if (server.listening) server.close()
    await rm(root, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/`
  const context = { store, network: { allowPrivate: true } }
  const { data } = await runReport(
    'site.crawl-large',
    { url, seedSitemaps: !!sitemap, requestsPerSecond: 5000, ...settings },
    context,
  )
  if (resume) {
    assert.equal(data.status, 'paused')
    const resumed = await runReport(
      'site.crawl-large',
      { crawlId: data.crawlId, resume: true },
      context,
    )
    assert.equal(resumed.data.status, 'complete')
    assert.equal(resumed.data.crawlId, data.crawlId)
    assert.equal(visited.filter((path) => path === '/sitemap.xml').length, 1)
  }
  await new Promise((resolve) => server.close(resolve))
  assert.ok(!visited.includes('/private') && !visited.includes('/not-linked'))
  const run = (options = {}) =>
    runReport(id, { crawlId: data.crawlId, ...options }, { store })
  const row = (result, from, to, channel = 'page') => {
    const match = result.data.pages.find(
      (r) =>
        r.url === target(from) &&
        r.target === target(to) &&
        r.channel === channel,
    )
    assert.ok(match, `${channel} ${from} → ${to}`)
    return match
  }
  return {
    run,
    row,
    store,
    url,
    data,
    target,
    file: join(data.directory, 'records.jsonl'),
  }
}

test('saved hreflang deduplicates equal HTML and Link declarations while preserving provenance and the response base', async (t) => {
  const { run, row, data } = await capture(
    t,
    {
      '/en': pair['/en'] + alt('FR', '/fr'),
      '/fr': `<base href="/another/">${alt('fr', '/fr')}${alt('x-default', '/fr')}`,
    },
    {
      headers: {
        '/en': '</fr>; rel="alternate"; hreflang="fr"; title="one, two; three"',
        '/fr': '<en>; rel=alternate; hreflang="EN"',
      },
    },
  )
  const r = await run()
  assert.equal(r.data.records, data.totals.records)
  assert.equal(r.data.pagesFetched, 3)
  assert.equal(r.data.pagesAnnotated, 2)
  assert.equal(r.data.pagesWithHttpAlternates, 2)
  assert.equal(r.data.pages.length, 6)
  assert.equal(r.data.returnCounts.self, 4)
  assert.equal(r.data.returnCounts.matched, 2)
  assert.deepEqual(row(r, '/fr', '/en').sources, ['http'])
  assert.deepEqual([...row(r, '/en', '/fr').sources].sort(), ['html', 'http'])
  assert.equal(row(r, '/en', '/fr').returnStatus, 'matched')
  assert.equal((await run({ problemsOnly: true })).data.matched, 0)
})

test('only a complete target without a backlink supports a missing page return', async (t) => {
  const targets = [
    ['fr', '/fr', 'ok'],
    ['es', '/old', 'redirect'],
    ['it', '/gone', 'error'],
    ['de', '/private', 'blocked'],
    ['nl', '/not-linked', 'unseen'],
    ['pt', 'https://outside.example/pt', 'external'],
    ['fi', '/file', 'non-html'],
  ]
  const { run, row } = await capture(t, {
    '/en':
      alt('en', '/en') +
      targets.map(([lang, path]) => alt(lang, path)).join(''),
    '/fr': '',
    '/old': '',
    '/gone': '',
    '/private': '',
    '/file': '',
  })
  const r = await run()
  assert.equal(r.coverage.status, 'partial')
  for (const [, path, status] of targets) {
    const result = row(r, '/en', path)
    assert.equal(result.targetStatus, status, path)
    assert.equal(
      result.returnStatus,
      path === '/fr' ? 'missing' : 'unknown',
      path,
    )
    assert.equal(
      result.codes.includes('hreflang-no-return'),
      path === '/fr',
      path,
    )
  }
  assert.ok(
    row(r, '/en', '/not-linked').codes.includes('hreflang-return-unverified'),
  )
  assert.equal(r.data.findingCounts['hreflang-no-return'], 1)
  assert.equal(r.data.returnCounts.unknown, 6)
  assert.equal(r.data.returnCounts.missing, 1)
})

test('a return link can exist even on a canonicalized or excluded alternate', async (t) => {
  const { run, row } = await capture(t, {
    '/en': alt('en', '/en') + alt('de', '/de') + alt('fr', '/fr'),
    '/fr':
      '<meta name="robots" content="noindex">' +
      alt('fr', '/fr') +
      alt('en', '/en'),
    '/de': `<link rel="canonical" href="/en">${alt('de', '/de')}${alt('en', '/en')}`,
  })
  const r = await run()
  for (const [path, status] of [
    ['/de', 'canonicalized'],
    ['/fr', 'noindex'],
  ]) {
    const result = row(r, '/en', path)
    assert.equal(result.targetStatus, status)
    assert.equal(result.returnStatus, 'matched')
    assert.ok(result.codes.includes(`hreflang-target-${status}`))
  }
})

test('conflicts retain both destinations and label mismatch requires comparable language evidence', async (t) => {
  const { run, row } = await capture(
    t,
    {
      '/en':
        alt('en-GB', '/en') +
        alt('en', '/en') +
        alt('fr', '/a') +
        alt('en-UK', '/bad'),
      '/a': alt('fr', '/a') + alt('de', '/en'),
      '/b': alt('fr', '/b') + alt('EN-gb', '/en') + alt('de', '/en'),
      '/bad': alt('x-default', '/bad') + alt('en', '/en'),
    },
    { headers: { '/en': '</b>; rel=alternate; hreflang="FR"' } },
  )
  const r = await run()
  for (const path of ['/a', '/b'])
    assert.ok(row(r, '/en', path).codes.includes('hreflang-conflict'))
  assert.equal(row(r, '/en', '/a').returnStatus, 'mismatch')
  assert.ok(row(r, '/en', '/a').codes.includes('hreflang-return-mismatch'))
  assert.equal(row(r, '/en', '/b').returnStatus, 'matched')
  assert.ok(row(r, '/en', '/bad').codes.includes('hreflang-invalid-code'))
  assert.equal(row(r, '/bad', '/en').returnStatus, 'unlabeled')
})

test('saved sitemap and page evidence never stand in for each other', async (t) => {
  const { run, row } = await capture(
    t,
    { ...pair, '/de': '', '/it': '' },
    {
      sitemap: {
        '/en': [
          ['en', '/en'],
          ['fr', '/fr'],
          ['de', '/de'],
          ['it', '/it'],
        ],
        '/fr': [['fr', '/fr']],
        '/de': [
          ['de', '/de'],
          ['en', '/en'],
        ],
        '/it': [],
      },
    },
  )
  const r = await run()
  assert.equal(r.data.sitemapUrlsAnnotated, 3)
  assert.equal(row(r, '/en', '/fr').returnStatus, 'matched')
  const absent = row(r, '/en', '/fr', 'sitemap')
  assert.deepEqual(absent.sources, ['sitemap'])
  assert.equal(absent.returnStatus, 'missing')
  assert.ok(absent.codes.includes('hreflang-no-return'))
  assert.equal(row(r, '/en', '/de', 'sitemap').returnStatus, 'matched')
  assert.equal(row(r, '/en', '/it', 'sitemap').returnStatus, 'unknown')
  assert.ok(r.data.findingCounts['hreflang-source-mismatch'] > 0)
})

test('resuming preserves sitemap declarations without reseeding and detects lost rows', async (t) => {
  const links = [
    ['en', '/en'],
    ['fr', '/fr'],
  ]
  const { run, data, row } = await capture(
    t,
    { '/en': '', '/fr': '' },
    {
      sitemap: { '/en': links, '/fr': links },
      settings: { runLimit: 1 },
      resume: true,
    },
  )
  const r = await run()
  assert.equal(r.data.pagesAnnotated, 0)
  assert.equal(r.data.sitemapUrlsAnnotated, 2)
  assert.equal(r.data.returnCounts.matched, 2)
  assert.equal(row(r, '/en', '/fr', 'sitemap').returnStatus, 'matched')
  const path = join(data.directory, 'sitemap-hreflang.jsonl')
  const lines = (await readFile(path, 'utf8')).trim().split('\n')
  assert.equal(lines.length, 2)
  await writeFile(path, `${lines[0]}\n`)
  await assert.rejects(run(), { code: 'STORE_FORMAT' })
})

test('truncated and legacy destination records never imply a missing return', async (t) => {
  const { file, run, row } = await capture(t, {
    '/en': pair['/en'],
    '/fr': alt('fr', '/fr').repeat(50) + alt('en', '/en'),
  })
  const r = await run()
  assert.equal(r.coverage.status, 'partial')
  assert.equal(row(r, '/en', '/fr').returnStatus, 'unknown')
  const records = (await readFile(file, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const fr = records.find((p) => p.url.endsWith('/fr'))
  delete fr.hreflang
  delete fr.hreflangIncomplete
  const save = () =>
    writeFile(file, records.map((p) => `${JSON.stringify(p)}\n`).join(''))
  await save()
  const legacy = await run()
  assert.equal(legacy.coverage.status, 'partial')
  assert.equal(legacy.data.legacyPages, 1)
  assert.equal(row(legacy, '/en', '/fr').returnStatus, 'unknown')
  assert.ok(!legacy.data.findingCounts['hreflang-no-return'])
  records.pop()
  await save()
  await assert.rejects(run(), { code: 'STORE_FORMAT' })
})

test('saved language pagination counts unique declarations exactly once across filtered pages', async (t) => {
  const { run } = await capture(t, {
    ...pair,
    '/de': alt('fr', '/fr') + alt('nl', '/not-linked'),
  })
  const all = (await run({ limit: 50 })).data
  const issues = all.pages.filter((p) => p.codes.length)
  assert.ok(issues.length > 1 && issues.length < all.pages.length)
  for (const problemsOnly of [true, false]) {
    const expected = problemsOnly ? issues : all.pages
    const seen = []
    let offset = 0
    do {
      const d = (await run({ problemsOnly, limit: 1, offset })).data
      assert.equal(d.matched, expected.length)
      assert.deepEqual(d.findingCounts, all.findingCounts)
      assert.deepEqual(d.returnCounts, all.returnCounts)
      assert.equal(d.pages.length, 1)
      seen.push(...d.pages)
      assert.equal(
        d.nextOffset,
        seen.length === expected.length ? null : seen.length,
      )
      offset = d.nextOffset
    } while (offset !== null)
    assert.deepEqual(seen, expected)
  }
})

test('saved language checks reject unfinished crawls, mixed modes and a different start URL', async (t) => {
  const { url, run } = await capture(t)
  await run({ url })
  await assert.rejects(run({ url: `${url}en` }), { code: 'SCOPE_MISMATCH' })
  for (const extra of [
    { urls: [url] },
    { sitemap: `${url}sitemap.xml` },
    { maxPages: 1 },
    { maxDepth: 0 },
    { maxTargets: 0 },
    { seedSitemaps: false },
    { limit: 0 },
    { limit: 51 },
    { offset: -1 },
  ]) {
    await assert.rejects(run(extra), { code: 'INVALID_INPUT' })
  }
  const paused = await capture(t, pair, { settings: { runLimit: 1 } })
  await assert.rejects(paused.run(), { code: 'CRAWL_UNFINISHED' })
})

test('the CLI, Node and local MCP read the same saved hreflang rows without the server', async (t) => {
  const { data, store, run } = await capture(t, {
    ...pair,
    '/de': alt('en', '/en'),
  })
  const params = { crawlId: data.crawlId, limit: 3, problemsOnly: true }
  const expected = await run(params)
  assert.ok(expected.findings.length)
  const cli = spawnSync(
    process.execPath,
    [
      'dist/cli.js',
      'reports',
      'run',
      id,
      '--params',
      JSON.stringify(params),
      '--format',
      'json',
    ],
    {
      encoding: 'utf8',
      env: { GWG_SEO_HOME: store.root, GWG_SEO_TELEMETRY: '0' },
    },
  )
  assert.equal(cli.status, 0, cli.stderr)
  const server = createMcpServer({ store })
  const client = new Client({ name: 'saved-languages', version: '1' })
  const [left, right] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(left), client.connect(right)])
  try {
    const response = await client.callTool({
      name: 'seo_run',
      arguments: { id, params, view: 'full' },
    })
    assert.ok(!response.isError)
    for (const report of [
      JSON.parse(cli.stdout),
      JSON.parse(response.content[0].text),
    ]) {
      assert.deepEqual(report.data, expected.data)
      assert.deepEqual(report.coverage, expected.coverage)
      assert.deepEqual(report.findings, expected.findings)
    }
  } finally {
    await client.close()
    await server.close()
  }
})

test('saved filters intersect without changing language totals, exported provenance or unknown outcomes', async (t) => {
  const { run } = await capture(
    t,
    { ...pair, '/fr': alt('fr', '/fr') },
    { sitemap: { '/en': [['fr', '/fr']], '/fr': [['en', '/en']] } },
  )
  const all = await run()
  const r = await run({
    language: ' FR ',
    channel: 'page',
    returnStatus: 'missing',
    problemsOnly: true,
  })
  assert.equal(r.data.matched, 1)
  assert.equal(r.data.pages[0].language, 'fr')
  assert.deepEqual(r.data.returnCounts, all.data.returnCounts)
  assert.equal(r.data.declarations, all.data.pages.length)
  for (const format of ['markdown', 'csv', 'html']) {
    const exported = renderReport(r, format)
    for (const field of [
      'returnStatus',
      'targetStatus',
      'sources',
      'channel',
      'missing',
    ])
      assert.ok(exported.includes(field), `${format} ${field}`)
  }
  assert.match(JSON.stringify(briefReport(r)), /returnCounts/)
  for (const filter of [
    { language: '' },
    { channel: 'header' },
    { returnStatus: 'absent' },
  ])
    await assert.rejects(run(filter), { code: 'INVALID_INPUT' })
})

test('invalid markup, ambiguous HTTP fields and throttling cannot manufacture missing language returns', async (t) => {
  const { run, row } = await capture(
    t,
    {
      '/en':
        alt('fr', '/fr') +
        alt('de', '/de') +
        alt('it', '/it') +
        alt('es', '/limited'),
      '/fr': alt('en', 'mailto:private@example.org'),
      '/de': '<link rel="alternate" hreflang="en">',
      '/it': '',
      '/limited': '',
    },
    { headers: { '/it': '</en>; rel=prev; rel=alternate; hreflang=en' } },
  )
  const r = await run()
  assert.equal(r.data.incompletePages, 3)
  assert.equal(r.data.returnCounts.unknown, 4)
  assert.equal(row(r, '/en', '/limited').targetStatus, 'blocked')
  assert.equal(row(r, '/en', '/limited').httpStatus, 429)
  assert.ok(!JSON.stringify(r).includes('private@example.org'))
  assert.ok(!r.data.findingCounts['hreflang-no-return'])
})

test('reciprocal sitemap links preserve a robots block separately from market agreement', async (t) => {
  const links = [
    ['en', '/en'],
    ['fr', '/private'],
  ]
  const { run, row } = await capture(
    t,
    { '/en': '', '/private': '' },
    { sitemap: { '/en': links, '/private': links } },
  )
  const r = await run()
  const h = row(r, '/en', '/private', 'sitemap')
  assert.equal(h.returnStatus, 'matched')
  assert.equal(h.targetStatus, 'blocked')
  assert.ok(h.codes.includes('hreflang-target-unverified'))
  assert.equal(r.coverage.status, 'partial')
})

test('legacy language evidence remains unavailable and duplicate sitemap entries cannot prove a missing link', async (t) => {
  const { run, data, file } = await capture(t, pair, {
    sitemap: { '/en': [['fr', '/fr']], '/fr': [['fr', '/fr']] },
  })
  const xml = join(data.directory, 'sitemap-hreflang.jsonl')
  const statePath = join(data.directory, 'state.json')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  const lines = (await readFile(xml, 'utf8')).trim().split('\n')
  await writeFile(xml, `${lines.join('\n')}\n${lines[1]}\n`)
  state.sitemapAlternateRecords++
  await writeFile(statePath, JSON.stringify(state))
  const r = await run({ channel: 'sitemap' })
  assert.equal(r.data.duplicateSitemapUrls, 1)
  assert.equal(r.data.pages[0].returnStatus, 'unknown')
  delete state.sitemapAlternateRecords
  await writeFile(statePath, JSON.stringify(state))
  const records = (await readFile(file, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => {
      const row = JSON.parse(line)
      delete row.hreflang
      delete row.hreflangIncomplete
      return JSON.stringify(row)
    })
  await writeFile(file, `${records.join('\n')}\n`)
  const legacy = await run()
  assert.equal(legacy.data.legacyPages, 3)
  assert.equal(legacy.coverage.status, 'unavailable')
  assert.equal(legacy.data.pages.length, 0)
})
