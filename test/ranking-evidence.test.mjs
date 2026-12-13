import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalStore, runReport } from '../dist/index.js'

const project = 'proof'
const origin = 'https://store.example'
const site = 'sc-domain:store.example'
const url = `${origin}/guide`
const settings = { name: project, url: origin, searchConsoleSite: site }
const now = new Date('2026-12-13T12:00:00Z')
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'ranking-evidence-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  await store.putProject(settings)
  const ctx = { store, env: {}, now }
  const fetch = async (_, init) => {
    const body = JSON.parse(init.body)
    const clicks = body.endDate === '2026-12-10' ? 20 : 120
    return Response.json({
      rows: body.dimensions.includes('query')
        ? []
        : [
            {
              keys: [url],
              clicks,
              impressions: 1000,
              ctr: clicks / 1000,
              position: 8,
            },
          ],
    })
  }
  const sync = () =>
    runReport(
      'issues.sync',
      { project, sources: ['reporting.action-list'] },
      { ...ctx, google: { accessToken: 'fixture', fetch } },
    )
  await sync()
  const [key] = await store.ids('issue-proof-')
  const issue = await store.read(key)
  assert.equal(issue.code, 'fix-decay')
  assert.equal(issue.evidence.metrics.lostClicks, 100)
  assert.equal(issue.traffic.clicks, 20)
  assert.match(issue.trafficKey, /^[a-f0-9]{64}$/)
  assert.equal(issue.actionKey, issue.trafficKey)
  const both = async (day = now) => {
    const local = {
      ...ctx,
      now: day,
      google: {
        accessToken: 'fixture',
        fetch: async () => assert.fail('unexpected provider read'),
      },
    }
    return Promise.all(
      ['issues.next', 'reporting.progress'].map((id) =>
        runReport(id, { project }, local),
      ),
    )
  }
  return { store, issue, key, both, sync }
}

const first = (report) => report.data.today ?? report.data.next[0]
test('daily and weekly choices withhold expired action gaps without rewriting the original observation', async (t) => {
  const { store, key, issue, both, sync } = await setup(t)
  for (const r of await both()) {
    assert.ok(first(r).expectedClicks.high > 0)
    assert.equal(r.data.trafficScope.matched, 1)
    assert.equal(r.data.trafficScope.unverifiedScope, 0)
  }
  for (const r of await both(new Date('2026-12-18T12:00:00Z'))) {
    assert.equal(first(r).expectedClicks, null)
    assert.equal(r.data.trafficScope.excluded, 1)
    assert.doesNotMatch(first(r).why, /had 20 clicks/)
    assert.match(first(r).why, /Refresh reporting.action-list/)
  }
  assert.deepEqual(await store.read(key), issue)
  for (const kind of ['clickGap', 'lostClicks']) {
    await store.write(key, {
      ...issue,
      actionKey: undefined,
      evidence: { ...issue.evidence, metrics: { [kind]: 100 } },
    })
    for (const r of await both()) {
      assert.equal(first(r).expectedClicks, null)
      assert.equal(r.data.trafficScope.matched, 1)
    }
  }
  await sync()
  assert.ok(first((await both())[0]).expectedClicks)
})

