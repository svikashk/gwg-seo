// Offline recommendation replay using fictional traffic, GA4 and HubSpot-shaped
// commercial evidence. Run after npm run build. No real account or customer data.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore, runReport } from '../../dist/index.js'

const root = await mkdtemp(join(tmpdir(), 'gwg-decisions-'))
const store = new LocalStore(root)
const project = 'classes'
const origin = 'https://workshops.example'
const dates = { startDate: '2026-11-13', endDate: '2026-12-10' }
let outboundRequests = 0
const fail = async () => {
  outboundRequests++
  throw new Error('Unexpected outbound request')
}
const ctx = {
  store,
  now: new Date('2026-12-13T12:00:00Z'),
  env: {},
  fetch: fail,
}
const original = globalThis.fetch
globalThis.fetch = fail
try {
  await store.putProject({
    name: project,
    url: origin,
    analyticsProperty: '123456',
    conversionEvent: 'request_demo',
  })
  for (const [id, clicks] of [
    ['guide', 149],
    ['pricing', 109],
    ['syllabus', 130],
  ]) {
    await store.write('issue-classes-' + id, {
      id,
      project,
      source: 'site.seo-audit',
      code: 'audit-titles',
      family: 'snippet',
      severity: 'review',
      urls: [origin + '/' + id],
      evidence: { observation: 'Fictional short title', metrics: {} },
      change: 'Name the course in the title',
      verification: 'Check the live title',
      status: 'open',
      deterministic: true,
      traffic: { ...dates, clicks, impressions: 1100 },
      history: [],
      checkpoints: [],
    })
  }
  const base = await runReport('issues.next', { project }, ctx)
  assert.equal(base.data.today.id, 'guide')
  const inputRows = [
    ['/guide', 'Organic Search', 1],
    ['/pricing', 'Organic Search', 3],
    ['/guide', 'Paid Search', 300],
  ]
  const events = async (rows, total = rows.length) =>
    runReport(
      'analytics.conversions',
      { project, ...dates },
      {
        ...ctx,
        google: {
          accessToken: 'fixture',
          fetch: async () =>
            Response.json({
              rowCount: total,
              rows: rows.map(([path, channel, count]) => ({
                dimensionValues: [path, 'google', channel].map((value) => ({
                  value,
                })),
                metricValues: [{ value: String(count) }, { value: '0' }],
              })),
            }),
        },
      },
    )
  const offline = {
    complete: true,
    contacts: ['guide', 'pricing'].map((path, i) => ({
      id: 'contact' + i,
      createdAt: '2026-11-22T00:00:00Z',
      source: 'ORGANIC_SEARCH',
      landingPage: origin + '/' + path,
      stage: 'sql',
      dealIds: ['deal' + i],
    })),
    deals: ['won', 'open'].map((status, i) => ({
      id: 'deal' + i,
      status,
      currency: 'USD',
      amount: i ? 8000 : 500,
    })),
  }
  const pipeline = async (data) =>
    runReport(
      'crm.organic-pipeline',
      { organicOnly: true, offline: data, ...dates },
      ctx,
    )
  const crm = await pipeline(offline)
  const incomplete = await pipeline({
    ...offline,
    deals: offline.deals.slice(0, 1),
  })
  const results = []
  const check = async (name, report, metric, expected) => {
    const snapshot = await store.save(report)
    const commercial = {
      snapshot,
      metric,
      ...(metric === 'organic-events' ? { singleOrigin: origin } : {}),
    }
    const full = await runReport('issues.next', { project, commercial }, ctx)
    const limited = await runReport(
      'issues.next',
      { project, commercial, alternates: 0 },
      ctx,
    )
    const { decision, uniqueObserved, applied } = full.data.commercial
    assert.deepEqual(limited.data.commercial, full.data.commercial)
    assert.equal(limited.data.today.id, decision.selectedId)
    assert.deepEqual(
      [
        decision.status,
        decision.halfId,
        decision.selectedId,
        decision.sensitive,
        uniqueObserved,
      ],
      expected,
      name,
    )
    assert.equal(decision.baseId, 'guide')
    assert.equal(
      full.data.alternates[0].id,
      decision.status === 'first-unmatched' ? 'pricing' : 'syllabus',
    )
    assert.equal(applied, decision.status !== 'no-comparison')
    results.push({ name, metric, decision, uniqueObserved })
  }
  await check('event disagreement', await events(inputRows), 'organic-events', [
    'changed-first',
    'guide',
    'pricing',
    true,
    4,
  ])
  await check(
    'no guide measurement',
    await events([inputRows[1], ['/syllabus', 'Organic Search', 0]]),
    'organic-events',
    ['first-unmatched', 'guide', 'guide', null, 3],
  )
  await check(
    'missing event rows',
    await events(inputRows, 4),
    'organic-events',
    ['no-comparison', null, 'guide', null, null],
  )
  await check('open value', crm, 'qualified-open-pipeline', [
    'changed-first',
    'pricing',
    'pricing',
    false,
    8000,
  ])
  await check('closed value', crm, 'won-revenue', [
    'same-first',
    'guide',
    'guide',
    false,
    500,
  ])
  await check('missing deal', incomplete, 'qualified-open-pipeline', [
    'no-comparison',
    null,
    'guide',
    null,
    null,
  ])
  await check('contact counts still usable', incomplete, 'qualified-contacts', [
    'same-first',
    'guide',
    'guide',
    false,
    2,
  ])
  assert.deepEqual(
    (await runReport('issues.next', { project }, ctx)).data,
    base.data,
  )
  assert.equal(outboundRequests, 0)
  console.log(
    JSON.stringify(
      {
        fixture: true,
        dates,
        base: base.data.today.id,
        outboundRequests,
        results,
      },
      null,
      2,
    ),
  )
} finally {
  globalThis.fetch = original
  await rm(root, { recursive: true, force: true })
}
