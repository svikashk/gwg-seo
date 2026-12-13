// Run from a built checkout with node scripts/benchmark/fix-loop.mjs.
// Every page, deployment and search observation is fictional.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore, runReport, runScheduledJob } from '../../dist/index.js'
import { Network } from '../../dist/network.js'

const project = 'classes'
const site = 'https://workshops.example/'
const fixes = [
  ['pottery', 'titles', 15, 24],
  ['printing', 'descriptions', 16, 16],
  ['drawing', 'canonical', 17, 12],
  ['weaving', 'h1', 18, 10],
  ['quilting', 'lang', 20, 5],
].map(([course, defect, prior, after]) => ({
  url: site + course,
  code: `audit-${defect}`,
  prior,
  after,
}))
const controlUrls = [`${site}painting`, `${site}binding`]
const urls = [site, ...fixes.map((f) => f.url), ...controlUrls]
const shipped = '2026-08-01'
const day = (offset) =>
  new Date(Date.parse(shipped) + offset * 86400000).toISOString().slice(0, 10)
const offset = (date) => (Date.parse(date) - Date.parse(shipped)) / 86400000
const open = new Set(fixes.map((f) => f.code))
const dates = [7, 28, 56, 90]
let omitControl = false
let outbound = 0
let unknownRequests = 0
const block = async () => {
  outbound++
  throw Error('External requests disabled')
}

function page(url) {
  const finding = fixes.find((f) => f.url === url)?.code
  const missing = (code) => finding === code && open.has(code)
  const name = url.slice(site.length) || 'all classes'
  const title = `Book a workshop in ${name}`
  const words = Array.from({ length: 160 }, (_, i) => name + i).join(' ')
  const links =
    url === site
      ? urls
          .slice(1)
          .map((u) => `<a href="${u}">Class</a>`)
          .join('')
      : ''
  return `<!doctype html><html ${missing('audit-lang') ? '' : 'lang="en"'}><head>
  <title>${missing('audit-titles') ? 'Class' : title}</title>
  ${missing('audit-descriptions') ? '' : `<meta name="description" content="Choose your ${name} workshop time, review class materials and reserve a seat online.">`}
  ${missing('audit-canonical') ? '' : `<link rel="canonical" href="${url}">`}
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"${url === site ? 'Organization' : 'WebPage'}","name":"${name}"}</script>
  </head><body>${missing('audit-h1') ? '' : `<h1>${title}</h1>`}<p>${words}</p>${links}</body></html>`
}

