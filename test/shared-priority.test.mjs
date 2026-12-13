import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { comparePagePriorities, LocalStore, runReport } from '../dist/index.js'

const project = 'catalog'
const origin = 'https://store.example'
const dates = { startDate: '2026-11-13', endDate: '2026-12-10' }
const picks = (data) => [data.today, ...data.alternates]
const evidence = (data, id) =>
  picks(data).find((p) => p.id === id).commercialEvidence

async function catalog(t, findings) {
  const root = await mkdtemp(join(tmpdir(), 'shared-priority-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  await store.putProject({
    name: project,
    url: origin,
    analyticsProperty: '912345',
    conversionEvent: 'request_demo',
  })
  for (const [id, path, clicks, status = 'open'] of findings) {
    await store.write(`issue-${project}-${id}`, {
      id,
      project,
      source: 'site.seo-audit',
      code: id,
      family: 'snippet',
      severity: 'review',
      urls: [origin + path],
      evidence: { observation: 'Review snippet', metrics: {} },
      status,
      deterministic: true,
      traffic: { clicks, impressions: 1200, ...dates },
      verification: 'Read the rendered page',
      change: 'Review the snippet',
      history: [],
      checkpoints: [],
    })
  }
  const ctx = { store, env: {}, now: new Date('2026-12-13T12:00:00Z') }
  const next = async (snapshot, metric = 'organic-events', alternates = 10) => {
    const commercial = {
      snapshot,
      metric,
      ...(metric === 'organic-events' ? { singleOrigin: origin } : {}),
    }
    return (
      await runReport('issues.next', { project, alternates, commercial }, ctx)
    ).data
  }
  const events = async (samples) => {
    const rows = samples.map(
      ([path, count, source = 'google', group = 'Organic Search']) => ({
        dimensionValues: [path, source, group].map((value) => ({ value })),
        metricValues: [{ value: String(count) }, { value: '0' }],
      }),
    )
    const report = await runReport(
      'analytics.conversions',
      { project, ...dates },
      {
        ...ctx,
        google: {
          accessToken: 'fixture',
          fetch: async () => Response.json({ rows, rowCount: rows.length }),
        },
      },
    )
    return store.save(report)
  }
  const cohort = async (offline, attribution = 'first-contact') => {
    const report = await runReport(
      'crm.organic-pipeline',
      {
        offline,
        organicOnly: true,
        qualifiedStage: 'sql',
        attribution,
        ...dates,
      },
      ctx,
    )
    return store.save(report)
  }
  return { next, events, cohort }
}

test('organic page totals span the full ranking, including hidden fixes, without merging GA4 slash variants', async (t) => {
  const { events, next } = await catalog(t, [
    ['guide', '/guide', 120],
    ['unknown', '/missing', 110],
    ['title', '/pricing', 100, 'accepted'],
    ['description', '/pricing', 80, 'regressed'],
    ['retired', '/pricing', 500, 'dismissed'],
    ['slash', '/pricing/', 40],
    ['query', '/pricing?offer=x', 20],
  ])
  const snapshot = await events([
    ['/guide', 1],
    ['/pricing', 4],
    ['/pricing', 6, 'bing'],
    ['/pricing/', 2],
    ['/pricing', 500, 'google', 'Paid Search'],
    ['/unrelated', 900],
  ])
  const data = await next(snapshot)
  const c = data.commercial
  assert.equal(c.applied, true, c.reason)
  assert.equal(c.metric, 'organic-events')
  assert.equal(c.matched, 4)
  assert.equal(c.pages, 3)
  assert.equal(c.sharedPages, 1)
  assert.equal(c.uniqueObserved, 13)
  assert.equal(c.maximum, 10)
  assert.equal(data.today.id, 'title')
  assert.equal(data.alternates[0].id, 'unknown')
  assert.equal(evidence(data, 'unknown'), undefined)
  assert.equal(evidence(data, 'query'), undefined)
  for (const id of ['title', 'description']) {
    const entry = evidence(data, id)
    assert.equal(entry.observed, 10)
    assert.equal(entry.landingPath, '/pricing')
    assert.equal(entry.issuesOnPage, 2)
    assert.equal(entry.countOnce, id === 'title' ? 10 : null)
  }
  assert.equal(evidence(data, 'slash').issuesOnPage, 1)
  assert.equal(evidence(data, 'slash').landingPath, '/pricing/')
  assert.equal(evidence(data, 'slash').countOnce, 2)
  assert.equal(evidence(data, 'guide').countOnce, 1)
  const short = await next(snapshot, 'organic-events', 0)
  assert.deepEqual(short.alternates, [])
  assert.deepEqual(short.today, data.today)
  assert.deepEqual(short.commercial, c)
})

