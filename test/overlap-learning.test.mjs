import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { issueId, LocalStore, runReport } from '../dist/index.js'

// Check the public reports against a real local ledger. All dates, index
// inspections and search rows in this suite are fictional.
const project = 'overlap'
const origin = 'https://course.example'
const landing = `${origin}/pricing`
const other = `${origin}/courses`
const control = `${origin}/control`
const day = (offset) =>
  new Date(Date.UTC(2026, 8, 1 + offset)).toISOString().slice(0, 10)
const privateNote = 'private-ticket-1907'
const secret = 'private-user-1307'

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-overlap-'))
  const network = t.mock.method(globalThis, 'fetch', async () =>
    assert.fail('Unexpected provider request'),
  )
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
    assert.equal(network.mock.callCount(), 0)
  })
  const store = new LocalStore(dir)
  await store.putProject({
    name: project,
    url: origin,
    searchConsoleSite: `${origin}/`,
  })
  const key = (id) => `issue-${project}-${id}`
  const get = (id) => store.read(key(id))
  const set = (row) => store.write(key(row.id), row)
  async function add(url, code = 'not-indexed', family = 'index-status') {
    const source = code === 'not-indexed' ? 'index.inspect' : 'site.seo-audit'
    const id = issueId(source, code, url)
    await set({
      id,
      project,
      url,
      urls: [url],
      source,
      code,
      family,
      status: 'open',
      severity: 'error',
      deterministic: true,
      evidence: { observation: 'Fictional warning', metrics: {} },
      change: 'Correct the warning',
      verification: 'Inspect the page',
      firstSeen: day(-40),
      lastSeen: day(-35),
      checkpoints: [],
      history: [],
    })
    return id
  }
  const id = await add(landing)
  const candidate = await add(`${origin}/catalog`)
  let calls = 0
  const google = {
    accessToken: 'fixture',
    fetch: async (url, init) => {
      calls++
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
      const body = JSON.parse(init.body)
      assert.deepEqual(body.dimensions, ['page'])
      const rows = [landing, other, control].map((page) => {
        const clicks = page !== control && body.startDate > day(0) ? 140 : 100
        return {
          keys: [page],
          clicks,
          impressions: 2000,
          ctr: clicks / 2000,
          position: 4,
        }
      })
      return Response.json({
        rows: rows.slice(body.startRow, body.startRow + body.rowLimit),
      })
    },
  }
  const run = (name, params = {}, offset = 31) =>
    runReport(
      name,
      { project, ...params },
      {
        store,
        env: {},
        google,
        now: new Date(`${day(offset)}T12:00:00Z`),
      },
    )
  const ship = (subject, offset = 0, params = {}) =>
    run('issues.update', {
      id: subject,
      action: 'ship',
      date: day(offset),
      ...params,
    })
  const dismiss = (subject) =>
    run('issues.update', { id: subject, action: 'dismiss', reason: 'Retired' })
  const measure = async (ids = [id]) => {
    await run('issues.outcomes', { ids })
    for (const subject of ids) {
      const issue = await get(subject)
      assert.equal(issue.status, 'verified')
      assert.deepEqual(
        issue.checkpoints.map((c) => [c.day, c.search?.verdict]),
        [
          [7, 'improved'],
          [28, 'improved'],
        ],
      )
    }
  }
  const inspect = async (eligible, excludedOverlap, excludedUpdate = 0) => {
    const before = calls
    const next = await run('issues.next')
    const progress = await run('reporting.progress')
    assert.equal(calls, before)
    for (const report of [next, progress]) {
      assert.doesNotMatch(
        JSON.stringify(report),
        /private-ticket-1907|private-user-1307/,
      )
      const learning = report.data.learning
      assert.equal(learning?.eligible, eligible, report.id)
      assert.equal(learning.excludedOverlap, excludedOverlap, report.id)
      assert.equal(learning.excludedUpdate, excludedUpdate, report.id)
    }
    assert.equal(next.data.pastOutcomes, eligible)
    assert.equal(next.data.today.id, candidate)
    assert.equal(progress.data.next[0].id, candidate)
    assert.equal(progress.data.next[0].score, next.data.today.score)
    return { next: next.data, progress: progress.data }
  }
  return { id, add, get, set, ship, dismiss, measure, inspect, run }
}

test('same-day changes on one page keep their observed checkpoints without multiplying a shared win across families', async (t) => {
  const { id, get, set, ship, measure, inspect } = await setup(t)
  const baseline = await inspect(0, 0)
  await ship(id, 0, { controlUrls: [control] })
  await measure()
  const single = await inspect(1, 0)
  assert.equal(single.next.calibration['index-status'].multiplier, 1.125)
  assert.ok(single.next.today.score > baseline.next.today.score)
  const original = await get(id)
  // One page series was also recorded for three other checks on that page.
  for (const [code, family] of [
    ['audit-canonical', 'crawl-index'],
    ['audit-h1', 'on-page-template'],
    ['audit-lang', 'on-page-template'],
  ]) {
    await set({
      ...original,
      id: issueId('site.seo-audit', code, landing),
      source: 'site.seo-audit',
      code,
      family,
    })
  }
  const { next, progress } = await inspect(0, 4)
  assert.deepEqual(next.calibration, {})
  assert.equal(next.today.score, baseline.next.today.score)
  assert.equal(progress.outcomes.length, 8)
  assert.ok(progress.outcomes.every((o) => o.verdict === 'improved'))
  assert.deepEqual(await get(id), original)
})

