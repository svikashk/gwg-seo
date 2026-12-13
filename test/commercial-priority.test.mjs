import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LocalStore, runReport } from '../dist/index.js'

const origin = 'https://store.example'
const dates = { startDate: '2026-11-13', endDate: '2026-12-10' }
const project = 'shop'
const now = new Date('2026-12-13T13:00:00Z')
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-priority-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new LocalStore(dir)
  await store.putProject({
    name: project,
    url: origin,
    analyticsProperty: '123456',
    conversionEvent: 'request_demo',
  })
  for (const [id, clicks] of [
    ['guide', 120],
    ['missing', 110],
    ['pricing', 100],
    ['ignored', 900],
  ]) {
    await store.write(`issue-shop-${id}`, {
      id,
      project,
      source: 'site.seo-audit',
      code: 'short-title',
      family: 'snippet',
      severity: 'review',
      urls: [`${origin}/${id}`],
      evidence: { observation: 'Only one word', metrics: {} },
      change: 'Rewrite',
      verification: 'Inspect',
      status: id === 'ignored' ? 'dismissed' : 'open',
      deterministic: true,
      traffic: { clicks, impressions: 1200, ...dates },
      history: [],
      checkpoints: [],
    })
  }
  const ctx = { store, now }
  const next = async (commercial, format = 'json') =>
    (await runReport('issues.next', { project, commercial, format }, ctx)).data
  return { ctx, next, store }
}
async function ga(ctx) {
  const rows = [
    ['/guide', 'google', 'Organic Search', 1],
    ['/guide', 'bing', 'Paid Search', 100],
    ['/pricing', 'bing', 'Organic Search', 3],
    ['/pricing', 'google', 'Organic Search', 7],
    ['/ignored', 'google', 'Organic Search', 50],
  ].map(([path, src, group, count]) => ({
    dimensionValues: [path, src, group].map((value) => ({ value })),
    metricValues: [{ value: String(count) }, { value: '0' }],
  }))
  return runReport(
    'analytics.conversions',
    { project, ...dates },
    {
      ...ctx,
      google: {
        accessToken: 'test',
        fetch: async () => Response.json({ rows, rowCount: rows.length }),
      },
    },
  )
}
test('confirmed event uses organic occurrences and observed slots only, preserves scenarios and CSV evidence', async (t) => {
  const { ctx, store, next } = await setup(t)
  const base = await next()
  const snapshot = await store.save(await ga(ctx))
  const input = { metric: 'organic-events', singleOrigin: origin, snapshot }
  const r = await next(input, 'csv')
  assert.equal(r.commercial.applied, true, r.commercial.reason)
  assert.equal(r.today.id, 'pricing')
  assert.deepEqual(
    r.alternates.map((a) => a.id),
    ['missing', 'guide'],
  )
  assert.equal(r.today.commercialEvidence.observed, 10)
  assert.equal(r.today.commercialEvidence.baseRank, 3)
  assert.equal(r.today.commercialEvidence.weight, 2)
  assert.equal(r.alternates[1].commercialEvidence.observed, 1)
  assert.equal(r.alternates[0].commercialEvidence, undefined)
  assert.equal(r.today.score, base.alternates[1].score)
  assert.deepEqual(r.today.expectedClicks, base.alternates[1].expectedClicks)
  assert.match(r.rendered, /request_demo occurrences/)
  assert.ok((await next(input, 'markdown')).rendered.includes(snapshot))
  assert.deepEqual(await next(), base)
})
test('incomplete, wrong event, different host, stale, invalid and missing data withhold reordering', async (t) => {
  const { ctx, store, next } = await setup(t)
  const report = await ga(ctx)
  for (const mod of [
    { eventName: 'purchase' },
    { property: '98765' },
    { thresholded: true },
    { sampled: true },
    { truncated: true },
    { groupedOther: true },
    { totalRows: 100 },
    { startDate: '2026-10-13', endDate: '2026-11-09' },
    { rows: null },
  ]) {
    const snapshot = await store.save({
      ...report,
      data: { ...report.data, ...mod },
    })
    const r = await next({
      metric: 'organic-events',
      singleOrigin: origin,
      snapshot,
    })
    assert.equal(r.commercial.applied, false)
    assert.equal(r.today.id, 'guide')
  }
  const snapshot = await store.save(report)
  for (const singleOrigin of [undefined, 'https://other.example']) {
    assert.equal(
      (await next({ metric: 'organic-events', snapshot, singleOrigin }))
        .commercial.applied,
      false,
    )
  }
  await assert.rejects(
    next({ metric: 'organic-events', snapshot: 'project-shop' }),
  )
  assert.equal(
    (
      await next({
        metric: 'organic-events',
        snapshot: 'snapshot-1234567890123-aaaa1234',
      })
    ).commercial.applied,
    false,
  )
  const issue = await store.read('issue-shop-guide')
  for (const patch of [
    { urls: [`${origin}/guide`, `${origin}/missing`] },
    { urls: [`${origin}/guide?q=x`] },
    { urls: ['https://other.example/guide'] },
    { traffic: { ...issue.traffic, endDate: '2026-12-09' } },
  ]) {
    await store.write('issue-shop-guide', { ...issue, ...patch })
    const r = await next({
      metric: 'organic-events',
      snapshot,
      singleOrigin: origin,
    })
    assert.equal(r.commercial.pages, 1)
    assert.equal(r.commercial.applied, false)
    // A malformed 27-day window cannot supply the base traffic score either.
    // The issue named missing has 110 clicks, ahead of pricing at 100.
    // Its absent GA4 row must not demote it when the guide loses GSC evidence.
    assert.equal(r.today.id, patch.traffic ? 'missing' : 'guide')
    if (patch.traffic) assert.equal(r.trafficScope.excluded, 1)
  }
})
test('organic CRM contact cohorts separate qualification, pipeline and won value with incomplete data safeguards', async (t) => {
  const { ctx, store, next } = await setup(t)
  const offline = {
    complete: true,
    contacts: ['guide', 'pricing', 'pricing'].map((path, i) => ({
      id: `contact${i}`,
      createdAt: '2026-11-22T00:00:00Z',
      source: 'ORGANIC_SEARCH',
      landingPage: `${origin}/${path}/`,
      stage: i ? 'sql' : 'lead',
      dealIds: [`deal${i}`],
    })),
    deals: ['won', 'open', 'open'].map((status, i) => ({
      id: `deal${i}`,
      status,
      currency: 'USD',
      amount: 500,
    })),
  }
  const save = async (changes = {}) =>
    store.save(
      await runReport(
        'crm.organic-pipeline',
        { offline, organicOnly: true, ...dates, ...changes },
        ctx,
      ),
    )
  const snapshot = await save()
  for (const [metric, value] of [
    ['qualified-contacts', 2],
    ['qualified-open-pipeline', 1000],
    ['won-revenue', 500],
  ]) {
    const r = await next({ metric, snapshot })
    assert.equal(r.commercial.applied, true, r.commercial.reason)
    assert.equal(r.today.id, metric === 'won-revenue' ? 'guide' : 'pricing')
    assert.equal(r.today.commercialEvidence.observed, value)
  }
  for (const patch of [
    { organicOnly: false },
    { offline: { ...offline, complete: false } },
    { offline: { ...offline, deals: offline.deals.slice(0, 2) } },
    {
      offline: {
        ...offline,
        deals: offline.deals.map((d, i) => (i ? d : { ...d, currency: 'EUR' })),
      },
    },
  ]) {
    const r = await next({
      metric: 'qualified-open-pipeline',
      snapshot: await save(patch),
    })
    assert.equal(r.commercial.applied, false)
  }
})

