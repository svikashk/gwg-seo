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
import { setRenderer } from '../dist/browser.js'
import { LocalStore, runReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-render-sample-'))
  const hits = [],
    rendered = []
  const state = { restrict: false }
  const paths = [
    '/parts/b',
    '/parts/c',
    '/parts/a',
    '/help/b',
    '/help/a',
    '/parts/b?sort=1',
    '/gone',
    '/image',
    '/excluded',
  ]
  const server = createServer((req, res) => {
    hits.push(req.url)
    if (req.url === '/robots.txt' && state.moved) {
      res.writeHead(302, {
        location: `http://localhost:${server.address().port}/outside-policy`,
      })
      return res.end()
    }
    if (req.url === '/robots.txt')
      return res.end(
        'User-agent: *\nDisallow: /excluded\n' +
          (state.restrict ? 'Disallow: /help/\n' : ''),
      )
    if (req.url === '/image') {
      res.setHeader('content-type', 'image/png')
      return res.end('png')
    }
    if (state.restrict && req.url.startsWith('/parts/')) {
      res.writeHead(302, { Location: '/new-route' })
      return res.end()
    }
    res.setHeader('content-type', 'text/html')
    if (req.url === '/gone') res.statusCode = 404
    const links =
      req.url === '/'
        ? paths.map((p) => `<a href="${p}">Visit</a>`).join('')
        : ''
    const rules =
      req.url === '/help/b' ? '<meta name="robots" content="noindex">' : ''
    res.end(
      '<html><head><title>Catalog</title>' +
        rules +
        '</head><body><h1>Page</h1>' +
        links +
        '</body></html>',
    )
  })
  t.after(async () => {
    setRenderer(undefined)
    server.close()
    await rm(root, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/`
  const ctx = { store: new LocalStore(root), network: { allowPrivate: true } }
  const { data } = await runReport(
    'site.crawl-large',
    { url, seedSitemaps: false, requestsPerSecond: 5000, ...options },
    ctx,
  )
  hits.length = 0
  setRenderer(async () => {
    rendered.push('open')
    return {
      async render(url) {
        rendered.push(url)
        return {
          url,
          finalUrl: url,
          status: 200,
          html: '<html><head><title>Hydrated</title></head><body><h1>Page</h1></body></html>',
          timeMs: 2,
          requests: 1,
          blockedRequests: 0,
        }
      },
      async close() {
        rendered.push('close')
      },
    }
  })
  const input = { url, crawlId: data.crawlId, maxPages: 4 }
  const compare = (params = {}, context = ctx) =>
    runReport('site.render-compare', { ...input, ...params }, context)
  return { url, ctx, input, compare, hits, rendered, state, data }
}

test('saved crawl preview covers distinct path families before repeating and never acquires a page', async (t) => {
  const { compare, hits, rendered, data, url } = await setup(t)
  assert.equal(data.status, 'complete')
  const first = await compare()
  const preview = first.data.sample
  assert.equal(preview.mode, 'preview')
  assert.equal(preview.records, data.totals.records)
  assert.equal(preview.eligiblePages, 6)
  assert.equal(preview.excludedQueries, 1)
  assert.deepEqual(first.data.acquisition, { requests: 0, bytes: 0 })
  assert.equal(preview.eligibleTemplates, 3)
  assert.deepEqual(first.data.pages, [])
  assert.deepEqual(first.findings, [])
  assert.deepEqual(
    preview.selected.map((s) => s.template),
    ['/parts/*', '/help/*', '/', '/parts/*'],
  )
  const second = await compare()
  assert.deepEqual(second.data.sample.selected, preview.selected)
  assert.equal(second.data.sample.digest, preview.digest)
  const all = await compare({ maxPages: 25 })
  assert.deepEqual(
    all.data.sample.selected.map((row) => row.url).sort(),
    ['', 'help/a', 'help/b', 'parts/a', 'parts/b', 'parts/c'].map(
      (p) => url + p,
    ),
  )
  assert.deepEqual(hits, [])
  assert.deepEqual(rendered, [])
})

test('saved crawl confirmation rejects stale plans, conflicting inputs and wrong scope before network access', async (t) => {
  const { compare, hits, rendered, url } = await setup(t)
  const confirmSample = (await compare()).data.sample.digest
  await assert.rejects(compare({ maxPages: 2, confirmSample }), {
    code: 'SAMPLE_CHANGED',
  })
  await assert.rejects(compare({ crawlId: undefined, confirmSample }), {
    code: 'INVALID_INPUT',
  })
  await assert.rejects(compare({ urls: [url] }), { code: 'INVALID_INPUT' })
  await assert.rejects(compare({ url: `${url}other` }), {
    code: 'SCOPE_MISMATCH',
  })
  assert.deepEqual(hits, [])
  assert.deepEqual(rendered, [])
})

test('a paused crawl cannot silently supply a render sample', async (t) => {
  const { compare, data, hits, rendered } = await setup(t, { runLimit: 1 })
  assert.equal(data.status, 'paused')
  await assert.rejects(compare(), { code: 'CRAWL_UNFINISHED' })
  assert.deepEqual(hits, [])
  assert.deepEqual(rendered, [])
})

test('confirmed render checks current robots, refuses changed destinations and retains other comparisons', async (t) => {
  const { compare, state, hits, rendered, url } = await setup(t)
  const confirmSample = (await compare()).data.sample.digest
  state.restrict = true
  const { data, coverage } = await compare({ confirmSample })
  assert.equal(data.sample.mode, 'render')
  assert.equal(data.sample.digest, confirmSample)
  assert.equal(data.failures.length, 3)
  assert.ok(data.failures.some((f) => f.code === 'ROBOTS_DISALLOWED'))
  assert.equal(coverage.status, 'partial')
  assert.deepEqual(
    data.pages.map((p) => p.url),
    [url],
  )
  assert.deepEqual(rendered, ['open', url, 'close'])
  assert.equal(hits.filter((p) => p === '/').length, 1)
  assert.equal(hits.filter((p) => p.startsWith('/parts/')).length, 2)
  assert.ok(
    !hits.includes('/new-route') && !hits.some((p) => p.startsWith('/help/')),
  )
  for (const row of data.sample.groups) {
    assert.equal(row.unattempted, 0)
    assert.equal(row.compared, row.template === '/' ? 1 : 0)
    assert.equal(row.failed, row.selected - row.compared)
  }
})

test('saved crawl approval cannot bypass current private address restrictions', async (t) => {
  const { compare, ctx, hits, rendered } = await setup(t)
  const params = { maxPages: 1 }
  const confirmSample = (await compare(params, { store: ctx.store })).data
    .sample.digest
  await assert.rejects(compare({ ...params, confirmSample }), {
    code: 'SAMPLE_CHANGED',
  })
  const result = await compare(
    { ...params, confirmSample },
    { store: ctx.store },
  )
  assert.equal(result.coverage.status, 'unavailable')
  assert.equal(result.data.failures.length, 1)
  assert.equal(result.data.pages.length, 0)
  assert.deepEqual(hits, [])
  assert.deepEqual(rendered, [])
})

test('changed crawl rows invalidate approval even when the selected URLs stay the same', async (t) => {
  const { compare, data, hits, rendered } = await setup(t)
  const plan = (await compare()).data.sample
  const path = join(data.directory, 'records.jsonl')
  const original = await readFile(path, 'utf8')
  const revised = original.replace(
    '"title":"Catalog"',
    '"title":"Seasonal catalog"',
  )
  assert.notEqual(revised, original)
  await writeFile(path, revised)
  await assert.rejects(compare({ confirmSample: plan.digest }), {
    code: 'SAMPLE_CHANGED',
  })
  const updated = (await compare()).data.sample
  assert.deepEqual(updated.selected, plan.selected)
  assert.notEqual(updated.digest, plan.digest)
  assert.deepEqual(hits, [])
  assert.deepEqual(rendered, [])
})

test('the shared acquisition budget counts robots and keeps earlier results', async (t) => {
  const { compare, ctx, hits } = await setup(t)
  const limited = { ...ctx, network: { ...ctx.network, maxRequests: 2 } }
  const confirmSample = (await compare({}, limited)).data.sample.digest
  const result = await compare({ confirmSample }, limited)
  assert.equal(result.coverage.status, 'partial')
  assert.equal(hits.length, 2)
  assert.equal(result.data.acquisition.requests, 2)
  assert.equal(hits[0], '/robots.txt')
  assert.equal(result.data.pages.length, 1)
  assert.ok(result.data.failures.some((f) => f.code === 'ACQUISITION_LIMIT'))
})

test('sample selection binds to the approved origin even for a redirected robots policy', async (t) => {
  const { state, hits, compare, rendered } = await setup(t)
  const confirmSample = (await compare()).data.sample.digest
  state.moved = true
  const r = await compare({ confirmSample })
  assert.equal(r.coverage.status, 'unavailable')
  assert.deepEqual(hits, ['/robots.txt'])
  assert.deepEqual(rendered, [])
  assert.equal(r.data.failures.length, 4)
  assert.ok(r.data.failures.every((f) => f.code === 'REDIRECT_BLOCKED'))
})

test('CLI, Node and local MCP agree on the offline sample and brief omits confirmation material', async (t) => {
  const { input, ctx, hits, rendered } = await setup(t)
  const id = 'site.render-compare'
  const context = { store: ctx.store }
  const { sample } = (await runReport(id, input, context)).data
  const run = spawnSync(
    process.execPath,
    [
      'dist/cli.js',
      'reports',
      'run',
      id,
      '--params',
      JSON.stringify(input),
      '--format',
      'json',
    ],
    {
      encoding: 'utf8',
      env: { GWG_SEO_HOME: ctx.store.root, GWG_SEO_TELEMETRY: '0' },
    },
  )
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(JSON.parse(run.stdout).data.sample, sample)
  const server = createMcpServer(context)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'sample-review', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  try {
    for (const view of ['brief', 'full']) {
      const response = await client.callTool({
        name: 'seo_run',
        arguments: { id, params: input, view },
      })
      assert.ok(!response.isError)
      const report = JSON.parse(response.content[0].text)
      if (view === 'full') assert.deepEqual(report.data.sample, sample)
      else {
        assert.equal(
          report.evidence.find(
            (r) => r.ref === '/data/sample/eligibleTemplates',
          ).value,
          3,
        )
        assert.ok(!response.content[0].text.includes(sample.digest))
      }
    }
  } finally {
    await client.close()
  }
  assert.deepEqual(hits, [])
  assert.deepEqual(rendered, [])
})

test('a second batch selects only unseen groups and cannot reuse the first confirmation', async (t) => {
  const { compare, hits, rendered } = await setup(t)
  const first = (await compare({ maxPages: 2 })).data.sample
  assert.equal(first.nextTemplateOffset, 2)
  assert.equal(first.omittedTemplates, 1)
  const params = { maxPages: 2, templateOffset: first.nextTemplateOffset }
  const second = (await compare(params)).data.sample
  assert.deepEqual(
    second.selected.map((s) => s.template),
    ['/'],
  )
  assert.equal(second.nextTemplateOffset, null)
  assert.equal(second.groups[0].unattempted, 1)
  await assert.rejects(compare({ ...params, confirmSample: first.digest }), {
    code: 'SAMPLE_CHANGED',
  })
  await assert.rejects(compare({ templateOffset: 3 }), {
    code: 'INVALID_INPUT',
  })
  await assert.rejects(compare({ templateOffset: 1, crawlId: undefined }), {
    code: 'INVALID_INPUT',
  })
  assert.deepEqual(hits, [])
  assert.deepEqual(rendered, [])
})