test('multiple issues on one observed page keep the original order and share one value, even at zero', async (t) => {
  const { events, next } = await catalog(t, [
    ['missing', '/guide', 150],
    ['title', '/demo', 100],
    ['description', '/demo', 90],
  ])
  for (const value of [0, 25]) {
    const data = await next(await events([['/demo', value]]))
    assert.equal(data.commercial.applied, false)
    assert.equal(data.commercial.matched, 2)
    assert.equal(data.commercial.sharedPages, 1)
    assert.equal(data.commercial.pages, 1)
    assert.equal(data.commercial.uniqueObserved, value)
    assert.deepEqual(
      picks(data).map((p) => p.id),
      ['missing', 'title', 'description'],
    )
    assert.equal(evidence(data, 'missing'), undefined)
    assert.equal(evidence(data, 'title').countOnce, value)
    assert.equal(evidence(data, 'description').countOnce, null)
    assert.equal(evidence(data, 'description').observed, value)
  }
  const absent = await next(await events([['/outside', 6]]))
  assert.equal(absent.commercial.matched, 0)
  assert.equal(absent.commercial.sharedPages, 0)
  assert.equal(absent.commercial.uniqueObserved, null)
  assert.ok(picks(absent).every((p) => !p.commercialEvidence))
})

test('CRM first and last credit count one shared deal and one landing value across repeated fixes, preserving cents and host scope', async (t) => {
  const { cohort, next } = await catalog(t, [
    ['title', '/pricing/', 110],
    ['description', '/pricing', 90],
    ['guide', '/guide', 100],
  ])
  const offline = {
    complete: true,
    contacts: [
      [`${origin}/pricing/`, ['shared', 'firstwon']],
      [`${origin}/guide`, ['shared', 'secondwon', 'secondopen']],
      ['https://separate.example/pricing', ['foreign']],
      [`${origin}/pricing`, ['paid'], 'PAID_SEARCH'],
    ].map(([landingPage, dealIds, source = 'ORGANIC_SEARCH'], i) => ({
      id: `c${i}`,
      createdAt: `2026-11-${20 + i}T12:00:00Z`,
      stage: 'sql',
      source,
      landingPage,
      dealIds,
    })),
    deals: [
      ['shared', 'open', 0.1],
      ['secondopen', 'open', 0.2],
      ['firstwon', 'won', 0.2],
      ['secondwon', 'won', 0.1],
      ['foreign', 'open', 100],
      ['paid', 'open', 300],
    ].map(([id, status, amount]) => ({ id, status, amount, currency: 'USD' })),
  }
  for (const attribution of ['first-contact', 'last-contact']) {
    const snapshot = await cohort(offline, attribution)
    for (const [metric, price, guide, total] of [
      ['qualified-contacts', 1, 1, 2],
      ['won-revenue', 0.2, 0.1, 0.3],
      [
        'qualified-open-pipeline',
        ...(attribution === 'first-contact' ? [0.1, 0.2] : [0, 0.3]),
        0.3,
      ],
    ]) {
      const data = await next(snapshot, metric)
      const c = data.commercial
      assert.equal(c.applied, true, c.reason)
      assert.equal(c.metric, metric)
      assert.equal(c.matched, 3)
      assert.equal(c.pages, 2)
      assert.equal(c.sharedPages, 1)
      assert.equal(c.uniqueObserved, total)
      assert.equal(evidence(data, 'guide').countOnce, guide)
      for (const id of ['title', 'description']) {
        const entry = evidence(data, id)
        assert.equal(entry.landingPath, '/pricing')
        assert.equal(entry.issuesOnPage, 2)
        assert.equal(entry.observed, price)
        assert.equal(entry.countOnce, id === 'title' ? price : null)
      }
    }
  }
})

test('a capped list counts each visible path once and keeps the total for all matched pages stable across ties', async (t) => {
  // Two groups of equal event counts belong to different landing paths.
  // Twelve fixes exceed the maximum eleven returned rows.
  const pages = [
    ['/plans', 6, 5],
    ['/guide', 6, 4],
    ['/compare', 3, 2],
    ['/support', 1, 1],
  ]
  const { events, next } = await catalog(
    t,
    pages.flatMap(([path, , n]) =>
      Array.from({ length: n }, (_, i) => [`${path.slice(1)}-${i}`, path, 50]),
    ),
  )
  const snapshot = await events(pages.map(([path, count]) => [path, count]))
  const all = await next(snapshot)
  assert.equal(all.actionable, 12)
  assert.equal(all.commercial.pages, 4)
  assert.equal(all.commercial.matched, 12)
  assert.equal(all.commercial.sharedPages, 3)
  assert.equal(all.commercial.uniqueObserved, 16)
  const entries = picks(all).map((row) => row.commercialEvidence)
  assert.equal(entries.length, 11)
  assert.deepEqual(
    entries.filter((row) => row.countOnce !== null).map((row) => row.countOnce),
    [6, 6, 3],
  )
  for (const [path, value, n] of pages.slice(0, 3)) {
    const group = entries.filter((row) => row.landingPath === path)
    assert.equal(group.length, n)
    assert.equal(group[0].countOnce, value)
    assert.ok(group.every((row) => row.issuesOnPage === n))
    assert.ok(group.slice(1).every((row) => row.countOnce === null))
  }
  const short = await next(snapshot, 'organic-events', 2)
  assert.deepEqual(picks(short), picks(all).slice(0, 3))
  assert.deepEqual(short.commercial, all.commercial)
})