test('daily and weekly scope bind new traffic to the saved property, URL set, origin and dates', async (t) => {
  const { store, key, issue, both } = await setup(t)
  for (const patch of [
    { searchConsoleSite: `${origin}/` },
    { searchConsoleSite: undefined },
    { url: 'https://other.example' },
  ]) {
    await store.putProject({ ...settings, ...patch })
    for (const r of await both()) {
      assert.equal(r.data.trafficScope.excluded, 1)
      assert.equal(first(r).expectedClicks, null)
      assert.doesNotMatch(JSON.stringify(r.data.trafficScope), /store\.example/)
    }
  }
  await store.putProject(settings)
  for (const patch of [
    { urls: [`${origin}/changed`] },
    {
      traffic: {
        ...issue.traffic,
        startDate: '2026-11-12',
        endDate: '2026-12-09',
      },
    },
    { traffic: { ...issue.traffic, clicks: 1001 } },
    { traffic: { ...issue.traffic, impressions: 45.5 } },
  ]) {
    await store.write(key, { ...issue, ...patch })
    for (const r of await both()) {
      assert.equal(r.data.trafficScope.excluded, 1)
      assert.equal(first(r).expectedClicks, null)
    }
  }
  await store.write(key, {
    ...issue,
    trafficKey: undefined,
    actionKey: undefined,
  })
  for (const r of await both()) {
    assert.equal(r.data.trafficScope.unverifiedScope, 1)
    assert.match(first(r).why, /had 20 clicks/)
    assert.equal(first(r).expectedClicks, null)
    assert.match(r.coverage.notes.join(' '), /Legacy traffic/)
  }
})
test('conflicting observations quarantine every newly scoped issue for that page until the counts agree', async (t) => {
  const { store, issue, both } = await setup(t)
  const second = {
    ...issue,
    source: 'site.seo-audit',
    code: 'audit-titles',
    actionKey: undefined,
    evidence: { metrics: {}, observation: 'Example' },
    id: 'second',
  }
  for (const patch of [{ clicks: 1 }, { impressions: 800 }]) {
    await store.write('issue-proof-second', {
      ...second,
      traffic: { ...second.traffic, ...patch },
    })
    for (const r of await both()) {
      assert.equal(r.data.trafficScope.matched, 0)
      assert.equal(r.data.trafficScope.conflicting, 2)
      assert.equal(r.data.trafficScope.excluded, 2)
      assert.match(r.coverage.reasons.join(' '), /Conflicting Search Console/)
      assert.equal(first(r).expectedClicks, null)
    }
  }
  await store.write('issue-proof-second', second)
  for (const r of await both()) {
    assert.equal(r.data.trafficScope.conflicting, 0)
    assert.equal(r.data.trafficScope.matched, 2)
  }
})
test('split impressions never turn the cannibalization ordering placeholder into a zero-click estimate', async (t) => {
  const { store, issue, key, both } = await setup(t)
  await store.write(key, {
    ...issue,
    code: 'fix-cannibalization',
    evidence: { metrics: { clickGap: 0 }, observation: 'Two pages appeared' },
  })
  for (const r of await both()) {
    assert.equal(first(r).expectedClicks, null)
    assert.match(first(r).why, /Split impressions/)
  }
})

test('fresh traffic cannot revive the click gap from a historical action snapshot during a mixed sync', async (t) => {
  const { store, both } = await setup(t)
  const target = `${origin}/pricing`
  const snap = await store.save({
    schemaVersion: 1,
    id: 'reporting.action-list',
    coverage: { status: 'complete', reasons: [] },
    data: {
      site,
      window: { startDate: '2025-01-01', endDate: '2025-01-28', days: 28 },
      actions: [
        {
          type: 'quick-win',
          score: 125,
          target,
          evidence: 'Prior query gap',
          action: 'Review headline.',
          verify: 'Check again.',
        },
      ],
    },
    findings: [
      {
        code: 'fix-quick-win',
        severity: 'review',
        url: target,
        observation: 'Prior query gap',
        verify: 'Check again.',
      },
    ],
  })
  const sync = await runReport(
    'issues.sync',
    { project, sources: ['index.inspect'], snapshots: [snap] },
    {
      store,
      now,
      env: {},
      google: {
        accessToken: 'fixture',
        fetch: async (_, init) => {
          assert.deepEqual(JSON.parse(init.body).dimensions, ['page'])
          return Response.json({
            rows: [
              {
                keys: [target],
                clicks: 500,
                impressions: 1000,
                ctr: 0.5,
                position: 9,
              },
            ],
          })
        },
      },
    },
  )
  assert.ok(sync.data)
  for (const r of await both()) {
    const top = first(r)
    assert.equal(top.code, 'fix-quick-win')
    assert.match(top.why, /had 500 clicks/)
    assert.equal(top.evidence.metrics.clickGap, 125)
    assert.equal(top.expectedClicks, null)
  }
})
