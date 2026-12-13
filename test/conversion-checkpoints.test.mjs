import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'csv-parse/sync'
import {
  briefReport,
  configureCheckpoints,
  configureConversions,
  LocalStore,
  renderReport,
  runReport,
  runScheduledJob,
} from '../dist/index.js'

const name = 'checkpoint'
const singleOrigin = 'https://shop.example'
const eventName = 'Demo_Completed'
const property = '123456'
const goal = { property, singleOrigin, eventName }
const project = {
  name,
  url: singleOrigin,
  analyticsProperty: property,
  conversionEvent: eventName,
}
const ship = '2026-03-01'
const plus = (n) =>
  new Date(Date.parse(ship) + n * 86400000).toISOString().slice(0, 10)
const id = '123456789abc'
const path = '/demo'
const row = (p, n) => ({
  dimensionValues: [{ value: p }],
  metricValues: [{ value: String(n) }],
})
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-analytics-outcome-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new LocalStore(dir)
  await store.putProject(project)
  const key = (i) => `issue-${name}-${i}`
  const get = (i = id) => store.read(key(i))
  const add = (i = id, patch = {}) =>
    store.write(key(i), {
      id: i,
      project: name,
      url: singleOrigin + path,
      urls: [singleOrigin + path],
      source: 'reporting.action-list',
      code: 'ctr-gap',
      family: 'snippet',
      status: 'shipped',
      shippedAt: ship,
      history: [],
      checkpoints: [],
      ...patch,
    })
  await add()
  const calls = []
  const options = {
    day: 10,
    reply: (dates) => ({
      rows: [
        row(path, dates.startDate < ship ? 5 : 8),
        row('/some-other-page', 1000),
      ],
    }),
  }
  const ctx = () => ({
    store,
    now: new Date(plus(options.day)),
    google: {
      accessToken: 'fixture',
      fetch: async (url, init) => {
        const body = JSON.parse(init.body)
        calls.push({ url, body })
        const result = options.reply(body.dateRanges[0], body)
        return result instanceof Response
          ? result
          : Response.json({ rowCount: result.rows?.length, ...result })
      },
    },
  })
  const run = (params = {}) =>
    runReport('issues.outcomes', { project: name, ...params }, ctx())
  const set = (outcomeGoal) =>
    runReport(
      'project.profile',
      { project: name, action: 'set', outcomeGoal },
      ctx(),
    )
  return { store, ctx, get, add, calls, options, run, set }
}
test('GA4 outcomes are opt-in and respect the confirmed property, single origin and exact event', async (t) => {
  const { run, get, set, store, calls } = await setup(t)
  await run({ record: false })
  for (const patch of [
    { eventName: 'demo_completed' },
    { property: '999' },
    { singleOrigin: 'https://other.example' },
  ]) {
    await assert.rejects(set({ ...goal, ...patch }), /confirm/i)
    const r = await run({ record: false, outcomeGoal: { ...goal, ...patch } })
    assert.match(r.coverage.reasons.join(' '), /differ from the project/)
  }
  await set(goal)
  await run({ record: false, outcomeGoal: null })
  await store.putProject({ ...project, conversionEvent: 'checkout' })
  await run({ record: false })
  await set(null)
  await store.putProject(project)
  await run({ record: false })
  assert.equal(calls.length, 0)
  assert.equal((await get()).checkpoints.length, 0)
})
test('equal before and after windows on all four due dates, coalesced across issues, read-only preview, idempotent persistence', async (t) => {
  const { set, options, run, get, calls, add } = await setup(t)
  await set(goal)
  await add('bbbbbbbbbbbb')
  options.day = 9
  assert.equal((await run()).data.conversionWindows, 0)
  options.day = 10
  const preview = await run({ record: false, format: 'csv' })
  assert.match(preview.data.rendered, /eventDelta/)
  assert.match(preview.data.rendered, /Demo_Completed/)
  assert.equal((await get()).checkpoints.length, 0)
  calls.length = 0
  for (const n of [7, 28, 56, 90]) {
    options.day = n + 3
    const { data } = await run({ format: 'markdown' })
    assert.equal(data.conversionWindows, 2)
    assert.equal(data.conversionUpdates.length, 2)
    assert.match(data.rendered, /eventsBefore/)
    const c = data.conversionUpdates[0].conversion
    assert.deepEqual(c.before, {
      startDate: plus(-n),
      endDate: plus(-1),
      count: 5,
      observedAt: new Date(plus(n + 3)).toISOString(),
    })
    assert.deepEqual(c.after, {
      startDate: plus(1),
      endDate: plus(n),
      count: 8,
      observedAt: new Date(plus(n + 3)).toISOString(),
    })
    assert.equal(c.delta, 3)
    assert.equal(c.changePct, 60)
    assert.equal((await run()).data.conversionWindows, 0)
  }
  assert.equal(calls.length, 8)
  for (const { url, body } of calls) {
    assert.match(url, /analyticsdata\.googleapis\.com.*123456:runReport$/)
    assert.deepEqual(body.dimensions, [{ name: 'landingPage' }])
    assert.deepEqual(body.metrics, [{ name: 'eventCount' }])
    assert.deepEqual(
      body.dimensionFilter.andGroup.expressions.map((e) => e.filter),
      [
        {
          fieldName: 'eventName',
          stringFilter: {
            matchType: 'EXACT',
            caseSensitive: true,
            value: eventName,
          },
        },
        {
          fieldName: 'sessionDefaultChannelGroup',
          stringFilter: {
            matchType: 'EXACT',
            caseSensitive: true,
            value: 'Organic Search',
          },
        },
      ],
    )
    assert.ok(!JSON.stringify(body).includes(path))
  }
  const issue = await get()
  assert.deepEqual(
    issue.checkpoints.map((c) => c.day),
    [7, 28, 56, 90],
  )
  assert.equal(issue.status, 'shipped')
  assert.ok(!JSON.stringify(issue).includes('/some-other-page'))
})
test('one absent page, unsafe paths, limited data and real zero baselines remain distinct', async (t) => {
  const { run, options, calls, add } = await setup(t)
  const preview = async () =>
    (await run({ outcomeGoal: goal, record: false })).data.conversionUpdates[0]
      .conversion
  for (const patch of [
    { rows: [] },
    { rows: [row(path, 3), row(path, 9)] },
    { rowCount: 5 },
    { rowCount: undefined },
    { metadata: { subjectToThresholding: true } },
    { metadata: { dataLossFromOtherRow: true } },
    { metadata: { samplingMetadatas: [{}] } },
    { rows: [row('(other)', 0)] },
    { rows: [row(path, -1)] },
  ]) {
    options.reply = (w) => ({
      rows: [row(path, 5)],
      ...(w.startDate < ship ? patch : {}),
    })
    const c = await preview()
    assert.equal(c.before.count, null)
    assert.equal(c.after.count, 5)
    assert.equal(c.delta, null)
    assert.equal(c.changePct, null)
  }
  options.reply = (w) => ({ rows: [row(path, w.startDate < ship ? 0 : 4)] })
  const zero = await preview()
  assert.equal(zero.before.count, 0)
  assert.equal(zero.delta, 4)
  assert.equal(zero.changePct, null)
  await add(id, { urls: [singleOrigin + path, `${singleOrigin}/missing`] })
  assert.equal((await preview()).after.count, null)
  calls.length = 0
  for (const url of [
    `${singleOrigin + path}?code=a`,
    `${singleOrigin}/users/42`,
    'https://other.example/demo',
    `${singleOrigin}/login`,
  ]) {
    await add(id, { urls: [url] })
    assert.equal((await preview()).after.count, null)
  }
  assert.equal(calls.length, 0)
})
test('GA4 failure can be retried separately without rechecking deployment or changing search checkpoint time', async (t) => {
  const { set, run, options, get, calls } = await setup(t)
  await run()
  assert.equal(calls.length, 0)
  const original = (await get()).checkpoints[0]
  options.day = 13
  await set(goal)
  const success = options.reply
  options.reply = (w) =>
    w.startDate < ship
      ? new Response('sensitive error payload', { status: 403 })
      : success(w)
  const first = await run()
  assert.equal(first.data.issues[0].newCheckpoints.length, 0)
  assert.equal(first.data.conversionUpdates[0].conversion.retry, true)
  assert.equal(first.data.conversionUpdates[0].conversion.after.count, 8)
  assert.doesNotMatch(JSON.stringify(first), /sensitive/)
  assert.equal((await get()).checkpoints[0].retry, undefined)
  options.reply = success
  options.day = 15
  const replay = await run()
  assert.equal(replay.data.conversionUpdates[0].conversion.delta, 3)
  assert.equal(replay.data.conversionUpdates[0].conversion.retry, false)
  const { conversion, ...unchanged } = (await get()).checkpoints[0]
  assert.deepEqual(unchanged, original)
  assert.equal(conversion.computedAt.slice(0, 10), plus(15))
  assert.equal((await run()).data.conversionUpdates.length, 0)
  assert.equal(calls.length, 3)
})
test('weekly scheduler adds organic checkpoints and keeps its logs free of page and event names', async (t) => {
  const { set, ctx, get, options } = await setup(t)
  await set(goal)
  const normal = options.reply
  options.reply = (w, b) =>
    b.dimensions.length === 1 ? normal(w) : { rows: [] }
  let progress
  const job = await runScheduledJob(
    name,
    'weekly',
    ctx(),
    async (report, input, context) => {
      if (report === 'issues.sync')
        return { data: {}, coverage: { status: 'complete' }, findings: [] }
      const r = await runReport(report, input, context)
      if (report === 'reporting.progress') progress = r.data
      return r
    },
  )
  assert.equal((await get()).checkpoints[0].conversion.delta, 3)
  assert.equal(progress.conversionChecks.length, 1)
  assert.equal(progress.conversionChecks[0].conversion.delta, 3)
  assert.doesNotMatch(JSON.stringify(job), /Demo_Completed|shop\.example/)
})
test('distinct windows are bounded and deferred work is recoverable', async (t) => {
  const { add, options, run } = await setup(t)
  for (let i = 1; i <= 3; i++)
    await add('a'.repeat(11) + i, { shippedAt: plus(-i * 2) })
  options.day = 95
  options.reply = (w) => ({ rows: [row(path, w.endDate < ship ? 5 : 8)] })
  const first = await run({ outcomeGoal: goal })
  assert.equal(first.data.conversionWindows, 24)
  assert.equal(
    first.data.conversionUpdates.filter((c) => c.conversion.retry).length,
    4,
  )
  const second = await run({ outcomeGoal: goal })
  assert.equal(second.data.conversionWindows, 8)
  assert.ok(
    second.data.conversionUpdates.every((c) => c.conversion.delta === 3),
  )
})