function priority(id, landingPath, observed) {
  return Object.freeze({ id, landingPath, observed, score: 10 })
}

test('page priority arithmetic rejects conflicting amounts or absent versus zero on the same landing', () => {
  for (const [first, second] of [
    [1.01, 1.02],
    [0, null],
    [null, 0],
    [5, null],
    [null, 1],
  ]) {
    assert.throws(
      () =>
        comparePagePriorities(
          [priority('a', '/offer', first), priority('b', '/offer', second)],
          true,
        ),
      /same observation/i,
    )
  }
  const missing = comparePagePriorities(
    [priority('a', '/offer', null), priority('b', '/offer', null)],
    true,
  )
  assert.equal(missing.uniqueObserved, null)
  assert.equal(missing.maximum, null)
  assert.equal(missing.matched, 0)
  assert.equal(missing.sharedPages, 0)
  assert.ok(missing.ranked.every((row) => row.countOnce === null))
})

test('page priority arithmetic validates counts and cents before returning sums and rejects unsafe totals', () => {
  for (const value of [
    0.001,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER,
  ]) {
    assert.throws(
      () => comparePagePriorities([priority('a', '/shop', value)], true),
      /amount|precision/i,
    )
  }
  assert.throws(
    () => comparePagePriorities([priority('a', '/shop', 0.01)]),
    /whole counts/i,
  )
  const large = priority('a', '/shop', Number.MAX_SAFE_INTEGER)
  const repeat = priority('b', '/shop', Number.MAX_SAFE_INTEGER)
  assert.equal(
    comparePagePriorities([large, repeat]).uniqueObserved,
    Number.MAX_SAFE_INTEGER,
  )
  assert.throws(
    () => comparePagePriorities([large, priority('c', '/other', 1)]),
    /precision/i,
  )
  // Both amounts and their sum fit safe integer cents, but the resulting
  // decimal would round up to .91. Never publish a one-cent discrepancy.
  assert.throws(
    () =>
      comparePagePriorities(
        [priority('a', '/shop', 90071992547409), priority('b', '/other', 0.9)],
        true,
      ),
    /precision/i,
  )
})

test('page priority arithmetic sums decimal money once per path and leaves the input intact', () => {
  const rows = Object.freeze([
    priority('a', '/guide', 0.1),
    priority('b', null, null),
    priority('c', '/pricing', 0.2),
    priority('d', '/guide', 0.1),
    priority('e', '/pricing', 0.2),
    priority('f', '/pricing', 0.2),
  ])
  const data = comparePagePriorities(rows, true)
  assert.equal(data.uniqueObserved, 0.3)
  assert.equal(data.sharedPages, 2)
  assert.equal(data.matched, 5)
  assert.deepEqual(
    data.ranked.map((row) => row.id),
    ['c', 'b', 'e', 'f', 'a', 'd'],
  )
  assert.deepEqual(
    data.ranked.map((row) => row.countOnce),
    [0.2, null, null, null, 0.1, null],
  )
  assert.deepEqual(
    data.ranked.map((row) => row.issuesOnPage),
    [3, 0, 3, 3, 2, 2],
  )
  assert.deepEqual(comparePagePriorities(rows, true), data)
})

test('the same representable money sum survives a change of issue order near the safe cent limit', () => {
  const rows = [
    priority('a', '/guide', 90071992547409),
    priority('b', '/plans', 0.87),
    priority('c', '/pricing', 0.02),
  ]
  for (const order of [rows, [...rows].reverse()]) {
    const value = comparePagePriorities(order, true).uniqueObserved
    assert.equal(value.toFixed(2), '90071992547409.89')
    assert.equal(String(value), value.toFixed(2))
  }
})

test('decimal display and JSON must agree for an individual amount and for a sum near the cent limit', () => {
  for (const amounts of [
    [90071992547409.91],
    [90071992547409, 0.9, 0.01],
    [0.01, 0.9, 90071992547409],
  ]) {
    assert.throws(
      () =>
        comparePagePriorities(
          amounts.map((n, i) => priority(String(i), `/p${i}`, n)),
          true,
        ),
      /precision/i,
    )
  }
})
