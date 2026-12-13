/** Opt-in Chromium test. The two origins are isolated temporary loopback servers. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore, runReport } from '../dist/index.js'

const root = await mkdtemp(join(tmpdir(), 'gwg-render-smoke-'))
const hits = [],
  offsite = []
const second = createServer((req, res) => {
  offsite.push(req.url)
  res.end('')
})
const server = createServer((req, res) => {
  hits.push([req.method, req.url])
  if (req.url === '/robots.txt')
    return res.end('User-agent: *\nDisallow: /private.js')
  if (req.url === '/hydrate.js') {
    res.setHeader('content-type', 'text/javascript')
    return res.end(
      [
        'document.title="Size chart";',
        'document.querySelector("h1").textContent="Find your size";',
        'document.body.insertAdjacentHTML("beforeend","<p>"+"Check the chart before buying. ".repeat(40)+"</p>");',
        'for(let i=0;i<5;i++){const a=document.createElement("a");a.href="/size/"+i;a.textContent="Size "+i;document.body.append(a)}',
        'fetch("/write",{method:"POST",body:"test"}).catch(()=>{});',
      ].join('\n'),
    )
  }
  res.setHeader('content-type', 'text/html')
  if (req.url === '/')
    return res.end(
      '<html><head><title>Home</title></head><body><h1>Home</h1><a href="/shop/boots">Boots</a></body></html>',
    )
  if (req.url !== '/shop/boots') return res.end('')
  res.end(
    `<html><head><title>Loading</title></head><body><h1>Loading</h1><script src="/hydrate.js"></script><script src="/private.js"></script><script src="http://127.0.0.1:${second.address().port}/third-party.js"></script><iframe src="/not-reviewed"></iframe></body></html>`,
  )
})
try {
  for (const app of [second, server]) {
    app.listen(0, '127.0.0.1')
    await once(app, 'listening')
  }
  const url = `http://127.0.0.1:${server.address().port}/`
  const ctx = { network: { allowPrivate: true }, store: new LocalStore(root) }
  const crawl = await runReport(
    'site.crawl-large',
    { url, seedSitemaps: false, requestsPerSecond: 50 },
    ctx,
  )
  hits.length = 0
  const input = { url, crawlId: crawl.data.crawlId, maxPages: 2 }
  const preview = await runReport('site.render-compare', input, ctx)
  const { digest, selected } = preview.data.sample
  assert.deepEqual(hits, [])
  assert.equal(selected.length, 2)
  const report = await runReport(
    'site.render-compare',
    { ...input, confirmSample: digest },
    ctx,
  )
  assert.deepEqual(report.data.failures, [])
  const pages = report.data.pages
  assert.equal(pages.length, 2)
  const shop = pages.find((p) => p.url === `${url}shop/boots`)
  assert.equal(shop.raw.title, 'Loading')
  assert.equal(shop.rendered.title, 'Size chart')
  assert.ok(shop.changedFields.includes('h1'))
  assert.equal(shop.linksOnlyRendered.count, 5)
  assert.ok(shop.render.blockedRequests >= 4)
  assert.equal(report.coverage.status, 'partial')
  assert.deepEqual(pages.find((p) => p.url === url).changedFields, [])
  for (const code of [
    'js-only-links',
    'js-dependent-content',
    'js-metadata-change',
  ])
    assert.ok(
      report.findings.some((f) => f.code === code && f.url === shop.url),
      code,
    )
  assert.deepEqual(offsite, [])
  assert.equal(report.data.acquisition.requests, hits.length)
  const group = report.data.sample.groups.find((g) => g.template === '/shop/*')
  assert.equal(group.compared, 1)
  assert.equal(group.withFindings, 1)
  assert.equal(group.withBlockedRequests, 1)
  assert.deepEqual(
    hits.sort(),
    ['/', '/hydrate.js', '/robots.txt', '/shop/boots']
      .map((p) => ['GET', p])
      .sort(),
  )
  console.log(
    JSON.stringify({
      previewRequests: 0,
      templates: selected.map((row) => row.template),
      compared: pages.length,
      requests: hits,
      blocked: shop.render.blockedRequests,
      fields: shop.changedFields,
      linksAdded: shop.linksOnlyRendered.count,
      findings: report.findings.map((f) => f.code),
      coverage: report.coverage.status,
    }),
  )
} finally {
  server.close()
  second.close()
  await rm(root, { recursive: true, force: true })
}
