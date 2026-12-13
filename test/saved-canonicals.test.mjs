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

const id = 'site.canonicals'
const canonical = (href) => `<link rel="canonical" href="${href}">`
const routes = {
  '/self': canonical('/self'),
  '/alias': canonical('/self'),
  '/first': canonical('/alias'),
  '/prefix': canonical('/cycle/a'),
  '/cycle/a': canonical('b'),
  '/cycle/b': canonical('a'),
  '/mixed': canonical('/back'),
  '/via-redirect': canonical('/old'),
  '/to-noindex': canonical('/noindex'),
  '/noindex': '<meta name="robots" content="noindex">',
  '/to-gone': canonical('/gone'),
  '/to-blocked': canonical('/private'),
  '/to-unseen': canonical('/not-in-links'),
  '/outside': canonical('https://outside.example/page'),
  '/invalid': canonical('mailto:private@example.org'),
  '/multiple': canonical('/self') + canonical('/alias'),
  '/links': '<a href="/alias">A</a><a href="/alias">Again</a>',
  '/nofollow': '<a rel="nofollow" href="/alias">Skip</a>',
}
const special = ['/gone', '/old', '/back', '/private', '/asset']
async function crawl(
  t,
  params = {},
  html = routes,
  nonPages = special,
  headers = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-saved-canonical-'))
  const store = new LocalStore(root)
  const visited = []
  const paths = [...Object.keys(html), ...nonPages]
  const server = createServer((req, res) => {
    visited.push(req.url)
    if (headers[req.url]) res.setHeader('Link', headers[req.url])
    if (req.url === '/robots.txt')
      return res.end('User-agent: *\nDisallow: /private\n')
    if (req.url === '/old' || req.url === '/back') {
      res.writeHead(301, { Location: req.url === '/old' ? '/self' : '/mixed' })
      return res.end()
    }
    if (req.url === '/asset') {
      res.setHeader('Content-Type', 'image/png')
      return res.end('binary')
    }
    res.setHeader('Content-Type', 'text/html')
    if (req.url === '/gone') res.statusCode = 404
    const links =
      req.url === '/' ? paths.map((p) => `<a href="${p}">See</a>`).join('') : ''
    res.end(
      `<!doctype html><html><head><title>Catalog</title>${html[req.url] ?? ''}</head><body>${links}</body></html>`,
    )
  })
  t.after(async () => {
    if (server.listening) server.close()
    await rm(root, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/`
  const { data } = await runReport(
    'site.crawl-large',
    { url, seedSitemaps: false, requestsPerSecond: 5000, ...params },
    { store, network: { allowPrivate: true } },
  )
  await new Promise((resolve) => server.close(resolve))
  assert.ok(!visited.includes('/private') && !visited.includes('/not-in-links'))
  const input = { crawlId: data.crawlId }
  const run = (extra = {}) => runReport(id, { ...input, ...extra }, { store })
  return {
    url,
    store,
    run,
    input,
    data,
    file: join(data.directory, 'records.jsonl'),
    target: (path) => new URL(path, url).href,
  }
}

test('saved canonical graph follows preferred URLs, resolves redirects and distinguishes entering a loop from belonging to it', async (t) => {
  const { run, target, input, data } = await crawl(t)
  const r = await run()
  const d = r.data
  assert.equal(d.crawlId, input.crawlId)
  assert.equal(d.records, data.totals.records)
  assert.equal(d.pagesFetched, Object.keys(routes).length + 1)
  assert.equal(d.pages.length, d.pagesFetched)
  assert.equal(d.legacyPages, 0)
  const page = (path) => d.pages.find((p) => p.url === target(path))
  assert.equal(page('/').status, 'none')
  assert.equal(page('/self').status, 'self')
  assert.equal(page('/alias').status, 'other')
  assert.equal(page('/first').status, 'chain')
  assert.equal(page('/first').canonical, target('/alias'))
  assert.equal(page('/first').canonicalHops, 2)
  assert.equal(page('/first').finalUrl, target('/self'))
  assert.ok(page('/first').codes.includes('canonical-chain'))
  assert.equal(page('/via-redirect').status, 'redirects')
  assert.equal(page('/via-redirect').redirectHops, 1)
  assert.equal(page('/via-redirect').finalUrl, target('/self'))
  assert.ok(page('/via-redirect').codes.includes('canonical-to-redirect'))
  for (const path of ['/prefix', '/cycle/a', '/cycle/b', '/mixed']) {
    const row = page(path)
    assert.equal(row.status, 'loop', path)
    assert.equal(row.inCycle, path !== '/prefix', path)
    assert.equal(row.cycleLength, 2, path)
    assert.equal(row.finalUrl, null, path)
    assert.ok(row.codes.includes('canonical-loop'), path)
  }
  assert.equal(d.counts.loop, 4)
  assert.equal(d.findingCounts['canonical-loop'], 4)
  for (const path of special) assert.equal(page(path), undefined)
  // Two HTML sources link to this alias. Repeat anchors and nofollow are not additional sources.
  assert.equal(page('/alias').inlinks, 2)
  assert.ok(page('/alias').codes.includes('links-to-non-canonical'))
})

test('blocked, missing and outside canonical targets are not classified as observed HTTP errors', async (t) => {
  const { run, target } = await crawl(t)
  const r = await run()
  const page = (path) => r.data.pages.find((p) => p.url === target(path))
  assert.equal(r.coverage.status, 'partial')
  assert.equal(page('/to-noindex').status, 'noindex')
  assert.equal(page('/noindex').sourceNoindex, true)
  assert.ok(page('/to-noindex').codes.includes('canonical-to-noindex'))
  assert.equal(page('/to-gone').status, 'error')
  assert.ok(page('/to-gone').codes.includes('canonical-to-error'))
  assert.equal(page('/to-blocked').status, 'blocked')
  assert.ok(page('/to-blocked').codes.includes('canonical-to-blocked'))
  for (const path of ['/outside', '/to-unseen']) {
    assert.equal(page(path).status, 'unknown')
    assert.equal(page(path).finalUrl, null)
    assert.ok(!page(path).codes.includes('canonical-to-error'))
  }
  assert.ok(page('/outside').codes.includes('canonical-cross-host'))
  assert.equal(r.data.findingCounts['canonical-to-error'], 1)
})

test('saved canonical capture distinguishes conflicting links, invalid markup and absent declarations', async (t) => {
  const { run, target } = await crawl(t)
  const r = await run()
  const page = (path) => r.data.pages.find((p) => p.url === target(path))
  assert.equal(page('/multiple').status, 'multiple')
  assert.ok(page('/multiple').codes.includes('multiple-canonicals'))
  assert.equal(page('/invalid').status, 'invalid')
  assert.equal(page('/links').status, 'none')
  assert.ok(!JSON.stringify(r).includes('private@example.org'))
})

test('saved canonical pagination leaves aggregate counts unchanged and reaches every matching URL exactly once', async (t) => {
  const { run } = await crawl(t)
  const all = (await run({ limit: 50 })).data
  for (const problemsOnly of [false, true]) {
    const collected = []
    let offset = 0
    const expected = (await run({ limit: 50, problemsOnly })).data.pages
    if (problemsOnly) {
      assert.ok(expected.length > 0 && expected.length < all.pages.length)
      assert.ok(expected.some((r) => r.status === 'loop'))
    }
    do {
      const d = (await run({ limit: 3, offset, problemsOnly })).data
      assert.deepEqual(d.counts, all.counts)
      assert.deepEqual(d.findingCounts, all.findingCounts)
      assert.equal(d.matched, expected.length)
      assert.ok(d.pages.length > 0 && d.pages.length <= 3)
      collected.push(...d.pages)
      assert.equal(
        d.nextOffset,
        collected.length < expected.length ? collected.length : null,
      )
      offset = d.nextOffset
    } while (offset !== null)
    assert.deepEqual(collected, expected)
    assert.equal(new Set(collected.map((p) => p.url)).size, collected.length)
  }
})

test('a path beyond the short live probe limit retains the true terminal and the distant loop', async (t) => {
  const paths = {}
  for (let i = 0; i < 45; i++)
    paths[`/p/${i}`] = canonical(`/p/${i === 22 ? 22 : i === 44 ? 41 : i + 1}`)
  const { run, target } = await crawl(t, {}, paths, [])
  const r = await run({ limit: 50 })
  const page = (i) => r.data.pages.find((p) => p.url === target(`/p/${i}`))
  assert.equal(page(0).canonicalHops, 22)
  assert.equal(page(0).finalUrl, target('/p/22'))
  assert.equal(page(23).cycleLength, 4)
  assert.equal(page(23).status, 'loop')
  assert.equal(page(23).inCycle, false)
  assert.equal(page(43).inCycle, true)
  assert.equal(r.data.counts.loop, 22)
})

test('saved canonical analysis rejects live acquisition options, wrong scope and unfinished crawls', async (t) => {
  const { run, url } = await crawl(t)
  await run({ url })
  await assert.rejects(run({ url: `${url}another` }), {
    code: 'SCOPE_MISMATCH',
  })
  for (const extra of [
    { urls: [url] },
    { maxPages: 2 },
    { maxDepth: 0 },
    { maxTargets: 0 },
    { seedSitemaps: false },
    { limit: 0 },
    { limit: 51 },
    { offset: -1 },
  ]) {
    await assert.rejects(run(extra), { code: 'INVALID_INPUT' })
  }
  const paused = await crawl(t, { runLimit: 1 })
  assert.equal(paused.data.status, 'paused')
  await assert.rejects(paused.run(), { code: 'CRAWL_UNFINISHED' })
})

test('saved canonical analysis reports limited legacy declarations and rejects missing records', async (t) => {
  const { run, file } = await crawl(
    t,
    {},
    { '/a': canonical('/b'), '/b': canonical('/b') },
    [],
  )
  const records = (await readFile(file, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const save = () =>
    writeFile(file, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`)
  for (const row of records) {
    delete row.canonicalCount
    delete row.canonicalInvalid
  }
  await save()
  const legacy = await run()
  assert.equal(legacy.data.legacyPages, 3)
  assert.equal(legacy.coverage.status, 'partial')
  records.pop()
  await save()
  await assert.rejects(run(), { code: 'STORE_FORMAT' })
})

test('CLI, Node and local MCP return the same offline canonical audit when the site is no longer available', async (t) => {
  const { input, store, run } = await crawl(t)
  const params = { ...input, limit: 4, offset: 2 }
  const result = await run(params)
  const child = spawnSync(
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
  assert.equal(child.status, 0, child.stderr)
  const server = createMcpServer({ store })
  const client = new Client({ name: 'saved-canonicals', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    const response = await client.callTool({
      name: 'seo_run',
      arguments: { id, params, view: 'full' },
    })
    assert.ok(!response.isError)
    for (const report of [
      JSON.parse(child.stdout),
      JSON.parse(response.content[0].text),
    ]) {
      assert.deepEqual(report.data, result.data)
      assert.deepEqual(report.findings, result.findings)
      assert.deepEqual(report.coverage, result.coverage)
    }
  } finally {
    await client.close()
  }
})

test('HTTP Link references use the response URL and competing HTML or invalid canonical hrefs stay unresolved', async (t) => {
  const { target, run } = await crawl(
    t,
    {},
    {
      '/alias': '<base href="/wrong/">',
      '/final': canonical('/final'),
      '/duplicate': canonical('/final'),
      '/bad': '',
      '/incoming': canonical('/duplicate'),
      '/empty': canonical('   '),
      '/anchored': '',
      '/twice': '',
    },
    [],
    {
      '/alias':
        '<final>; title="one, two; three"; rel="alternate CANONICAL", <other>; rel=prev',
      '/duplicate': '</final>; rel=canonical',
      '/bad': '<ftp://example.org/>; rel=canonical',
      '/anchored': '</final>; rel=canonical; anchor="/another"',
      '/twice': '</final>; rel=canonical; rel=alternate',
    },
  )
  const r = await run()
  const get = (path) => r.data.pages.find((p) => p.url === target(path))
  assert.equal(get('/alias').canonicalHttp, 1)
  assert.equal(get('/alias').finalUrl, target('/final'))
  assert.equal(get('/duplicate').status, 'multiple')
  assert.equal(get('/duplicate').canonicalCount, 2)
  assert.equal(get('/duplicate').canonical, '')
  assert.equal(get('/incoming').status, 'unknown')
  assert.equal(get('/incoming').reason, 'multiple')
  for (const path of ['/bad', '/empty', '/twice'])
    assert.equal(get(path).status, 'invalid')
  assert.equal(get('/anchored').status, 'none')
  assert.ok(r.coverage.reasons.some((s) => s.includes('anchored')))
})

test('saved exports and briefs keep path evidence and pagination alongside findings', async (t) => {
  const { run } = await crawl(t)
  const r = await run({ problemsOnly: true, limit: 2 })
  for (const format of ['csv', 'markdown', 'html']) {
    const text = renderReport(r, format)
    for (const key of ['finalUrl', 'canonicalHops', 'inCycle'])
      assert.ok(text.includes(key), `${format} ${key}`)
  }
  assert.match(JSON.stringify(briefReport(r)), /nextOffset/)
})

test('truncated link evidence fails closed instead of counting missing links as zero', async (t) => {
  const { data, run } = await crawl(t)
  const path = join(data.directory, 'edges.bin')
  await writeFile(path, (await readFile(path)).subarray(0, -1))
  await assert.rejects(run(), { code: 'STORE_FORMAT' })
})
