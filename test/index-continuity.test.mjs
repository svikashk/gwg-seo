import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { briefReport, LocalStore, runReport } from '../dist/index.js'
import { Network } from '../dist/network.js'

const site = 'https://shop.example/',
  urls = ['a', 'b', 'c', 'd'].map((p) => site + p)
const day = (n) => new Date(Date.UTC(2026, 0, n)).toISOString()
const observation = (n = 1, verdict = 'PASS') => ({
  lastCrawlTime: day(n),
  verdict,
  coverageState: verdict === 'PASS' ? 'Indexed' : 'Excluded',
})
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-index-watch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root),
    data = new Map(),
    seen = []
  const ctx = {
    store,
    env: {},
    now: new Date(day(11)),
    google: {
      accessToken: 'fixture',
      fetch: async (_url, init) => {
        const { inspectionUrl } = JSON.parse(init.body)
        seen.push(inspectionUrl)
        const value = data.get(inspectionUrl) ?? observation()
        if (typeof value === 'number')
          return new Response('hidden failure', { status: value })
        return Response.json({ inspectionResult: { indexStatusResult: value } })
      },
    },
  }
  const run = (type, overrides = {}) =>
    runReport(`index.${type}`, { site, urls, ...overrides }, ctx)
  return { ctx, run, store, data, seen }
}
test('rotating inspection batches compare with per-URL evidence despite stale, failed or missing verdicts', async (t) => {
  const { run, data, store } = await fixture(t)
  const first = await run('changes')
  const baseline = first.data.savedAs
  data.set(urls[0], {
    ...observation(2),
    lastCrawlTime: '2025-12-31T00:00:00Z',
  })
  data.set(urls[1], {})
  data.set(urls[2], 400)
  data.set(urls[3], observation(2))
  const partial = await run('changes')
  assert.deepEqual(partial.data.staleUrls, [urls[0]])
  assert.deepEqual(partial.data.selection.retryUrls.sort(), urls.slice(0, 3))
  assert.deepEqual(
    (await store.read(partial.data.savedAs)).results.map((x) => x.url),
    [urls[3]],
  )
  const other = await run('changes', { urls: [`${site}elsewhere`] })
  for (const url of urls) data.set(url, observation(3, 'FAIL'))
  const current = await run('changes')
  assert.equal(current.data.previous, other.data.savedAs)
  assert.deepEqual(
    current.data.comparisons.map((r) => r.snapshot),
    [baseline, baseline, baseline, partial.data.savedAs],
  )
  assert.equal(
    current.findings.filter((f) => f.code === 'index-dropped').length,
    4,
  )
  assert.equal(
    current.data.changes.filter((x) => x.field === 'verdict').length,
    4,
  )
  const same = await run('changes')
  assert.deepEqual(same.findings, [])
  assert.equal(same.data.examined, 1)
})
test('stale, malformed and missing crawl dates after a dated result never erase the prior observation', async (t) => {
  const { data, run } = await fixture(t)
  const first = await run('changes')
  for (const lastCrawlTime of ['not a date', '', '2026-02-30T12:00:00Z']) {
    data.set(urls[0], { ...observation(2, 'FAIL'), lastCrawlTime })
    const current = await run('changes', { urls: [urls[0]] })
    assert.equal(current.data.savedAs, null)
    assert.equal(current.data.previous, first.data.savedAs)
    assert.equal(current.coverage.status, 'unavailable')
    assert.deepEqual(current.findings, [])
  }
})
test('a cursor binds ordered URLs and property. Interrupted requests are separate from the unattempted tail', async (t) => {
  const { run, data, seen } = await fixture(t)
  data.set(urls[1], 429)
  const first = await run('inspect')
  assert.deepEqual(seen, urls.slice(0, 2))
  const { selection } = first.data
  assert.equal(selection.listed, 4)
  assert.equal(selection.attempted, 2)
  assert.equal(selection.unattempted, 2)
  assert.deepEqual(selection.retryUrls, [urls[1]])
  const cursor = selection.nextCursor
  assert.ok(cursor)
  const brief = briefReport(first)
  assert.equal(
    brief.evidence.find((e) => e.ref === '/data/selection/nextCursor').value,
    cursor,
  )
  assert.equal(
    brief.evidence.find((e) => e.ref === '/data/selection/retryCount').value,
    1,
  )
  for (const scope of [
    { site: 'sc-domain:other.example' },
    { urls: [...urls].reverse() },
    { urls: urls.slice(1) },
  ])
    await assert.rejects(run('inspect', { cursor, ...scope }), {
      code: 'CURSOR_MISMATCH',
    })
  assert.equal(seen.length, 2)
  const tail = await run('action-plan', { cursor, maxUrls: 1 })
  assert.equal(tail.data.selection.offset, 2)
  assert.deepEqual(tail.data.plan[0].urls, [urls[2]])
  const last = await run('changes', { cursor: tail.data.selection.nextCursor })
  assert.equal(last.data.selection.nextCursor, null)
  assert.deepEqual(seen, urls)
  data.delete(urls[1])
  const retry = await run('inspect', { urls: selection.retryUrls })
  assert.equal(retry.coverage.status, 'complete')
  assert.equal(seen.at(-1), urls[1])
})
test('a capped or malformed sitemap cannot claim a complete inspection, and a changed sitemap cannot silently shift a cursor', async (t) => {
  const { run, seen } = await fixture(t)
  const sitemap = `${site}sitemap.xml`
  let status = 200,
    body = `<urlset><url><loc>invalid</loc></url><url><loc>${urls[0]}</loc></url></urlset>`
  t.mock.method(Network.prototype, 'get', async () => ({ status, body }))
  const input = { sitemap, urls: [] }
  const partial = await run('inspect', input)
  assert.equal(partial.coverage.status, 'partial')
  assert.match(partial.coverage.reasons.join(' '), /Invalid URL/)
  body = `<urlset>${Array.from({ length: 10001 }, (_, i) => `<url><loc>${site}${i}</loc></url>`).join('')}</urlset>`
  const sample = await run('inspect', { ...input, maxUrls: 1 })
  assert.equal(sample.data.selection.listed, 10000)
  assert.match(sample.coverage.reasons.join(' '), /10,000 locations/)
  body = body.replace('example/0', 'example/changed')
  await assert.rejects(
    run('inspect', { ...input, cursor: sample.data.selection.nextCursor }),
    { code: 'CURSOR_MISMATCH' },
  )
  assert.equal(seen.length, 2)
  status = 503
  const fallback = await run('inspect', { sitemap, urls: [urls[0]] })
  assert.equal(fallback.data.usable, 1)
  assert.equal(fallback.data.results[0].sitemapMembership, 'unknown')
  assert.match(fallback.coverage.reasons.join(' '), /Sitemap unavailable/)
})
test('a bounded lookback without a matching URL creates a baseline without an inferred loss', async (t) => {
  const { run, data } = await fixture(t)
  await run('changes', { urls: [urls[0]] })
  for (let i = 0; i < 100; i++) await run('changes', { urls: [urls[1]] })
  data.set(urls[0], observation(3, 'FAIL'))
  const current = await run('changes', { urls: [urls[0]] })
  assert.deepEqual(current.findings, [])
  assert.equal(current.data.examined, 100)
  assert.match(current.coverage.reasons.join(' '), /100 runs/)
})
