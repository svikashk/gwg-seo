import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import {
  createReadStream,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { LocalStore, runReport } from '../dist/index.js'
import { createSite } from './synthetic-site.mjs'

if (process.send) {
  process.once('message', async ({ root, options }) => {
    const context = {
      store: new LocalStore(root),
      network: { allowPrivate: true },
    }
    const report = await runReport('site.crawl-large', options, context)
    const equity = await runReport(
      'site.link-equity',
      { crawlId: report.data.crawlId, limit: 5 },
      context,
    )
    process.send({
      data: report.data,
      graph: equity.data.method,
      maxRssKiB: process.resourceUsage().maxRSS,
    })
  })
} else {
  const size = Number(process.argv[2] ?? 100200)
  assert(Number.isInteger(size) && size >= 500 && size <= 500000)
  const site = createSite(size)
  const truth = site.truth()
  const hits = new Map()
  const root = mkdtempSync(join(tmpdir(), 'gwg-bench-'))
  let worker,
    requests = 0
  const killAt = Math.floor(truth.records * 0.37)
  const server = createServer(site.handler(() => url.slice(0, -1), hits))
  server.on('request', () => {
    if (++requests === killAt) worker.kill('SIGKILL')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/`
  const run = async (options) => {
    worker = fork(fileURLToPath(import.meta.url), [], {
      execArgv: ['--max-old-space-size=384'],
    })
    let message
    worker.on('message', (m) => {
      message = m
    })
    worker.send({ root, options })
    const [code, signal] = await once(worker, 'exit')
    return { code, signal, message }
  }
  try {
    const start = Date.now()
    const concurrency = 16
    const killed = await run({
      url,
      maxPages: truth.records + 5,
      maxDepth: 1000,
      concurrency,
      requestsPerSecond: 5000,
    })
    assert.equal(killed.signal, 'SIGKILL')
    const dir = join(root, 'crawls', readdirSync(join(root, 'crawls'))[0])
    const before = statSync(join(dir, 'records.jsonl')).size
    assert(before > 0)
    const second = await run({ url, resume: true })
    assert.equal(second.code, 0)
    const seconds = (Date.now() - start) / 1000
    const { data, graph, maxRssKiB } = second.message
    assert.equal(data.resumed, true)
    assert.equal(data.status, 'complete')
    const s = data.summary
    const dup = ({ groups, pages }) => ({ groups, pages })
    const actual = {
      records: s.records,
      ok: s.statusCodes[200],
      notFound: s.statusCodes[404],
      redirects: s.statusCodes[301],
      blocked: s.indexability.blocked,
      noindex: s.indexability.noindex,
      orphans: s.orphans.count,
      redirectChains: s.redirects.chains,
      byDepth: Object.fromEntries(
        s.depth.map(({ depth, pages }) => [depth, pages]),
      ),
      duplicateTitles: dup(s.duplicates.title),
      duplicateContent: dup(s.duplicates.content),
      duplicateDescriptions: dup(s.duplicates.description),
    }
    assert.deepEqual(actual, truth)
    assert.equal(graph.nodes, truth.records)
    assert(graph.edges > truth.records)
    assert(graph.residual < 1e-9)
    const seen = new Set()
    let duplicateHits = 0
    for await (const line of createInterface({
      input: createReadStream(data.exports.pagesJsonl),
    })) {
      const row = JSON.parse(line)
      assert(!seen.has(row.url))
      seen.add(row.url)
      const n = hits.get(new URL(row.url).pathname) ?? 0
      if (row.ix === 'blocked') assert.equal(n, 0)
      else {
        assert(n >= 1)
        duplicateHits += n - 1
      }
    }
    assert.equal(seen.size, truth.records)
    assert(duplicateHits <= concurrency)
    const beforePreview = requests
    const previewStart = Date.now()
    const preview = await runReport(
      'site.render-compare',
      { url, crawlId: data.crawlId, maxPages: 25 },
      { store: new LocalStore(root) },
    )
    const { sample } = preview.data
    assert.equal(sample.mode, 'preview')
    assert.equal(requests, beforePreview)
    assert.equal(sample.records, truth.records)
    assert.equal(sample.eligiblePages, truth.ok)
    assert.equal(
      sample.eligibleTemplates,
      3 + (site.shape.listPages > 1 ? site.shape.categories : 0),
    )
    assert.equal(sample.selected.length, 25)
    assert.equal(new Set(sample.selected.map((s) => s.url)).size, 25)
    assert.equal(
      new Set(sample.selected.map((s) => s.template)).size,
      Math.min(25, sample.eligibleTemplates),
    )
    for (const row of sample.selected) assert(seen.has(row.url))
    const renderPreview = {
      ms: Date.now() - previewStart,
      requests: requests - beforePreview,
      eligiblePages: sample.eligiblePages,
      eligibleTemplates: sample.eligibleTemplates,
      omittedTemplates: sample.omittedTemplates,
      selected: sample.selected.map((s) => ({
        path: new URL(s.url).pathname,
        template: s.template,
      })),
    }
    const templates = new Set(sample.selected.map((s) => s.template))
    let offset = sample.nextTemplateOffset
    const batches = [templates.size]
    while (offset !== null) {
      const next = await runReport(
        'site.render-compare',
        { url, crawlId: data.crawlId, maxPages: 25, templateOffset: offset },
        { store: new LocalStore(root) },
      )
      const batch = next.data.sample
      assert.equal(requests, beforePreview)
      assert.equal(batch.templateOffset, templates.size)
      for (const group of batch.groups) {
        assert(!templates.has(group.template))
        templates.add(group.template)
      }
      batches.push(batch.groups.length)
      offset = batch.nextTemplateOffset
    }
    assert.equal(templates.size, sample.eligibleTemplates)
    renderPreview.batches = batches
    renderPreview.totalMs = Date.now() - previewStart
    console.log(
      JSON.stringify(
        {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          target: size,
          shape: site.shape,
          killAt,
          beforeBytes: before,
          requests,
          duplicateHits,
          uniqueRecords: seen.size,
          seconds,
          recordsPerSecond: Math.round(seen.size / seconds),
          resumedWorkerPeakKiB: maxRssKiB,
          diskBytes: readdirSync(dir).reduce(
            (n, p) => n + statSync(join(dir, p)).size,
            0,
          ),
          edges: graph.edges,
          iterations: graph.iterations,
          residual: graph.residual,
          actual,
          renderPreview,
        },
        null,
        2,
      ),
    )
  } finally {
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
}
