import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { issueId, LocalStore, runReport } from '../dist/index.js'

const origin = 'https://shop.example'
const treated = `${origin}/pricing`
const first = `${origin}/plans`
const second = `${origin}/packages`
const project = 'comparison'
const date = '2026-10-01'
const idFor = (url) => issueId('index.inspect', 'not-indexed', url)
const id = idFor(treated)
const row = (url, clicks, impressions = 1000) => ({
  keys: [url],
  clicks,
  impressions,
  ctr: clicks / impressions,
  position: 4,
})
const day = (offset) =>
  new Date(Date.parse(date) + offset * 86400000).toISOString().slice(0, 10)

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-control-'))
  const external = t.mock.method(globalThis, 'fetch', async () =>
    assert.fail('Unexpected network request'),
  )
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
    assert.equal(external.mock.callCount(), 0)
  })
  const store = new LocalStore(dir)
  await store.putProject({
    name: project,
    url: `${origin}/`,
    searchConsoleSite: `${origin}/`,
  })
  const key = (url) => `issue-${project}-${idFor(url)}`
  const read = (url = treated) => store.read(key(url))
  const seed = (url) =>
    store.write(key(url), {
      id: idFor(url),
      project,
      source: 'index.inspect',
      code: 'not-indexed',
      family: 'index-status',
      severity: 'error',
      url,
      urls: [url],
      evidence: { observation: 'Indexing excluded', metrics: {} },
      deterministic: true,
      change: 'Restore indexing',
      verification: 'Check URL inspection',
      status: 'open',
      firstSeen: `${day(-16)}T12:00:00Z`,
      lastSeen: `${day(-1)}T12:00:00Z`,
      history: [],
      checkpoints: [],
    })
  await seed(treated)
  const calls = []
  const scenario = {
    denied: false,
    current: (after) => [
      row(treated, after ? 130 : 100),
      row(first, after ? 140 : 80),
      row(second, after ? 10 : 20),
    ],
  }
  const google = {
    accessToken: 'fictional',
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      calls.push(body)
      if (String(url).includes('urlInspection'))
        return Response.json({
          inspectionResult: {
            indexStatusResult: {
              verdict: 'PASS',
              lastCrawlTime: `${day(2)}T12:00:00Z`,
              coverageState: 'Indexed',
            },
          },
        })
      assert.match(String(url), /searchAnalytics\/query$/)
      assert.deepEqual(body.dimensions, ['page'])
      if (scenario.denied)
        return Response.json(
          { error: { message: 'fixture access denied' } },
          { status: 403 },
        )
      // The previous year was flat. A positive raw movement and seasonal result
      // can still trail the declared comparison pages.
      const rows =
        body.endDate < '2026-01-01'
          ? [row(treated, 100)]
          : scenario.current(body.startDate > date)
      return Response.json({
        rows: rows.slice(body.startRow, body.startRow + body.rowLimit),
      })
    },
  }
  const run = (name, params = {}, offset = 10) =>
    runReport(
      name,
      { project, ...params },
      { store, env: {}, google, now: new Date(`${day(offset)}T12:00:00Z`) },
    )
  const ship = (controlUrls = [first, second]) =>
    run('issues.update', { id, action: 'ship', date, controlUrls }, 0)
  const outcomes = (params = {}, offset = 10) =>
    run('issues.outcomes', { ids: [id], ...params }, offset)
  const checkpoint = async (params = {}) =>
    (await outcomes(params)).data.issues[0].newCheckpoints[0]
  return { calls, scenario, read, seed, ship, run, outcomes, checkpoint }
}

test('controls must be declared at shipment and resolve to independent project pages', async (t) => {
  const { run, ship, read, calls } = await fixture(t)
  for (const urls of [
    [],
    Array.from({ length: 11 }, (_, i) => `${origin}/control-${i}`),
    [first, first],
    [first, `${first}/`],
    [treated],
    [`${treated}/`],
    [`${origin}/pr%69cing`],
    [`${origin}/temp/../pricing`],
    [`${origin}/plans?account=private`],
    [`${first}#details`],
    [`${first}?`],
    [`${origin}/docs%2Fplans`],
    ['https://user:pw@shop.example/plans'],
    ['https://other.example/plans'],
    ['http://shop.example/plans'],
    ['https://shop.example:4433/plans'],
  ])
    await assert.rejects(ship(urls), Error, JSON.stringify(urls))
  await assert.rejects(
    run('issues.update', { id, action: 'accept', controlUrls: [first] }),
  )
  assert.equal((await read()).status, 'open')
  assert.equal(calls.length, 0)
})