test('a late shipment on either inclusive boundary blocks the latest window without falling back to a clean week', async (t) => {
  const { id, add, get, set, ship, dismiss, measure, inspect } = await setup(t)
  await ship(id)
  await measure()
  const original = await get(id)
  const alias = await add(
    `${origin}/pr%69cing/?buyer=${secret}`,
    'audit-titles',
    'snippet',
  )
  await ship(alias, -28, { note: privateNote })
  await dismiss(alias)
  const companion = await get(alias)
  for (const [offset, overlap] of [
    [-29, 0],
    [-28, 1],
    [-1, 1],
    [0, 1],
    [1, 1],
    [28, 1],
    [29, 0],
  ]) {
    await set({ ...companion, shippedAt: day(offset) })
    await inspect(1 - overlap, overlap)
  }
  assert.deepEqual(await get(id), original)
})

test('archived shipments still block shared pages after the other issue moved and was dismissed', async (t) => {
  const { id, add, get, set, ship, dismiss, measure, inspect } = await setup(t)
  await ship(id)
  await measure()
  const archived = await add(
    `${landing}/?token=${secret}`,
    'audit-h1',
    'on-page-template',
  )
  await ship(archived, 8, { note: privateNote })
  await set({ ...(await get(archived)), url: other, urls: [other] })
  await ship(archived, 30)
  await dismiss(archived)
  const before = await get(archived)
  assert.equal(before.previousShipments[0].shippedAt, day(8))
  assert.deepEqual(before.shippedUrls, [other])
  await inspect(0, 1)
  assert.deepEqual(await get(archived), before)
})

test('a second deployment of the same issue inside its baseline withholds learning even when the old shipment has no checkpoint', async (t) => {
  const { id, get, ship, measure, inspect } = await setup(t)
  await ship(id, -15, { note: privateNote })
  await ship(id)
  await measure()
  const before = await get(id)
  assert.equal(before.previousShipments[0].checkpoints.length, 0)
  await inspect(0, 1)
  assert.deepEqual(await get(id), before)
})

test('distinct landing pages retain independent outcomes even with a common control and similarly named pages on other origins', async (t) => {
  const { id, add, ship, dismiss, measure, inspect } = await setup(t)
  const second = await add(other)
  for (const subject of [id, second])
    await ship(subject, 0, { controlUrls: [control] })
  await measure([id, second])
  const before = await inspect(2, 0)
  for (const url of [
    'https://another.example/pricing',
    'http://course.example/pricing',
    'https://course.example:8443/pricing',
    `${origin}/pricing-extra`,
  ]) {
    const separate = await add(url, 'audit-titles', 'snippet')
    await ship(separate, 0)
    await dismiss(separate)
  }
  const after = await inspect(2, 0)
  assert.equal(after.next.calibration['index-status'].outcomes, 2)
  assert.equal(after.next.today.score, before.next.today.score)
})

test('sharing only the second URL of a pooled fix is sufficient to withhold its whole comparison', async (t) => {
  const { id, get, set, add, ship, dismiss, measure, inspect } = await setup(t)
  await set({ ...(await get(id)), urls: [landing, other] })
  await ship(id)
  await measure()
  await inspect(1, 0)
  const peer = await add(`${other}/`, 'audit-descriptions', 'snippet')
  await ship(peer, 12)
  await dismiss(peer)
  await inspect(0, 1)
})

test('late search update disclosures withhold the measured window from both rankings without rewriting observations or revealing the update name', async (t) => {
  const { id, get, ship, measure, inspect, run } = await setup(t)
  const baseline = await inspect(0, 0)
  await ship(id, 0, { controlUrls: [control] })
  await measure()
  const original = await get(id)
  assert.deepEqual(
    original.checkpoints.map((cp) => cp.search.caveats),
    [[], []],
  )
  const learned = await inspect(1, 0)
  for (const [days, excluded] of [
    [[-29, 29], 0],
    [[-28], 1],
    [[0], 1],
    [[28], 1],
    [[10, 11], 1],
    [[], 0],
  ]) {
    const profile = await run('project.profile', {
      action: 'set',
      updateDates: days.map((offset) => ({
        date: day(offset),
        name: privateNote,
      })),
    })
    assert.equal(profile.data.saved, true)
    const { next, progress } = await inspect(1 - excluded, 0, excluded)
    assert.equal(
      next.today.score,
      excluded ? baseline.next.today.score : learned.next.today.score,
    )
    assert.deepEqual(progress.outcomes, learned.progress.outcomes)
    assert.deepEqual(await get(id), original)
  }
})

test('seasonal evidence checks the year-earlier comparison and changed targets cannot train the next action', async (t) => {
  const { id, get, set, ship, measure, inspect, run } = await setup(t)
  await ship(id)
  await measure()
  const original = await get(id)
  assert.equal(original.checkpoints[1].search.yearOverYear.available, true)
  await inspect(1, 0)
  await run('project.profile', {
    action: 'set',
    updateDates: [{ date: day(-364) }],
  })
  await inspect(0, 0, 1)
  await run('project.profile', { action: 'set', updateDates: [] })
  const previous = {
    shippedAt: day(-364),
    shippedUrls: [landing],
    checkpoints: [],
  }
  await set({ ...original, previousShipments: [previous] })
  await inspect(0, 1)
  await set({ ...original, urls: [other] })
  const { next, progress } = await inspect(0, 0)
  for (const data of [next, progress])
    assert.equal(data.learning.excludedScope, 1)
})
