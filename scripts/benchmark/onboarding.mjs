// Run from a built checkout with node scripts/benchmark/onboarding.mjs.
// All account data, inputs, dates, provider responses and HTML are fictional.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  configureCheckpoints,
  configureConversions,
  discoverReports,
  LocalStore,
  Network,
  runReport,
  runScheduledJob,
} from '../../dist/index.js'

const project = 'pottery'
const origin = 'https://pottery.example'
const url = `${origin}/`
const property = '123456'
const event = 'Booking_Completed'
const label = 'Confirmed pottery booking'
const shipped = '2026-06-01'
const date = (offset) =>
  new Date(Date.parse(shipped) + offset * 86400000).toISOString().slice(0, 10)
const offset = (value) => (Date.parse(value) - Date.parse(shipped)) / 86400000
const days = [7, 28, 56, 90]
const calls = []
let deployed = false
let unexpectedRequests = 0
const reject = async () => {
  unexpectedRequests++
  throw Error('No outbound requests allowed')
}
async function page(input) {
  const title = 'Choose a pottery workshop in Chennai'
  const fixtures = {
    [`${url}robots.txt`]: [
      'text/plain',
      `User-agent: *\nAllow: /\nSitemap: ${url}sitemap.xml`,
    ],
    [`${url}sitemap.xml`]: [
      'application/xml',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>' +
        url +
        '</loc></url></urlset>',
    ],
    [url]: [
      'text/html',
      `<!doctype html><html lang="en"><head><title>${deployed ? title : 'Clay'}</title>
      <link rel="canonical" href="${url}"><meta name="description" content="Check the timetable, choose a pottery class in Chennai and book a seat at the studio.">
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Pottery"}</script></head>
      <body><h1>${title}</h1><p>${Array.from({ length: 160 }, (_, i) => `class${i}`).join(' ')}</p></body></html>`,
    ],
  }
  if (!Object.hasOwn(fixtures, input)) return reject()
  const [type, body] = fixtures[input]
  return {
    url: input,
    headers: { 'content-type': type },
    status: 200,
    body,
    bytes: Buffer.byteLength(body),
    redirects: [],
  }
}
const row = (dims, counts) => ({
  dimensionValues: dims.map((value) => ({ value })),
  metricValues: counts.map((n) => ({ value: String(n) })),
})
const exact = (fieldName, value) => ({
  filter: {
    fieldName,
    stringFilter: { matchType: 'EXACT', caseSensitive: true, value },
  },
})
// Two bookings per day via Organic Search on the edited URL before the
// change, three after. A large deployment-day spike exposes off-by-one windows.
// A second page and a paid channel must count only in their respective totals.
async function analytics(endpoint, init) {
  if (!String(endpoint).endsWith(`/properties/${property}:runReport`))
    return reject()
  const request = JSON.parse(init.body)
  const dims = request.dimensions.map((d) => d.name).join(',')
  const [range] = request.dateRanges
  calls.push({ dims, ...range })
  const start = offset(range.startDate)
  const length = offset(range.endDate) - start + 1
  const organic = Array.from({ length }, (_, i) => start + i).reduce(
    (n, d) => n + (d === 0 ? 1000 : d < 0 ? 2 : 3),
    0,
  )
  const otherPage = length * 4
  const paid = length * 5
  const total = organic + otherPage + paid
  let rows
  if (dims === 'eventName') {
    assert.equal(request.dimensionFilter, undefined)
    rows = [row(['page_view'], [100 * length, 0]), row([event], [total, total])]
  } else if (dims === 'landingPage') {
    assert.deepEqual(request.dimensionFilter, {
      andGroup: {
        expressions: [
          exact('eventName', event),
          exact('sessionDefaultChannelGroup', 'Organic Search'),
        ],
      },
    })
    assert.deepEqual(request.metrics, [{ name: 'eventCount' }])
    rows = [row(['/other'], [otherPage]), row(['/'], [organic])]
  } else {
    assert.equal(dims, 'landingPage,sessionSource,sessionDefaultChannelGroup')
    assert.deepEqual(request.dimensionFilter, exact('eventName', event))
    rows = [
      row(['/', 'google', 'Paid Search'], [paid, paid]),
      row(['/other', 'google', 'Organic Search'], [otherPage, otherPage]),
      row(['/', 'google', 'Organic Search'], [organic, organic]),
    ]
  }
  return Response.json({ rows, rowCount: rows.length })
}

