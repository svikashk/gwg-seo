import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalStore, runReport, runScheduledJob } from '../dist/index.js'

const project = 'catalog'
const site = 'https://catalog.example/'
const day = (n) => new Date(Date.UTC(2026, 3, n, 12))
const product = (i) => `${site}product/${i}`
const replacement = (i) => `${site}replacement/${i}`

// Start a new client and store per job. Only the project files carry evidence
// across days. Capture the real issues.sync output before schedule redaction.
async function setup(t, count = 1) {
  const root = await mkdtemp(join(tmpdir(), 'canonical-daily-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  const property = (searchConsoleSite) =>
    store.putProject({ name: project, url: site, searchConsoleSite })
  await property(site)
  const pages = Array.from({ length: count }, (_, i) => ({
    match: new URL(product(i)).pathname,
  }))
  const offline = () => ({
    store: new LocalStore(root),
    env: {},
    fetch: async () => {
      throw Error('External requests disabled')
    },
  })
  await runReport(
    'project.profile',
    {
      action: 'set',
      project,
      conversionPages: pages.slice(0, 100),
      highValuePages: pages.slice(100),
    },
    offline(),
  )
  async function daily(n, override = () => ({})) {
    const inspections = []
    let traffic = 0
    const ctx = {
      ...offline(),
      now: day(n + 1),
      google: {
        accessToken: 'fixture',
        fetch: async (_, init) => {
          const { inspectionUrl: url } = JSON.parse(init.body)
          if (!url) {
            traffic++
            return Response.json({
              rows: pages.map(({ match }) => ({
                keys: [new URL(match, site).href],
                clicks: 1,
                impressions: 10,
                ctr: 0.1,
                position: 3,
              })),
            })
          }
          inspections.push(url)
          const changes = override(
            Number(new URL(url).pathname.split('/').at(-1)),
          )
          if (changes === 429)
            return new Response('private-provider-response', { status: 429 })
          return Response.json({
            inspectionResult: {
              indexStatusResult: {
                verdict: 'PASS',
                coverageState: 'Indexed',
                googleCanonical: url,
                userCanonical: url,
                lastCrawlTime: day(n).toISOString(),
                ...changes,
              },
            },
          })
        },
      },
    }
    const reports = []
    const scheduled = await runScheduledJob(
      project,
      'daily',
      ctx,
      async (id, params, context) => {
        const report = await runReport(id, params, context)
        reports.push(report)
        return report
      },
    )
    assert.deepEqual(
      reports.map((r) => r.id),
      ['issues.sync'],
    )
    const data = reports[0].data
    assert.doesNotMatch(
      JSON.stringify(scheduled),
      /catalog\.example|private-provider-response|private-token/,
    )
    return {
      scheduled,
      inspections,
      traffic,
      watch: data.canonicalWatch,
      issues: data.alerts,
    }
  }
  const list = async (params = {}) =>
    (await runReport('issues.list', { project, ...params }, offline())).data
  return { daily, property, list }
}

test('daily canonical reviews span both batches without converting passing pages into index losses or repeating notifications', async (t) => {
  const { daily, list } = await setup(t, 200)
  const urls = Array.from({ length: 200 }, (_, i) => product(i))
  const first = await daily(1)
  assert.deepEqual(first.inspections, urls)
  assert.equal(first.traffic, 0)
  assert.equal(first.watch.baselines, 200)
  assert.equal(first.watch.compared, 0)
  assert.deepEqual(first.scheduled.alerts, [])

  const losses = [0, 44, 75, 168, 198]
  const moves = [1, 99, 100, 132, 199]
  const change = (i) =>
    losses.includes(i)
      ? {
          verdict: 'NEUTRAL',
          coverageState: 'Alternate page',
          googleCanonical: replacement(i),
        }
      : moves.includes(i)
        ? { googleCanonical: replacement(i) }
        : {}
  const second = await daily(2, change)
  assert.equal(second.scheduled.status, 'complete')
  assert.deepEqual(second.inspections, urls)
  const { reviews } = second.watch
  assert.equal(reviews.length, moves.length)
  assert.equal(new Set(reviews.map((r) => r.id)).size, moves.length)
  assert.equal(second.scheduled.alerts.length, losses.length + moves.length)
  for (const i of moves) {
    const review = reviews.find((r) => r.url === product(i))
    assert.ok(review)
    assert.equal(review.before, product(i))
    assert.equal(review.after, replacement(i))
    assert.ok(
      second.scheduled.alerts.some((line) =>
        line.startsWith(`Canonical review ${review.id}`),
      ),
    )
  }
  const { issues } = await list()
  assert.equal(issues.length, losses.length)
  assert.deepEqual(
    new Set(issues.flatMap((i) => i.urls)),
    new Set(losses.map(product)),
  )
  assert.equal(second.issues.length, losses.length)
  for (const alert of second.issues) {
    assert.equal(alert.type, 'new-error')
    assert.equal(alert.code, 'not-indexed')
    assert.ok(issues.some((i) => i.id === alert.id))
  }
  const repeated = await daily(3, change)
  assert.deepEqual(repeated.inspections, urls)
  assert.deepEqual(repeated.watch.reviews, [])
  assert.deepEqual(repeated.scheduled.alerts, [])
  const saved = await list({ canonicalReviews: true })
  assert.equal(saved.reviews.length, moves.length)
  assert.deepEqual(
    new Set(saved.reviews.map((r) => r.id)),
    new Set(reviews.map((r) => r.id)),
  )
})

test('daily canonical review retains the last usable selection through missing, malformed and stale replies and hides URL parameters', async (t) => {
  const { daily, list } = await setup(t)
  const before = `${product(0)}?tracking=private-token`
  const after = `${replacement(0)}?account=private-token`
  const first = await daily(3, () => ({ googleCanonical: before }))
  assert.equal(first.watch.baselines, 1)
  const missing = await daily(4, () => ({ googleCanonical: '' }))
  assert.equal(missing.watch.missing, 1)
  assert.deepEqual(missing.watch.reviews, [])
  const stale = await daily(5, () => ({
    googleCanonical: after,
    lastCrawlTime: day(2).toISOString(),
  }))
  assert.equal(stale.watch.stale, 1)
  assert.deepEqual(stale.watch.reviews, [])
  for (const row of [
    { googleCanonical: 'https://private-token@catalog.example/secret' },
    { googleCanonical: 'invalid' },
    { googleCanonical: after, lastCrawlTime: '2026-02-30T12:00:00Z' },
    { googleCanonical: after, lastCrawlTime: '' },
  ]) {
    const skipped = await daily(6, () => row)
    assert.deepEqual(skipped.watch.reviews, [])
    assert.deepEqual(skipped.scheduled.alerts, [])
  }
  const changed = await daily(7, () => ({ googleCanonical: after }))
  assert.equal(changed.traffic, 0)
  assert.equal(changed.watch.compared, 1)
  assert.equal(changed.watch.reviews.length, 1)
  assert.deepEqual(changed.issues, [])
  const history = await list({ canonicalReviews: true })
  assert.equal(history.reviews.length, 1)
  assert.equal(history.reviews[0].id, changed.watch.reviews[0].id)
  assert.doesNotMatch(
    JSON.stringify([history, changed.watch]),
    /tracking=|account=|private-token/,
  )
  assert.equal((await list()).total, 0)
})

test('a quota interruption preserves unattempted baselines, and a different Search Console property starts its own comparison', async (t) => {
  const { daily, property } = await setup(t, 101)
  await daily(1)
  const partial = await daily(2, (i) =>
    i === 1 ? 429 : { googleCanonical: replacement(i) },
  )
  assert.equal(partial.scheduled.status, 'partial')
  assert.deepEqual(partial.inspections, [product(0), product(1)])
  assert.deepEqual(
    partial.watch.reviews.map((r) => r.url),
    [product(0)],
  )
  const next = await daily(3, (i) =>
    [0, 100].includes(i) ? { googleCanonical: replacement(i) } : {},
  )
  assert.deepEqual(
    next.watch.reviews.map((r) => r.url),
    [product(100)],
  )
  assert.equal(next.watch.reviews[0].before, product(100))
  await property('sc-domain:catalog.example')
  const baseline = await daily(4)
  assert.equal(baseline.watch.baselines, 101)
  assert.deepEqual(baseline.scheduled.alerts, [])
})

test('a changed query is distinguishable without disclosing its value and a fragment alone is ignored', async (t) => {
  const { daily, list } = await setup(t)
  const selection = (n, token, fragment) =>
    daily(n, () => ({
      googleCanonical: `${product(0)}?token=${token}#${fragment}`,
    }))
  await selection(1, 'sensitive-one', 'sensitive-start')
  const fragment = await selection(2, 'sensitive-one', 'sensitive-other')
  assert.equal(fragment.watch.compared, 1)
  assert.deepEqual(fragment.scheduled.alerts, [])
  const changed = await selection(3, 'sensitive-two', 'sensitive-other')
  assert.equal(changed.watch.reviews.length, 1)
  const [review] = changed.watch.reviews
  assert.equal(review.before, product(0))
  assert.equal(review.after, product(0))
  assert.equal(review.hiddenDifference, true)
  assert.equal(review.previousCrawl, day(2).toISOString())
  assert.equal(review.currentCrawl, day(3).toISOString())
  const history = await list({ canonicalReviews: true })
  assert.doesNotMatch(
    JSON.stringify([changed.watch, history]),
    /sensitive-|token=/,
  )
  assert.deepEqual(
    (await selection(4, 'sensitive-two', 'sensitive-end')).scheduled.alerts,
    [],
  )
})

test('the first indexed observation following a known loss starts a new comparison', async (t) => {
  const { daily } = await setup(t)
  await daily(1)
  const loss = await daily(2, () => ({
    verdict: 'FAIL',
    coverageState: 'Excluded',
    googleCanonical: replacement(0),
  }))
  assert.equal(loss.issues.length, 1)
  assert.deepEqual(loss.watch.reviews, [])
  const recovery = await daily(3, () => ({ googleCanonical: replacement(0) }))
  assert.equal(recovery.watch.baselines, 1)
  assert.deepEqual(recovery.watch.reviews, [])
  const subsequent = await daily(4)
  assert.equal(subsequent.watch.reviews.length, 1)
  assert.equal(subsequent.watch.reviews[0].before, replacement(0))
  assert.equal(subsequent.watch.reviews[0].after, product(0))
})

test('a future crawl and a contradictory same-time verdict cannot open an issue or clear the comparison', async (t) => {
  const { daily, list } = await setup(t)
  await daily(1)
  for (const n of [1, 9]) {
    const r = await daily(2, () => ({
      verdict: 'NEUTRAL',
      lastCrawlTime: day(n).toISOString(),
    }))
    assert.equal(r.watch.stale, 1)
    assert.equal(r.scheduled.status, 'partial')
    assert.deepEqual(r.scheduled.alerts, [])
  }
  assert.equal((await list()).total, 0)
  const changed = await daily(4, () => ({ googleCanonical: replacement(0) }))
  assert.equal(changed.watch.reviews[0].previousCrawl, day(1).toISOString())
})

test('a busy project bounds local review history, reports expired rows and retains the newest 500', async (t) => {
  const { daily, list } = await setup(t, 200)
  await daily(1)
  for (const n of [2, 3, 4]) {
    const r = await daily(n, (i) => ({
      googleCanonical: `${replacement(i)}/${n}`,
    }))
    assert.equal(r.watch.reviews.length, 200)
  }
  const history = await list({ canonicalReviews: true, limit: 500 })
  assert.equal(history.total, 500)
  assert.equal(history.expired, 100)
  assert.equal(history.reviews[0].currentCrawl, day(4).toISOString())
  assert.equal(history.reviews.at(-1).currentCrawl, day(2).toISOString())
  assert.equal(new Set(history.reviews.map((r) => r.id)).size, 500)
  assert.equal((await list()).total, 0)
})