test('pooled control growth reverses the learning signal while the raw and seasonal measurements stay intact', async (t) => {
  const { ship, run, read, checkpoint, outcomes, calls } = await fixture(t)
  await ship()
  const preview = await checkpoint({ record: false })
  assert.equal((await read()).checkpoints.length, 0)
  assert.equal(preview.day, 7)
  assert.equal(preview.deployment.status, 'deployed')
  const cp = await checkpoint()
  assert.deepEqual(cp.search, preview.search)
  const { control, changePct, verdict, yearOverYear } = cp.search
  assert.deepEqual(
    [changePct, verdict, yearOverYear.adjustedChangePts],
    [30, 'improved', 30],
  )
  assert.equal(control.status, 'available')
  assert.deepEqual([...control.urls].sort(), [first, second].sort())
  assert.equal(control.metric, 'clicks')
  // Pool counts, never the percentages (+75% and -50%).
  assert.deepEqual(
    [
      control.beforeTotals.clicks,
      control.afterTotals.clicks,
      control.changePct,
    ],
    [100, 150, 50],
  )
  assert.equal(control.differencePts, -20)
  assert.equal(control.verdict, 'worse')
  const ranking = await run('issues.next')
  assert.equal(ranking.data.calibration['index-status'].worse, 1)
  assert.equal(ranking.data.calibration['index-status'].improved, 0)
  const prior = await read()
  const reads = calls.length
  await run('issues.update', { id, action: 'ship', date })
  await run('issues.update', {
    id,
    action: 'ship',
    date,
    controlUrls: [second, first],
  })
  await assert.rejects(ship([first]))
  assert.deepEqual(await read(), prior)
  assert.deepEqual((await outcomes()).data.issues[0].newCheckpoints, [])
  assert.equal(calls.length, reads)
})

test('controls use the affected metric and the configured percentage point threshold', async (t) => {
  const { ship, scenario, checkpoint } = await fixture(t)
  await ship([first])
  scenario.current = (after) => [
    row(treated, after ? 9 : 8, after ? 1500 : 1000),
    row(first, after ? 30 : 60, after ? 2800 : 2000),
  ]
  const { control, metric, changePct } = (await checkpoint({ record: false }))
    .search
  assert.deepEqual([metric, changePct], ['impressions', 50])
  assert.deepEqual(
    [control.metric, control.changePct, control.differencePts, control.verdict],
    ['impressions', 40, 10, 'no clear change'],
  )
  const adjusted = await checkpoint({ thresholdPct: 10 })
  assert.equal(adjusted.search.control.verdict, 'improved')
})

test('missing, repeated and noisy controls do not erase observed clicks or teach the ranker a false win', async (t) => {
  const { ship, scenario, checkpoint, run } = await fixture(t)
  await ship()
  const complete = scenario.current
  for (const [name, controlRows] of [
    [
      'one missing',
      (after) => (after ? [row(first, 140)] : complete(false).slice(1)),
    ],
    [
      'conflicting duplicate',
      (after) => [...complete(after).slice(1), row(first, 42)],
    ],
    [
      'zero baseline',
      (after) => [row(first, after ? 70 : 0), row(second, after ? 30 : 0)],
    ],
    ['low clicks', (after) => [row(first, after ? 9 : 3), row(second, 2)]],
    [
      'low impressions',
      (after) => [row(first, 28, after ? 50 : 1000), row(second, 4, 30)],
    ],
  ]) {
    scenario.current = (after) => [complete(after)[0], ...controlRows(after)]
    const { search } = await checkpoint({ record: false })
    assert.equal(search.changePct, 30, name)
    assert.equal(search.control.status, 'unavailable', name)
    assert.equal(search.control.changePct, null, name)
    assert.equal(search.control.differencePts, null, name)
    assert.ok(search.control.note, name)
  }
  await checkpoint()
  assert.equal((await run('issues.next')).data.pastOutcomes, 0)
})

test('an actual recorded zero after a nonzero comparison baseline is a measured decline', async (t) => {
  const { ship, scenario, checkpoint } = await fixture(t)
  await ship([first])
  scenario.current = (after) => [
    row(treated, after ? 130 : 100),
    row(first, after ? 0 : 100),
  ]
  const { control } = (await checkpoint()).search
  assert.deepEqual(
    [control.status, control.changePct, control.differencePts],
    ['available', -100, 130],
  )
})

