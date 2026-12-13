import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { issueId, LocalStore, runReport } from '../dist/index.js'

const project = 'catalog'
const reportId = 'site.canonicals'
const snapshot = 'snapshot-canon'
const date = (day) => new Date(Date.UTC(2026, 9, 1 + day, 12))
const canonical = (href) => `<link rel="canonical" href="${href}">`
const baseline = {
  '/a': canonical('/b'),
  '/b': canonical('/a'),
  '/source': canonical('/via'),
  '/via': canonical('/dest'),
  '/dest': canonical('/dest'),
}
const fixed = {
  ...baseline,
  '/a': canonical('/a'),
  '/b': canonical('/b'),
  '/source': canonical('/dest'),
}

// Only the clock changes on disk. Each body, redirect, declaration, edge and
// subsequent diagnostic comes from a real crawl of the local origin.
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-canonical-outcomes-'))
  const store = new LocalStore(root)
  let documents = {}
  let hits = 0
  const server = createServer((req, res) => {
    hits++
    if (req.url === '/robots.txt') return res.end('User-agent: *\nAllow: /')
    res.setHeader('Content-Type', 'text/html')
    const body =
      req.url === '/'
        ? Object.keys(documents)
            .map((path) => `<a href="${path}">Product</a>`)
            .join('')
        : ''
    if (req.url !== '/' && !Object.hasOwn(documents, req.url))
      res.statusCode = 404
    res.end(
      `<!doctype html><html><head><title>Catalog</title>${documents[req.url] ?? ''}</head><body>${body}</body></html>`,
    )
  })
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/`
  await store.putProject({ name: project, url })
  const crawl = async (pages, day, finished = day) => {
    documents = pages
    const { data } = await runReport(
      'site.crawl-large',
      { url, seedSitemaps: false, requestsPerSecond: 5000 },
      { store, network: { allowPrivate: true } },
    )
    assert.equal(data.status, 'complete')
    for (const [file, field, when] of [
      ['meta.json', 'createdAt', date(day)],
      ['state.json', 'updatedAt', new Date(+date(finished) + 1000)],
    ]) {
      const path = join(data.directory, file)
      const record = JSON.parse(await readFile(path, 'utf8'))
      record[field] = when.toISOString()
      await writeFile(path, JSON.stringify(record))
    }
    return data.crawlId
  }
  const run = async (id, options, day) => {
    const before = hits
    const r = await runReport(
      id,
      { project, ...options },
      { store, env: {}, now: date(day) },
    )
    assert.equal(
      hits,
      before,
      'Checking saved evidence must not request the website',
    )
    return r.data
  }
  const first = await crawl(baseline, -3)
  const r = await runReport(
    reportId,
    { crawlId: first, problemsOnly: true },
    { store },
  )
  r.generatedAt = date(-2).toISOString()
  await store.write(snapshot, r)
  const sync = () =>
    run('issues.sync', { sources: [], snapshots: [snapshot] }, -1)
  const loop = issueId(reportId, 'canonical-loop', new URL('/a', url).href)
  const chain = issueId(
    reportId,
    'canonical-chain',
    new URL('/source', url).href,
  )
  const issue = (id) => store.read(`issue-${project}-${id}`)
  const initial = await sync()
  for (const id of [loop, chain]) {
    assert.ok(
      initial.changes.opened.includes(id),
      `missing canonical issue ${id}`,
    )
    assert.equal((await issue(id)).canonicalCheck.crawlId, first)
    await run('issues.update', { id, action: 'ship', date: '2026-10-01' }, 0)
  }
  const outcomes = async (ids, options = {}, day = 10) => {
    const result = await run('issues.outcomes', { ids, ...options }, day)
    return ids.map((id) => {
      const row = result.issues.find((item) => item.id === id)
      assert.ok(row, `missing outcome ${id}`)
      return row
    })
  }
  return { first, loop, chain, crawl, issue, outcomes, run }
}

test('saved canonical checks verify a self reference and a direct preference without erasing history on a later regression', async (t) => {
  const { first, loop, chain, crawl, issue, outcomes, run } = await setup(t)
  const ids = [loop, chain]
  const repaired = await crawl(fixed, 8)
  const preview = await outcomes(ids, {
    verificationCrawlId: repaired,
    record: false,
  })
  for (const row of preview) {
    assert.equal(row.newCheckpoints[0].deployment.status, 'deployed')
    assert.equal((await issue(row.id)).status, 'shipped')
    assert.deepEqual((await issue(row.id)).checkpoints, [])
  }
  // No explicit verification ID here. The scheduled path locates the latest crawl.
  for (const row of await outcomes(ids)) {
    assert.equal(row.status, 'verified')
    assert.equal(row.newCheckpoints[0].day, 7)
    assert.equal(row.newCheckpoints[0].deployment.status, 'deployed')
  }
  // Reimporting stale evidence cannot overwrite the verified observation.
  const repeated = await run(
    'issues.sync',
    { sources: [], snapshots: [snapshot] },
    11,
  )
  assert.deepEqual(repeated.changes.regressed, [])
  assert.deepEqual(repeated.changes.opened, [])
  const reverted = await crawl(baseline, 29)
  for (const row of await outcomes(
    ids,
    { verificationCrawlId: reverted },
    31,
  )) {
    assert.equal(row.status, 'regressed')
    assert.equal(row.newCheckpoints[0].day, 28)
    assert.equal(row.newCheckpoints[0].deployment.status, 'fix-not-deployed')
    const saved = await issue(row.id)
    assert.equal(saved.canonicalCheck.crawlId, first)
    assert.deepEqual(
      saved.checkpoints.map((c) => [c.day, c.deployment.status]),
      [
        [7, 'deployed'],
        [28, 'fix-not-deployed'],
      ],
    )
  }
})

test('rechecking an old canonical crawl or one begun before the window ended cannot certify deployment', async (t) => {
  const { first, loop, crawl, outcomes, issue } = await setup(t)
  for (const id of [first, await crawl(fixed, 2, 8), await crawl(fixed, 12)]) {
    const [row] = await outcomes([loop], { verificationCrawlId: id })
    const check = row.newCheckpoints[0]
    assert.equal(check.deployment.status, 'not-checked')
    assert.equal(check.retry, true)
    assert.equal(row.status, 'shipped')
  }
  const valid = await crawl(fixed, 9)
  const [row] = await outcomes([loop], { verificationCrawlId: valid })
  assert.equal(row.status, 'verified')
  const checks = (await issue(loop)).checkpoints
  assert.equal(checks.length, 1)
  assert.equal(checks[0].deployment.status, 'deployed')
  assert.ok(!checks[0].retry)
})

test('an observed day-seven canonical repair cannot stand in for the day-28 observation', async (t) => {
  const { loop, crawl, outcomes } = await setup(t)
  const old = await crawl(fixed, 8)
  const [early] = await outcomes([loop], { verificationCrawlId: old })
  assert.equal(early.status, 'verified')
  const [later] = await outcomes([loop], { verificationCrawlId: old }, 31)
  assert.equal(later.newCheckpoints[0].day, 28)
  assert.equal(later.newCheckpoints[0].deployment.status, 'not-checked')
  assert.equal(later.newCheckpoints[0].retry, true)
})

test('missing canonical declarations, absent sources, unobserved targets and noindex leave the original loop pending', async (t) => {
  const { loop, crawl, outcomes } = await setup(t)
  const withoutSource = { ...fixed }
  delete withoutSource['/a']
  for (const [name, pages] of [
    ['removed declaration', { ...fixed, '/a': '' }],
    ['absent source', withoutSource],
    ['unseen target', { ...fixed, '/a': canonical('/unseen') }],
    [
      'noindex destination',
      {
        ...fixed,
        '/a': canonical('/dest'),
        '/dest': `${canonical('/dest')}<meta name="robots" content="noindex">`,
      },
    ],
    [
      'conflicting tags',
      { ...fixed, '/a': canonical('/a') + canonical('/dest') },
    ],
  ]) {
    const id = await crawl(pages, 8)
    const [row] = await outcomes([loop], {
      verificationCrawlId: id,
      record: false,
    })
    assert.equal(row.newCheckpoints[0].deployment.status, 'not-checked', name)
    assert.equal(row.newCheckpoints[0].retry, true, name)
  }
})