async function exercise(store) {
  const ctx = (n) => ({
    store,
    now: new Date(`${date(n)}T12:00:00Z`),
    env: {},
    fetch: reject,
    google: { accessToken: 'fictional', fetch: analytics },
  })
  const run = async (id, args = {}, n = 0) =>
    (await runReport(id, { project, ...args }, ctx(n))).data
  const state = async () => {
    const d = await run('setup.status', { localOnly: true })
    return [d.setup.event, d.checkpointStatus.state]
  }
  assert.deepEqual(await store.projects(), [])
  const [selected] = discoverReports({
    query: 'GA4 analytics.conversions',
    view: 'brief',
  })
  assert.equal(selected.id, 'analytics.conversions')
  await store.putProject({ name: project, url, analyticsProperty: property })
  assert.deepEqual(await state(), ['unset', 'off'])
  assert.equal(calls.length, 0)
  const choose = async (confirm) => {
    const prompts = []
    const answers = ['2', label, confirm]
    const result = await configureConversions(
      {
        project,
        ask: async (question) => {
          prompts.push(question)
          return answers.shift()
        },
      },
      ctx(0),
    )
    assert.equal(answers.length, 0)
    assert.match(prompts[0], /1\. page_view[\s\S]*2\. Booking_Completed/)
    assert.match(prompts[1], /Repeat actions/)
    assert.ok(prompts[2].includes(label))
    assert.equal(result.eventName, event)
    assert.equal(result.totals.count, 308)
    assert.equal(result.organicOccurrences, 168)
    return result
  }
  assert.equal((await choose('n')).saved, false)
  assert.deepEqual(await state(), ['unset', 'off'])
  assert.equal((await choose('yes')).saved, true)
  assert.deepEqual(await state(), ['selected', 'off'])
  const saved = await run(selected.id, { summaryOnly: true })
  assert.equal(saved.eventName, event)
  assert.equal(saved.label, label)
  assert.deepEqual(saved.rows, [])
  const approval = async (clear, answer) =>
    configureCheckpoints(store, project, clear, async (question) => {
      assert.ok(question.includes(event) && question.includes(property))
      if (!clear) assert.ok(question.includes(origin))
      return answer
    })
  assert.equal((await approval(false, '')).saved, false)
  assert.deepEqual(await state(), ['selected', 'off'])
  assert.equal((await approval(false, 'yes')).saved, true)
  assert.deepEqual(await state(), ['selected', 'active'])
  assert.equal(calls.length, 5)
  const baseline = await run('project.baseline')
  assert.equal(baseline.saved, true)
  await run('issues.sync')
  const { today } = await run('issues.next')
  assert.equal(today.code, 'audit-titles')
  assert.deepEqual(today.urls, [url])
  const { id } = today
  await run('issues.update', { id, action: 'accept' })
  deployed = true
  const shipment = await run('issues.update', {
    id,
    action: 'ship',
    date: shipped,
    note: 'Fictional title correction',
  })
  assert.deepEqual(
    shipment.checkpoints.map((c) => c.availableFrom),
    days.map((n) => date(n + 3)),
  )
  const history = () => store.read(`issue-${project}-${id}`)
  const weekly = async (day) => {
    const reports = {}
    const job = await runScheduledJob(
      project,
      'weekly',
      ctx(day),
      async (key, input, context) => {
        const report = await runReport(key, input, context)
        reports[key] = report.data
        return report
      },
    )
    assert.deepEqual(
      job.steps.map((s) => s.report),
      ['issues.sync', 'issues.outcomes', 'reporting.progress'],
    )
    assert.ok(
      job.steps.every((s) => ['complete', 'partial'].includes(s.status)),
      JSON.stringify(job.steps),
    )
    assert.ok(!JSON.stringify(job).includes(event))
    return {
      outcomes: reports['issues.outcomes'],
      progress: reports['reporting.progress'],
    }
  }
  const windows = []
  for (const n of days) {
    const before = calls.length
    const early = await run('issues.outcomes', { record: false }, n + 2)
    assert.equal(early.conversionWindows, 0)
    assert.equal(calls.length, before)
    const { outcomes, progress } = await weekly(n + 3)
    assert.equal(outcomes.checkpointMode, 'saved')
    assert.equal(progress.checkpointStatus.state, 'active')
    assert.equal(progress.conversionGoal.startDate, date(n - 6))
    assert.equal(progress.conversionGoal.endDate, date(n))
    assert.equal(outcomes.conversionWindows, 2)
    assert.equal(outcomes.conversionUpdates.length, 1)
    assert.deepEqual(progress.conversionChecks, outcomes.conversionUpdates)
    assert.equal(progress.webhook, null)
    assert.equal(progress.conversionGoal.eventName, event)
    assert.equal(progress.conversionGoal.label, label)
    assert.equal(progress.conversionGoal.count, 84)
    assert.equal(progress.conversionGoal.limited, false)
    assert.equal(progress.baseline.kind, 'audit')
    assert.ok(progress.baseline.change > 0)
    const update = outcomes.conversionUpdates[0]
    assert.deepEqual([update.id, update.day], [id, n])
    const c = update.conversion
    assert.deepEqual(
      [c.property, c.eventName, c.singleOrigin, c.channel],
      [property, event, origin, 'Organic Search'],
    )
    assert.deepEqual(
      [
        c.before.startDate,
        c.before.endDate,
        c.after.startDate,
        c.after.endDate,
      ],
      [date(-n), date(-1), date(1), date(n)],
    )
    assert.deepEqual(
      [c.before.count, c.after.count, c.delta, c.changePct],
      [2 * n, 3 * n, n, 50],
    )
    assert.equal(calls.length, before + 3)
    const issue = await history()
    assert.equal(issue.status, 'verified')
    assert.equal(issue.checkpoints.at(-1).deployment.status, 'deployed')
    assert.deepEqual(issue.checkpoints.at(-1).conversion, c)
    assert.equal(issue.checkpoints.length, windows.length + 1)
    // Repeating the job should refresh its all-channel summary exactly once.
    // It must not fetch a completed organic window or append another checkpoint.
    const replay = await weekly(n + 3)
    assert.equal(replay.outcomes.conversionWindows, 0)
    assert.deepEqual(
      replay.progress.conversionChecks,
      progress.conversionChecks,
    )
    assert.deepEqual(replay.progress.conversionGoal, progress.conversionGoal)
    assert.equal(calls.length, before + 4)
    assert.deepEqual((await history()).checkpoints, issue.checkpoints)
    windows.push({
      days: n,
      before: c.before.count,
      after: c.after.count,
      delta: c.delta,
      weeklyAllChannels: progress.conversionGoal.count,
    })
  }
  const count = calls.length
  assert.equal((await approval(true, 'yes')).saved, true)
  assert.deepEqual(await state(), ['selected', 'off'])
  const excluded = await run('reporting.progress', {}, 93)
  assert.equal(excluded.excludedConversionChecks, 1)
  assert.equal(excluded.conversionGoal.count, 84)
  assert.equal(calls.length, count + 1)
  assert.equal(
    (
      await configureConversions(
        { project, clear: true, confirm: true },
        ctx(93),
      )
    ).saved,
    true,
  )
  assert.deepEqual(await state(), ['unset', 'off'])
  const final = await run('reporting.progress', {}, 93)
  assert.equal(final.conversionGoal, undefined)
  assert.equal(calls.length, count + 1)
  const checkpoints = (await history()).checkpoints
  assert.deepEqual(
    checkpoints.map((c) => c.day),
    days,
  )
  const organicReads = calls.filter((c) => c.dims === 'landingPage').length
  assert.equal(organicReads, 8)
  assert.equal(unexpectedRequests, 0)
  return {
    fixture:
      'Fictional pottery bookings. No Search Console data, attribution or causal claim.',
    event,
    issue: today.code,
    windows,
    retainedCheckpoints: checkpoints.length,
    organicReads,
    unexpectedRequests,
  }
}

const dir = await mkdtemp(join(tmpdir(), 'gwg-onboarding-'))
const get = Network.prototype.get
const single = Network.prototype.single
const fetch = globalThis.fetch
try {
  Network.prototype.get = page
  Network.prototype.single = reject
  globalThis.fetch = reject
  console.log(JSON.stringify(await exercise(new LocalStore(dir)), null, 2))
} finally {
  globalThis.fetch = fetch
  Network.prototype.get = get
  Network.prototype.single = single
  await rm(dir, { recursive: true, force: true })
}
