// node scripts/benchmark/technical-loop.mjs from a built GWG checkout.
// The catalog and timeline are fictional. The reports, local store and
// in-process weekly runner are the same implementations used by the CLI.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore, runReport, runScheduledJob } from '../../dist/index.js'
import { Network } from '../../dist/network.js'

const project = 'catalog'
const site = 'https://store.example/'
const pages = ['', 'fr/', 'fr-ca/', 'blue/', 'navy/']
const ship = '2026-07-01'
const at = (day, hour = 12) =>
  new Date(Date.parse(ship) + day * 86400000 + hour * 3600000)
const dates = [7, 28, 56, 90]
const labels = [
  'French return',
  'Canadian French return',
  'Blue canonical',
  'Navy canonical',
]
let phase = 'original'
let fixtureReads = 0
let rejectedRequests = 0
async function deny() {
  rejectedRequests++
  throw Error('Unexpected request in the offline benchmark')
}

function html(path) {
  const broken = ['original', 'regression', 'continued'].includes(phase)
  const canonical =
    broken && path === 'blue/'
      ? 'navy/'
      : broken && path === 'navy/'
        ? 'blue/'
        : path
  const variants =
    path === ''
      ? {
          en: '',
          fr: 'fr/',
          ...(phase === 'regression' ? {} : { 'fr-CA': 'fr-ca/' }),
          'x-default': '',
        }
      : path === 'fr/'
        ? { fr: path }
        : path === 'fr-ca/'
          ? { 'fr-CA': path }
          : {}
  const declarations = Object.entries(variants)
    .map(
      ([lang, target]) =>
        `<link rel="alternate" hreflang="${lang}" href="${site}${target}">`,
    )
    .join('')
  const nav =
    path === ''
      ? pages
          .slice(1)
          .map((p) => `<a href="${site}${p}">Catalog</a>`)
          .join('')
      : ''
  const name = path || 'All pottery'
  const title = `Stoneware serving dishes for sale in ${name}`
  return `<!doctype html><html lang="${path.startsWith('fr') ? 'fr' : 'en'}"><head>
    <title>${title}</title><meta name="description" content="Shop the ${name} collection of handcrafted stoneware dishes for everyday meals.">
    <link rel="canonical" href="${site}${canonical}">${declarations}
    <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":"${name}"}</script>
    </head><body><h1>${title}</h1>${nav}<p>${Array.from({ length: 165 }, (_, n) => name + n).join(' ')}</p></body></html>`
}