async function http(url) {
  let type = 'text/html',
    body
  if (url === `${site}robots.txt`) {
    type = 'text/plain'
    body = `User-agent: *\nAllow: /\nSitemap: ${site}sitemap.xml`
  } else if (url === `${site}sitemap.xml`) {
    type = 'application/xml'
    body = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`
  } else if (urls.includes(url)) body = page(url)
  else {
    unknownRequests++
    throw Error('Unexpected page')
  }
  return {
    url,
    status: 200,
    headers: { 'content-type': type },
    body,
    bytes: Buffer.byteLength(body),
    redirects: [],
  }
}

// One daily series underlies the baseline, decay, yearly and outcome windows.
// The previous 28-day period was stronger. Each repaired page averaged ten
// clicks in the 28 days that ended three days before shipment. Day zero is
// intentionally extreme to expose an accidentally included deployment day.
function clicks(url, n) {
  const f = fixes.find((f) => f.url === url)
  if (f) {
    if (n === 0) return 99
    if (n > 0) return f.after
    if (n >= -58 && n <= -31) return f.prior
  }
  if (n > 0 && controlUrls.includes(url))
    return url === controlUrls[0] ? 11 : 13
  return 10
}
async function google(url, init) {
  const { startDate, endDate, dimensions, startRow, rowLimit } = JSON.parse(
    init.body,
  )
  if (
    !String(url).endsWith('/searchAnalytics/query') ||
    !['date', 'page', 'query,page'].includes(dimensions.join(','))
  ) {
    unknownRequests++
    throw Error('Unexpected provider call')
  }
  const start = offset(startDate),
    end = offset(endDate)
  const allDays = Array.from({ length: end - start + 1 }, (_, i) => start + i)
  const row = (keys, count, impressions) => ({
    keys,
    clicks: count,
    impressions,
    ctr: count / impressions,
    position: 3,
  })
  const rows =
    dimensions[0] === 'date'
      ? allDays.map((n) =>
          row(
            [day(n)],
            urls.reduce((sum, u) => sum + clicks(u, n), 0),
            100 * urls.length,
          ),
        )
      : urls
          .filter(
            (url) => !(omitControl && start === 1 && url === controlUrls[0]),
          )
          .map((u) =>
            row(
              dimensions.map((d) =>
                d === 'page' ? u : `classes ${u.slice(site.length)}`,
              ),
              allDays.reduce((sum, n) => sum + clicks(u, n), 0),
              100 * allDays.length,
            ),
          )
  return Response.json({ rows: rows.slice(startRow, startRow + rowLimit) })
}

async function exercise(store) {
  await store.putProject({ name: project, url: site, searchConsoleSite: site })
  const ctx = (n) => ({
    store,
    now: new Date(`${day(n)}T12:00:00Z`),
    env: {},
    fetch: block,
    google: { accessToken: 'fictional', fetch: google },
  })
  const report = async (id, params = {}, n = 0) =>
    (await runReport(id, { project, ...params }, ctx(n))).data
  await report('project.profile', {
    action: 'set',
    goals: ['Workshop bookings'],
  })
  const baseline = await report('project.baseline')
  assert.equal(baseline.saved, true)
  assert.equal(baseline.baseline.search.totals.clicks, 8 * 28 * 10)
  const decay = (await runReport('search.decay', { site }, ctx(0))).data
  assert.equal(decay.total, 5)
  for (const f of fixes) {
    const row = decay.rows.find((r) => r.page === f.url)
    assert.deepEqual([row.before.clicks, row.after.clicks], [28 * f.prior, 280])
  }
  await report('issues.sync')
  const { issues } = await report('issues.list')
  const controlPages = controlUrls.map(page)
  const tracked = []
  for (const f of fixes) {
    assert.ok(
      issues.some((i) => i.code === 'fix-decay' && i.urls.includes(f.url)),
    )
    const issue = issues.find((i) => i.code === f.code)
    assert.deepEqual(issue.urls, [f.url])
    const { id } = issue
    await report('issues.update', { id, action: 'accept' })
    // Simulate changing only this page's HTML. No production writes.
    const original = page(f.url)
    open.delete(f.code)
    assert.notEqual(page(f.url), original)
    const result = await report('issues.update', {
      id,
      action: 'ship',
      date: shipped,
      note: `Fictional ${f.code} repair`,
      controlUrls,
    })
    assert.equal(result.issue.status, 'shipped')
    assert.deepEqual(
      result.checkpoints.map((c) => c.availableFrom),
      dates.map((n) => day(n + 3)),
    )
    tracked.push({ ...f, id })
  }
  const ledger = () =>
    Promise.all(tracked.map((f) => store.read(`issue-${project}-${f.id}`)))
  const weekly = async (n) => {
    const reports = {}
    const job = await runScheduledJob(
      project,
      'weekly',
      ctx(n),
      async (id, params, context) => {
        const result = await runReport(id, params, context)
        reports[id] = result.data
        return result
      },
    )
    assert.deepEqual(
      job.steps.map((s) => s.report),
      ['issues.sync', 'issues.outcomes', 'reporting.progress'],
    )
    assert.ok(
      job.steps.every((s) => ['partial', 'complete'].includes(s.status)),
      JSON.stringify(job.steps),
    )
    assert.ok(
      reports['issues.sync'].sources.every((s) =>
        ['partial', 'complete'].includes(s.status),
      ),
    )
    const progress = reports['reporting.progress']
    assert.equal(progress.webhook, null)
    assert.equal(progress.baseline.kind, 'search')
    const fresh = reports['issues.outcomes'].issues.flatMap(
      (i) => i.newCheckpoints,
    )
    return { fresh, progress, job }
  }

  let withheldCount = 0
  const windows = []
  for (const [i, n] of dates.entries()) {
    const early = await report('issues.outcomes', { record: false }, n + 2)
    assert.equal(early.issues.length, 5)
    assert.ok(
      early.issues.every(
        (issue) =>
          !issue.newCheckpoints.length &&
          issue.nextCheckpoint.availableFrom === day(n + 3),
      ),
    )
    if (n === 7) {
      // Drop one fixture row in a disposable preview. Control totals cannot use
      // only the surviving URL. Neither this failure nor the preview is saved.
      omitControl = true
      const preview = await report('issues.outcomes', { record: false }, 10)
      omitControl = false
      const withheld = preview.issues.flatMap((i) => i.newCheckpoints)
      withheldCount = withheld.length
      assert.equal(withheld.length, 5)
      for (const cp of withheld) {
        assert.equal(cp.search.control.status, 'unavailable')
        assert.equal(cp.search.control.differencePts, null)
        assert.equal(cp.search.control.retry, true)
        assert.ok(Number.isFinite(cp.search.changePct))
      }
      assert.ok((await ledger()).every((i) => !i.checkpoints.length))
    }
    const { fresh, progress } = await weekly(n + 3)
    assert.equal(fresh.length, 5)
    assert.equal(progress.outcomes.length, 5)
    assert.ok(
      progress.outcomes.every(
        (cp) =>
          cp.control.status === 'available' && cp.control.changePct === 20,
      ),
    )
    assert.deepEqual(
      new Set(progress.outcomes.map((o) => o.id)),
      new Set(tracked.map((f) => f.id)),
    )
    assert.equal(progress.activity.verified, i === 0 ? 5 : 0)
    const saved = await ledger()
    const observations = saved.map((issue, index) => {
      const f = tracked[index]
      assert.equal(issue.status, 'verified')
      assert.deepEqual(
        issue.checkpoints.map((cp) => cp.day),
        dates.slice(0, i + 1),
      )
      const cp = issue.checkpoints.at(-1)
      assert.equal(cp.deployment.status, 'deployed')
      assert.ok(!cp.retry)
      const { search } = cp
      assert.deepEqual(
        [
          search.before.startDate,
          search.before.endDate,
          search.after.startDate,
          search.after.endDate,
        ],
        [day(-n), day(-1), day(1), day(n)],
      )
      assert.equal(search.metric, 'clicks')
      // Derive the expectation independently of the provider's daily loop.
      const before = 10 * n + Math.min(28, Math.max(0, n - 30)) * (f.prior - 10)
      const after = n * f.after
      const raw = Math.round(((after - before) / before) * 1000) / 10
      assert.equal(search.beforeTotals.clicks, before)
      assert.equal(search.afterTotals.clicks, after)
      assert.equal(search.changePct, raw)
      assert.equal(search.yearOverYear.lastYearChangePct, 0)
      const control = search.control
      assert.equal(control.status, 'available')
      assert.deepEqual(
        [
          control.beforeTotals.clicks,
          control.afterTotals.clicks,
          control.changePct,
        ],
        [20 * n, 24 * n, 20],
      )
      const diff = Math.round((raw - 20) * 10) / 10
      assert.equal(control.differencePts, diff)
      assert.equal(
        control.verdict,
        diff >= 15 ? 'improved' : diff <= -15 ? 'worse' : 'no clear change',
      )
      return {
        issue: issue.code,
        before: search.beforeTotals.clicks,
        after: search.afterTotals.clicks,
        changePct: search.changePct,
        differencePts: control.differencePts,
        verdict: control.verdict,
      }
    })
    // Every family should learn from the most recent verified window only.
    const next = await report('issues.next', {}, n + 3)
    assert.equal(next.pastOutcomes, 5)
    const outcomes = Object.values(next.calibration)
    const trainingCounts = ['improved', 'noChange', 'worse'].map((key) =>
      outcomes.reduce((sum, item) => sum + item[key], 0),
    )
    assert.deepEqual(
      trainingCounts,
      ['improved', 'no clear change', 'worse'].map(
        (v) => observations.filter((o) => o.verdict === v).length,
      ),
    )
    const repeat = await weekly(n + 3)
    assert.equal(repeat.fresh.length, 0)
    assert.deepEqual(
      (await ledger()).map((r) => r.checkpoints),
      saved.map((r) => r.checkpoints),
    )
    assert.deepEqual(controlUrls.map(page), controlPages)
    const { control } = fresh[0].search
    windows.push({
      day: n,
      checked: day(n + 3),
      verified: fresh.filter((cp) => cp.deployment.status === 'deployed')
        .length,
      weeklyOutcomes: progress.outcomes.length,
      duplicatesOnReplay: repeat.fresh.length,
      learnedIssues: next.pastOutcomes,
      controlBefore: control.beforeTotals.clicks,
      controlAfter: control.afterTotals.clicks,
      controlChangePct: control.changePct,
      observations,
    })
  }
  open.add('audit-h1')
  const regression = await weekly(100)
  const regressed = (await ledger()).filter((i) => i.status === 'regressed')
  assert.equal(regressed.length, 1)
  assert.equal(regressed[0].code, 'audit-h1')
  assert.equal(regression.progress.activity.regressed, 1)
  assert.ok(regression.job.alerts.some((a) => a.includes(regressed[0].id)))
  const afterRegression = await report('issues.next', { alternates: 10 }, 100)
  assert.equal(afterRegression.pastOutcomes, 4)
  assert.ok(
    [afterRegression.today, ...afterRegression.alternates].some(
      (i) => i?.id === regressed[0].id,
    ),
  )
  assert.equal(outbound, 0)
  assert.equal(unknownRequests, 0)
  return {
    scope:
      'Synthetic HTML and Search Console responses. The real scheduler ran with a simulated clock and temporary ledger. No live deployment, elapsed observations or causal effect was measured.',
    outboundRequests: outbound,
    shipped,
    baselineClicks: baseline.baseline.search.totals.clicks,
    decliningPages: decay.total,
    repairs: tracked.length,
    controlPages: controlUrls.length,
    withheldInMissingRowPreview: withheldCount,
    comparison:
      'All repairs share the same unchanged pages. Their pooled clicks rose 20%. Differences are percentage points, not independent replications.',
    windows,
    regression: regressed[0].code,
    learnedAfterRegression: afterRegression.pastOutcomes,
  }
}
const dir = await mkdtemp(join(tmpdir(), 'gwg-fix-loop-'))
const oldFetch = globalThis.fetch
const oldGet = Network.prototype.get
const oldNow = Date.now
let simulatedTime = Date.parse(shipped)
try {
  globalThis.fetch = block
  Network.prototype.get = http
  // In this isolated offline process, advance the fixture clock between
  // reads so crawler pacing does not add real-time waits to each audit.
  Date.now = () => {
    simulatedTime += 250
    return simulatedTime
  }
  console.log(JSON.stringify(await exercise(new LocalStore(dir)), null, 2))
} finally {
  Date.now = oldNow
  Network.prototype.get = oldGet
  globalThis.fetch = oldFetch
  await rm(dir, { recursive: true, force: true })
}