test('explicit missing-window refresh preserves the original observed side and completed dates', async (t) => {
  const { options, run, set, calls } = await setup(t)
  await set(goal)
  options.reply = (w) => ({ rows: w.startDate < ship ? [] : [row(path, 4)] })
  await run()
  options.day = 14
  await run()
  assert.equal(calls.length, 2)
  options.reply = () => ({ rows: [row(path, 2)] })
  const r = await run({ recheckMissingEvents: true })
  const c = r.data.conversionUpdates[0].conversion
  assert.equal(calls.length, 3)
  assert.equal(c.delta, 2)
  assert.equal(c.before.observedAt.slice(0, 10), plus(14))
  assert.equal(c.after.observedAt.slice(0, 10), plus(10))
  await run({ recheckMissingEvents: true })
  assert.equal(calls.length, 3)
})

test('checkpoint setup asks before local persistence and does not read Google', async (t) => {
  const { store } = await setup(t)
  const profile = () => store.read('profile-checkpoint')
  await assert.rejects(configureCheckpoints(store, name, false), /interactive/)
  assert.equal(
    (await configureCheckpoints(store, name, false, async () => '')).saved,
    false,
  )
  assert.equal(await profile(), undefined)
  await configureCheckpoints(store, name, false, async (q) => {
    assert.match(q, /Demo_Completed/)
    assert.match(q, /shop.example/)
    assert.match(q, /prior shipments/)
    return 'yes'
  })
  assert.deepEqual((await profile()).outcomeGoal, goal)
  await configureCheckpoints(store, name, true, async () => 'y')
  assert.equal((await profile()).outcomeGoal, null)
  assert.equal((await store.project(name)).conversionEvent, eventName)
})