test('capped page windows withhold comparison even when all named URLs appeared near the top', async (t) => {
  const { ship, scenario, checkpoint } = await fixture(t)
  await ship()
  const complete = scenario.current
  const capped = [
    ...complete(true),
    ...Array.from({ length: 9997 }, (_, i) => row(`${origin}/other-${i}`, 1)),
  ]
  scenario.current = (after) => (after ? capped : complete(false))
  const { search } = await checkpoint()
  assert.equal(search.control.status, 'unavailable')
  assert.equal(search.control.differencePts, null)
})

test('the full ledger disqualifies a control changed in an archived deployment, even when only the primary issue is requested', async (t) => {
  const { seed, ship, run, read, checkpoint } = await fixture(t)
  await ship([first])
  await seed(first)
  const other = idFor(first)
  await run('issues.update', { id: other, action: 'ship', date }, 0)
  await run('issues.update', { id: other, action: 'ship', date: day(8) }, 8)
  const stored = await read(first)
  assert.equal(stored.previousShipments[0].shippedAt, date)
  const { search } = await checkpoint()
  assert.equal(search.changePct, 30)
  assert.equal(search.control.status, 'unavailable')
  assert.equal(search.control.differencePts, null)
})

test('a shipment outside day seven can invalidate the later control without rewriting the earlier observation', async (t) => {
  const { seed, ship, run, checkpoint, outcomes, read } = await fixture(t)
  await ship([first])
  const early = await checkpoint()
  assert.equal(early.search.control.status, 'available')
  await seed(first)
  await run(
    'issues.update',
    { id: idFor(first), action: 'ship', date: day(12) },
    12,
  )
  const later = (await outcomes({}, 31)).data.issues[0].newCheckpoints
  assert.equal(later.length, 1)
  assert.equal(later[0].day, 28)
  assert.equal(later[0].search.control.status, 'unavailable')
  assert.deepEqual((await read()).checkpoints[0].search, early.search)
})

test('a failed Search Console read stays pending until both original windows are available', async (t) => {
  const { ship, scenario, checkpoint, read } = await fixture(t)
  await ship([first])
  scenario.denied = true
  const pending = await checkpoint()
  assert.ok(pending.retry)
  assert.equal(pending.search, undefined)
  scenario.denied = false
  const recovered = await checkpoint()
  assert.ok(!recovered.retry)
  assert.equal(recovered.search.control.status, 'available')
  assert.equal((await read()).checkpoints.length, 1)
})

test('a later ledger entry dated inside the measured window suppresses learning before the next scheduled check', async (t) => {
  const { seed, ship, run, checkpoint, calls } = await fixture(t)
  await ship([first])
  const original = await checkpoint()
  assert.equal(original.search.control.status, 'available')
  assert.equal((await run('issues.next')).data.pastOutcomes, 1)
  const before = calls.length
  await seed(first)
  await run(
    'issues.update',
    { id: idFor(first), action: 'ship', date: day(-7) },
    11,
  )
  assert.equal((await run('issues.next', {}, 11)).data.pastOutcomes, 0)
  assert.equal(calls.length, before)
})

test('new comparison pages apply to a new shipment only and the prior selection stays with its evidence', async (t) => {
  const { run, ship, checkpoint, read } = await fixture(t)
  await ship([first])
  await checkpoint()
  await run(
    'issues.update',
    { id, action: 'ship', date: day(12), controlUrls: [second] },
    12,
  )
  const issue = await read()
  assert.deepEqual(issue.controlUrls, [second])
  assert.deepEqual(issue.checkpoints, [])
  const archived = issue.previousShipments[0]
  assert.deepEqual(archived.controlUrls, [first])
  assert.deepEqual(archived.checkpoints[0].search.control.urls, [first])
  assert.equal(archived.checkpoints[0].search.control.changePct, 75)
})

test('a measurement started without a comparison cannot acquire one after seeing the results', async (t) => {
  const { run, read, checkpoint } = await fixture(t)
  await run('issues.update', { id, action: 'ship', date }, 0)
  const measured = await checkpoint()
  assert.equal(measured.search.control, undefined)
  const before = await read()
  await assert.rejects(
    run(
      'issues.update',
      { id, action: 'ship', date, controlUrls: [first] },
      11,
    ),
  )
  assert.deepEqual(await read(), before)
})