test('guided priorities require consent, do not read GA4 on skip and retain the baseline on failure', async (t) => {
  const { today } = await import('../dist/priority-setup.js')
  const { ctx, store } = await setup(t)
  let calls = 0
  const run = async (...answers) =>
    today(
      project,
      {
        ...ctx,
        google: {
          accessToken: 'fixture',
          fetch: async (_url, options) => {
            calls++
            assert.equal(
              JSON.parse(options.body).dimensionFilter.filter.stringFilter
                .value,
              'request_demo',
            )
            return new Response('unavailable', { status: 403 })
          },
        },
      },
      answers.length ? async () => answers.shift() : undefined,
    )
  for (const choices of [[], [''], ['2', 'n'], ['3', '']])
    assert.equal((await run(...choices)).data.today.id, 'guide')
  assert.equal(calls, 0)
  const unavailable = await run('2', 'yes')
  assert.equal(calls, 1)
  assert.equal(unavailable.data.today.id, 'guide')
  assert.match(unavailable.data.summary, /Kept the original/)
  assert.equal((await store.ids('snapshot-')).length, 0)
  await assert.rejects(run('4', 'project-shop'), /snapshot ID/)
})
test('guided priorities show the selected action, require single-origin consent and reuse the saved GA4 report', async (t) => {
  const { today } = await import('../dist/priority-setup.js')
  const { ctx, store } = await setup(t)
  const questions = []
  const responses = ['2', 'y']
  const result = await today(
    project,
    {
      ...ctx,
      google: {
        accessToken: 'fixture',
        fetch: async () =>
          Response.json({
            rowCount: 2,
            rows: ['guide', 'pricing'].map((path, i) => ({
              dimensionValues: [`/${path}`, 'google', 'Organic Search'].map(
                (value) => ({ value }),
              ),
              metricValues: [{ value: i ? '8' : '1' }, { value: '0' }],
            })),
          }),
      },
    },
    async (q) => {
      questions.push(q)
      return responses.shift()
    },
  )
  assert.match(questions[0], /request_demo/)
  assert.match(questions[1], /only https:\/\/store.example/)
  assert.equal(result.data.today.id, 'pricing')
  assert.deepEqual(await store.ids('snapshot-'), [
    result.data.commercial.snapshot,
  ])
})