test('independent organic landing checks distinguish matching, missing and disagreeing paths', async () => {
  const { verifyEventWindows } = await import(
    '../scripts/verify-event-windows.mjs'
  )
  const preview = (src, channel, n) => ({
    dimensionValues: ['/pricing', src, channel].map((value) => ({ value })),
    metricValues: [{ value: String(n) }, { value: '0' }],
  })
  for (const [organic, status] of [
    [{ rows: [row('/pricing', 6)] }, 'ok'],
    [{ rows: [row('/pricing', 8)] }, 'failed'],
    [
      { rows: [row('/pricing', 6)], metadata: { subjectToThresholding: true } },
      'incomplete',
    ],
  ]) {
    const calls = []
    const result = await verifyEventWindows(
      { eventName, property },
      {
        google: {
          accessToken: 'fixture',
          fetch: async (_url, init) => {
            const request = JSON.parse(init.body)
            calls.push(request.dateRanges[0])
            return Response.json(
              request.dimensionFilter.andGroup
                ? { rowCount: organic.rows.length, ...organic }
                : {
                    rowCount: 3,
                    rows: [
                      preview('bing', 'Organic Search', 1),
                      preview('google', 'Organic Search', 5),
                      preview('google', 'Paid Search', 3),
                    ],
                  },
            )
          },
        },
      },
    )
    assert.equal(result.status, status)
    assert.equal(calls.length, 4)
    assert.deepEqual(calls[0], calls[1])
    assert.notDeepEqual(calls[0], calls[2])
    assert.doesNotMatch(JSON.stringify(result), /pricing|Demo_Completed|123456/)
  }
})