async function fixture(url) {
  if (!url.startsWith(site)) return deny()
  const path = url.slice(site.length)
  const headers = { 'content-type': 'text/html' }
  let body
  if (path === 'robots.txt') {
    headers['content-type'] = 'text/plain'
    body = `User-agent: *\nAllow: /\nSitemap: ${site}sitemap.xml`
  } else if (path === 'sitemap.xml') {
    headers['content-type'] = 'application/xml'
    body = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${pages.map((p) => `<url><loc>${site}${p}</loc></url>`).join('')}</urlset>`
  } else if (pages.includes(path)) {
    body = html(path)
    if (
      (path === 'fr/' && phase === 'repaired') ||
      (path === 'fr-ca/' && phase !== 'original')
    )
      headers.link = `<${site}>; rel="alternate"; hreflang="en"`
  } else return deny()
  fixtureReads++
  const bytes = Buffer.byteLength(body)
  this.requests++
  this.bytes += bytes
  return { url, status: 200, headers, body, bytes, redirects: [] }
}

async function exercise(store) {
  const context = (day) => ({ store, now: at(day), env: {}, fetch: deny })
  const ledger = async (id, params, day) =>
    (await runReport(id, { project, ...params }, context(day))).data
  await store.putProject({ name: project, url: site })
  async function capture(day, version) {
    phase = version
    const { data } = await runReport(
      'site.crawl-large',
      { url: site, requestsPerSecond: 50, seedSitemaps: false },
      context(day),
    )
    assert.equal(data.status, 'complete')
    assert.equal(data.totals.records, pages.length)
    // Only the two capture times change. Every page, edge and declaration
    // was produced by the crawler and is reread by the verification reports.
    for (const [name, key, hour] of [
      ['meta', 'createdAt', 8],
      ['state', 'updatedAt', 9],
    ]) {
      const path = join(data.directory, `${name}.json`)
      const obj = JSON.parse(await readFile(path, 'utf8'))
      obj[key] = at(day, hour).toISOString()
      await writeFile(path, JSON.stringify(obj))
    }
    return data.crawlId
  }
  const first = await capture(-2, 'original')
  const snapshots = []
  for (const id of ['site.hreflang', 'site.canonicals']) {
    const report = await runReport(
      id,
      {
        crawlId: first,
        problemsOnly: true,
        ...(id === 'site.hreflang' ? { returnStatus: 'missing' } : {}),
      },
      context(-1),
    )
    assert.equal(report.data.nextOffset, null)
    if (id === 'site.hreflang')
      assert.equal(report.data.returnCounts.missing, 2)
    else assert.equal(report.data.counts.loop, 2)
    const key = `snapshot-${id.slice(5)}`
    report.generatedAt = at(-1, 10).toISOString()
    await store.write(key, report)
    snapshots.push(key)
  }
  const initialReads = fixtureReads
  const sync = () => ledger('issues.sync', { sources: [], snapshots }, -1)
  const initial = await sync()
  assert.deepEqual((await sync()).changes.opened, [])
  const { issues } = await ledger('issues.list', {}, -1)
  const tracked = [
    ...['fr', 'fr-ca'].map((lang) =>
      issues.find(
        (i) =>
          i.code === 'hreflang-no-return' && i.alternate?.language === lang,
      ),
    ),
    ...['blue/', 'navy/'].map((path) =>
      issues.find((i) => i.code === 'canonical-loop' && i.url === site + path),
    ),
  ]
  assert.ok(tracked.every((i) => i && initial.changes.opened.includes(i.id)))
  assert.equal(new Set(tracked.map((i) => i.id)).size, 4)
  for (const i of tracked) {
    assert.equal((i.alternate ?? i.canonicalCheck).crawlId, first)
    await ledger('issues.update', { id: i.id, action: 'accept' }, 0)
    const shipment = await ledger(
      'issues.update',
      {
        id: i.id,
        action: 'ship',
        date: ship,
        note: 'Fictional technical repair',
      },
      0,
    )
    assert.equal(shipment.issue.status, 'shipped')
  }
  assert.equal(fixtureReads, initialReads)

  const windows = []
  let verificationReads = 0
  const done = 'deployed',
    failed = 'fix-not-deployed',
    pending = 'not-checked'
  async function weekly(day, crawlId, expected, expectedStatuses) {
    const outputs = {}
    const run = await runScheduledJob(
      project,
      'weekly',
      context(day),
      async (id, params, ctx) => {
        const before = fixtureReads
        const report = await runReport(id, params, ctx)
        if (id === 'issues.outcomes') verificationReads += fixtureReads - before
        outputs[id] = report.data
        return report
      },
    )
    assert.deepEqual(
      run.steps.map((step) => step.report),
      ['issues.sync', 'issues.outcomes', 'reporting.progress'],
    )
    assert.ok(
      run.steps.every((s) => ['partial', 'complete'].includes(s.status)),
      JSON.stringify(run.steps),
    )
    assert.equal(outputs['reporting.progress'].webhook, null)
    const checks = outputs['issues.outcomes'].issues
    assert.equal(checks.length, 4)
    const verdicts = []
    for (const [k, i] of tracked.entries()) {
      const row = checks.find((x) => x.id === i.id)
      assert.equal(row.status, expectedStatuses[k])
      assert.deepEqual(
        row.newCheckpoints.map((cp) => [cp.day, cp.deployment.status]),
        expected[k],
      )
      for (const cp of row.newCheckpoints) {
        assert.equal(cp.deployment.crawlId, crawlId)
        assert.equal(!!cp.retry, cp.deployment.status === pending)
        assert.equal(cp.search, undefined)
        if (cp.deployment.status === failed)
          assert.ok(run.alerts.some((alert) => alert.includes(i.id)))
      }
      verdicts.push({
        check: labels[k],
        status: row.status,
        observations: row.newCheckpoints.map((cp) => ({
          day: cp.day,
          deployment: cp.deployment.status,
          retry: !!cp.retry,
        })),
      })
    }
    const { verified, regressed } = outputs['reporting.progress'].activity
    assert.equal(regressed, day === 59 ? 3 : 0)
    assert.equal(verified, day === 11 ? 4 : 0)
    windows.push({ jobDay: day, verified, regressed, verdicts })
  }
  // First run has only the pre-shipment capture. A new capture permits a
  // retry without changing the deployment date or losing any tracked pair.
  await weekly(
    10,
    first,
    tracked.map(() => [[7, pending]]),
    tracked.map(() => 'shipped'),
  )
  await weekly(
    11,
    await capture(11, 'repaired'),
    tracked.map(() => [[7, done]]),
    tracked.map(() => 'verified'),
  )
  await weekly(
    31,
    await capture(30, 'repaired'),
    tracked.map(() => [[28, done]]),
    tracked.map(() => 'verified'),
  )
  // A templating fault brings back the canonical cycle and missing French
  // return. The Canadian URL still exists but its source declaration vanishes.
  const states = ['regressed', 'verified', 'regressed', 'regressed']
  await weekly(
    59,
    await capture(58, 'regression'),
    tracked.map((_, i) => [[56, i === 1 ? pending : failed]]),
    states,
  )
  // Keep the known defects and restore the Canadian pair. The late capture
  // supplies one observation at day 92, not a historical reading at day 56.
  await weekly(
    93,
    await capture(92, 'continued'),
    tracked.map((_, i) =>
      i === 1
        ? [
            [56, done],
            [90, done],
          ]
        : [[90, failed]],
    ),
    states,
  )
  for (const [k, i] of tracked.entries()) {
    const saved = await store.read(`issue-${project}-${i.id}`)
    assert.deepEqual(
      saved.checkpoints.map((cp) => cp.day),
      dates,
    )
    assert.equal(saved.status, states[k])
    assert.equal(
      saved.checkpoints[2].computedAt,
      at(k === 1 ? 93 : 59).toISOString(),
    )
    assert.equal(
      saved.checkpoints[2].deployment.crawlCompletedAt,
      at(k === 1 ? 92 : 58, 9).toISOString(),
    )
  }
  assert.equal(verificationReads, 0)
  assert.equal(rejectedRequests, 0)
  return {
    fixture:
      'Five fictional catalog pages and a simulated clock. No live deployment, search, revenue or causal measurement.',
    ship,
    tracked: tracked.length,
    weeklyRuns: windows.length,
    storedCheckpoints: tracked.length * dates.length,
    verificationRequests: verificationReads,
    unexpectedRequests: rejectedRequests,
    limits:
      'The day 56 Canadian French retry uses the same day 92 capture as the day 90 check. These observations are not independent.',
    windows,
  }
}

const root = await mkdtemp(join(tmpdir(), 'gwg-technical-loop-'))
const old = {
  get: Network.prototype.get,
  single: Network.prototype.single,
  fetch: globalThis.fetch,
  now: Date.now,
}
let clock = +at(-3)
try {
  globalThis.fetch = deny
  Network.prototype.get = fixture
  Network.prototype.single = fixture
  Date.now = () => {
    clock += 250
    return clock
  }
  console.log(JSON.stringify(await exercise(new LocalStore(root)), null, 2))
} finally {
  Network.prototype.get = old.get
  Network.prototype.single = old.single
  globalThis.fetch = old.fetch
  Date.now = old.now
  await rm(root, { recursive: true, force: true })
}