function bothViews(options) {
  const normal = options.reply
  options.reply = (dates, body) =>
    body.dimensions.length === 1
      ? normal(dates)
      : {
          rows: [
            {
              dimensionValues: [path, 'google', 'Organic Search'].map(
                (value) => ({ value }),
              ),
              metricValues: [{ value: '12' }, { value: '10' }],
            },
          ],
        }
}

test('weekly progress excludes historical organic checks after replacement, clear and restore until fresh approval', async (t) => {
  const { set, run, get, ctx, store, options, calls } = await setup(t)
  bothViews(options)
  const progress = (format) =>
    runReport('reporting.progress', { project: name, format }, ctx())
  const choose = (args) =>
    configureConversions({ project: name, confirm: true, ...args }, ctx())
  await set(goal)
  await run()
  const original = (await get()).checkpoints[0].conversion
  assert.equal((await progress()).data.conversionChecks[0].conversion.delta, 3)
  const relabel = await choose({ eventName, label: 'Completed demo' })
  assert.equal(relabel.checkpointStatus.state, 'active')
  const preview = await configureConversions(
    { project: name, eventName: 'Order_Submitted' },
    ctx(),
  )
  assert.equal(preview.wouldPauseCheckpoints, true)
  assert.equal(preview.checkpointStatus.state, 'active')
  const prompt = []
  const change = await configureConversions(
    {
      project: name,
      eventName: 'Order_Submitted',
      ask: async (q) => {
        prompt.push(q)
        return prompt.length === 1 ? 'Checkout' : 'yes'
      },
    },
    ctx(),
  )
  assert.match(prompt.at(-1), /will pause/)
  assert.equal(change.checkpointStatus.state, 'paused')
  for (const format of ['csv', 'json']) {
    const report = await progress(format)
    assert.equal(report.data.conversionGoal.count, 12)
    assert.equal(report.data.conversionGoal.eventName, 'Order_Submitted')
    assert.equal(report.data.conversionChecks, undefined)
    assert.equal(report.data.excludedConversionChecks, 1)
    assert.match(report.data.summary, /Excluded 1 recent organic/)
    assert.doesNotMatch(
      JSON.stringify(report),
      /Demo_Completed|outcomeRevision|conversionRevision/,
    )
    const [out] = parse(renderReport(report, 'csv'), { columns: true })
    assert.deepEqual(
      [
        out.weeklyProperty,
        out.weeklyEvent,
        out.weeklyAllChannelOccurrences,
        out.includedConversionChecks,
        out.excludedConversionChecks,
        out.checkpointState,
      ],
      [property, 'Order_Submitted', '12', '0', '1', 'paused'],
    )
    for (const view of ['markdown', 'html'])
      assert.match(renderReport(report, view), /Organic checks are paused/)
    assert.match(
      JSON.stringify(briefReport(report)),
      /excludedConversionChecks/,
    )
  }
  const cleared = await choose({ clear: true })
  assert.match(cleared.nextStep, /project conversions/)
  const empty = await progress()
  assert.equal(empty.data.conversionGoal, undefined)
  assert.equal(empty.data.excludedConversionChecks, 1)
  assert.equal((await choose({ eventName })).checkpointStatus.state, 'paused')
  options.day = 31
  calls.length = 0
  const blocked = await run()
  assert.equal(blocked.data.checkpointMode, 'none')
  assert.equal(blocked.data.checkpointStatus.state, 'paused')
  assert.equal(calls.length, 0)
  assert.deepEqual((await get()).checkpoints[0].conversion, original)
  const once = await run({ outcomeGoal: goal, record: false })
  assert.equal(once.data.checkpointMode, 'one-run')
  assert.equal(once.data.checkpointStatus.state, 'paused')
  assert.equal(once.data.conversionWindows, 2)
  assert.equal((await run()).data.conversionWindows, undefined)
  const approve = await configureCheckpoints(
    store,
    name,
    false,
    async () => 'yes',
  )
  assert.equal(approve.checkpointStatus.state, 'active')
  const replay = await run()
  assert.deepEqual(
    replay.data.conversionUpdates.map((x) => x.day),
    [28],
  )
  assert.deepEqual((await get()).checkpoints[0].conversion, original)
  const recent = await runReport(
    'reporting.progress',
    { project: name, days: 30 },
    ctx(),
  )
  assert.deepEqual(
    recent.data.conversionChecks.map((c) => c.day),
    [28],
  )
  assert.equal(recent.data.excludedConversionChecks, 1)
  assert.equal((await run()).data.conversionWindows, 0)
})

test('remembered report choices preserve separate approval state in brief, CSV, Markdown and HTML', async (t) => {
  const { set, ctx, options, run, store } = await setup(t)
  bothViews(options)
  await set(goal)
  const input = { project: name, eventName: 'purchase', summaryOnly: true }
  const preview = await runReport('analytics.conversions', input, ctx())
  assert.equal(preview.data.remembered, false)
  assert.equal((await store.project(name)).conversionEvent, eventName)
  const saved = await runReport(
    'analytics.conversions',
    { ...input, remember: true },
    ctx(),
  )
  assert.equal(saved.data.checkpointStatus.state, 'paused')
  assert.equal((await run()).data.checkpointMode, 'none')
  assert.match(
    JSON.stringify(briefReport(saved)),
    /project checkpoints checkpoint/,
  )
  for (const format of ['csv', 'markdown', 'html']) {
    const text = renderReport(saved, format)
    assert.match(text, /Organic checks are paused/)
    assert.doesNotMatch(text, /Demo_Completed|shop\.example|\/demo/)
  }
})
test('scope changes suspend approvals even after returning to the original property or origin', async (t) => {
  const { set, run, store, ctx, calls } = await setup(t)
  for (const patch of [
    { url: 'https://second.example/' },
    { analyticsProperty: '999' },
  ]) {
    await set(goal)
    await store.putProject({ ...project, ...patch })
    await store.putProject(project)
    const profile = await runReport('project.profile', { project: name }, ctx())
    assert.equal(profile.data.checkpointStatus.state, 'paused')
    assert.doesNotMatch(
      JSON.stringify(profile),
      /outcomeRevision|conversionRevision/,
    )
    await run({ record: false })
  }
  assert.equal(calls.length, 0)
  await set(null)
  assert.equal((await run()).data.checkpointStatus.state, 'off')
})
test('stale checkpoint prompts cannot clear a newer approval or confirm a superseded event', async (t) => {
  const { set, store } = await setup(t)
  await set(goal)
  await assert.rejects(
    configureCheckpoints(store, name, 'false', async () => 'yes'),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(
    configureCheckpoints(store, name, true, async (q) => {
      assert.match(q, /Demo_Completed.*123456/)
      await store.putProject({ ...project, conversionEvent: 'checkout' })
      await set({ ...goal, eventName: 'checkout' })
      return 'yes'
    }),
    { code: 'PROJECT_CHANGED' },
  )
  assert.equal(
    (await store.read('profile-' + name)).outcomeGoal.eventName,
    'checkout',
  )
  await assert.rejects(
    configureCheckpoints(store, name, false, async () => {
      await store.putProject(project)
      await store.putProject({ ...project, conversionEvent: 'checkout' })
      return 'y'
    }),
    { code: 'PROJECT_CHANGED' },
  )
})
test('matching legacy approvals remain usable until a real scope change', async (t) => {
  const { store, run } = await setup(t)
  await store.write('project-' + name, project)
  await store.write('profile-' + name, { outcomeGoal: goal })
  await store.putProject({ ...project, conversionLabel: 'New label' })
  assert.equal((await run({ record: false })).data.conversionWindows, 2)
  await store.putProject({ ...project, conversionEvent: 'other' })
  await store.putProject(project)
  assert.equal((await run()).data.checkpointStatus.state, 'paused')
})

test('weekly lesson retains two signup checks without subtracting them from twelve workspace actions', async (t) => {
  const { store, add, ctx, options, run, set } = await setup(t)
  bothViews(options)
  await store.putProject({ ...project, conversionEvent: 'sign_up' })
  await set({ ...goal, eventName: 'sign_up' })
  await add('badcab123456')
  await run()
  await configureConversions(
    { project: name, eventName: 'workspace_ready', confirm: true },
    ctx(),
  )
  const result = await runReport('reporting.progress', { project: name }, ctx())
  assert.equal(result.data.checkpointStatus.state, 'paused')
  assert.equal(result.data.conversionGoal.count, 12)
  assert.equal(result.data.excludedConversionChecks, 2)
  assert.equal(result.data.conversionChecks, undefined)
  const history = await run({ record: false })
  assert.equal(history.data.issues[0].checkpoints[0].eventScope, 'historical')
  assert.equal(
    history.data.issues[0].checkpoints[0].conversion.eventName,
    'sign_up',
  )
  assert.ok(
    parse(renderReport(history, 'csv'), { columns: true }).every(
      (row) => row.eventScope === 'historical',
    ),
  )
})

test('revoking saved organic approval during a GA4 read stops later windows and discards in-flight measurements', async (t) => {
  const { set, ctx, options, calls, get, run } = await setup(t)
  options.day = 96
  await set(goal)
  const initial = await get()
  const context = ctx()
  const read = context.google.fetch
  let started = 0
  context.google.fetch = async (...args) => {
    if (++started === 1) await set(null)
    return read(...args)
  }
  await assert.rejects(
    runReport('issues.outcomes', { project: name }, context),
    { code: 'PROJECT_CHANGED' },
  )
  // The before/after requests may already have started as a pair.
  assert.ok(started >= 1 && started <= 2)
  assert.equal(calls.length, started)
  assert.deepEqual(await get(), initial)
  const fresh = await run({ record: false })
  assert.equal(fresh.data.checkpointStatus.state, 'off')
  assert.equal(fresh.data.checkpointMode, 'none')
  assert.equal(fresh.data.conversionWindows, undefined)
  assert.equal(calls.length, started)
})

for (const change of ['weekly event', 'organic approval']) {
  test(`weekly progress rejects a change to ${change} during GA4 and skips its webhook`, async (t) => {
    const { ctx, set, store, options, run, get, calls } = await setup(t)
    bothViews(options)
    await set(goal)
    await run()
    const initial = await get()
    assert.equal(initial.checkpoints[0].conversion.delta, 3)
    calls.length = 0
    const context = { ...ctx(), network: { allowPrivate: true } }
    const request = t.mock.method(https, 'request', () => {
      throw Error('Webhook disabled in fixture')
    })
    await runReport(
      'project.profile',
      { project: name, action: 'set', webhookUrl: 'https://127.0.0.1/hook' },
      context,
    )
    const read = context.google.fetch
    context.google.fetch = async (...args) => {
      if (change === 'weekly event') {
        // A temporary switch also invalidates the previous revision.
        await store.putProject({ ...project, conversionEvent: 'checkout' })
        await store.putProject(project)
      } else await set(null)
      return read(...args)
    }
    await assert.rejects(
      runReport('reporting.progress', { project: name, notify: true }, context),
      { code: 'PROJECT_CHANGED' },
    )
    assert.equal(request.mock.callCount(), 0)
    assert.equal(calls.length, 1)
    assert.deepEqual(await get(), initial)
    const fresh = await runReport(
      'reporting.progress',
      { project: name },
      ctx(),
    )
    assert.equal(
      fresh.data.checkpointStatus.state,
      change === 'weekly event' ? 'paused' : 'off',
    )
    assert.equal(fresh.data.excludedConversionChecks, 1)
    assert.equal(fresh.data.conversionChecks, undefined)
    assert.equal(fresh.data.conversionGoal.count, 12)
  })
}

test('a weekly job stops after a scope change during sync or outcomes and gives private recovery steps', async (t) => {
  for (const phase of ['sync', 'outcomes']) {
    const { ctx, set, get, options, calls } = await setup(t)
    options.day = 96
    await set(goal)
    const initial = await get()
    const context = ctx()
    const read = context.google.fetch
    let changed = false
    context.google.fetch = async (...args) => {
      if (!changed) {
        changed = true
        await set(null)
      }
      return read(...args)
    }
    const runs = []
    const job = await runScheduledJob(
      name,
      'weekly',
      context,
      async (report, input, c) => {
        runs.push(report)
        if (report === 'issues.sync') {
          if (phase === 'sync') await set(null)
          return {
            data: {},
            coverage: { status: 'complete', reasons: [] },
            findings: [],
          }
        }
        return runReport(report, input, c)
      },
    )
    assert.equal(job.status, 'partial')
    assert.deepEqual(
      job.steps.map((s) => s.status),
      ['complete', 'failed', 'skipped'],
    )
    assert.match(job.steps[1].nextStep, /project status PROJECT/)
    assert.doesNotMatch(
      JSON.stringify(job),
      /Demo_Completed|shop\.example|123456/,
    )
    assert.deepEqual(
      runs,
      phase === 'sync' ? ['issues.sync'] : ['issues.sync', 'issues.outcomes'],
    )
    assert.ok(
      phase === 'sync'
        ? calls.length === 0
        : calls.length > 0 && calls.length <= 2,
    )
    assert.deepEqual(await get(), initial)
  }
})

test('a weekly choice change blocks the rejected keyEvents metric retry', async (t) => {
  const { ctx, store } = await setup(t)
  const context = ctx()
  let reads = 0
  context.google.fetch = async () => {
    reads++
    await store.putProject({ ...project, conversionEvent: 'purchase' })
    return Response.json({}, { status: 400 })
  }
  await assert.rejects(
    runReport('reporting.progress', { project: name }, context),
    { code: 'PROJECT_CHANGED' },
  )
  assert.equal(reads, 1)
})

test('weekly logs separate completed deployment checks from unknown organic counts and retries', async (t) => {
  const { ctx, set, options } = await setup(t)
  await set(goal)
  options.reply = () => Response.json({}, { status: 403 })
  const run = () =>
    runScheduledJob(name, 'weekly', ctx(), (id, input, c) =>
      id === 'issues.sync'
        ? {
            data: {},
            coverage: { status: 'complete', reasons: [] },
            findings: [],
          }
        : runReport(id, input, c),
    )
  const limited = await run()
  assert.match(
    limited.steps[1].summary,
    /1 completed checkpoints.*0 measured, 1 unknown, 1 pending retry/,
  )
  assert.match(limited.steps[2].summary, /all-channel event count unavailable/)
  options.reply = (w) => ({ rows: [row(path, w.startDate < ship ? 5 : 8)] })
  bothViews(options)
  const recovery = await run()
  assert.match(
    recovery.steps[1].summary,
    /1 measured, 0 unknown, 0 pending retry/,
  )
  assert.match(recovery.steps[2].summary, /all-channel event count observed/)
  assert.doesNotMatch(
    JSON.stringify([limited, recovery]),
    /Demo_Completed|shop\.example|123456/,
  )
})
