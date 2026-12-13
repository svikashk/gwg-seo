import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalStore, runReport } from '../dist/index.js'
import { today } from '../dist/priority-setup.js'

const origin = 'https://store.example'
const project = 'scope'
const dates = { startDate: '2026-11-13', endDate: '2026-12-10' }
const settings = {
  name: project,
  url: origin,
  analyticsProperty: '123456',
  conversionEvent: 'Request_Demo',
}
function events() {
  return ['guide', 'pricing'].map((page, i) => ({
    dimensionValues: [`/${page}`, 'google', 'Organic Search'].map((value) => ({
      value,
    })),
    metricValues: [{ value: i ? '10' : '1' }, { value: '0' }],
  }))
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'priority-scope-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new LocalStore(root)
  await store.putProject(settings)
  for (const [id, clicks] of [
    ['guide', 120],
    ['pricing', 100],
  ]) {
    await store.write(`issue-scope-${id}`, {
      id,
      project,
      source: 'site.seo-audit',
      code: 'audit-titles',
      family: 'snippet',
      severity: 'review',
      urls: [`${origin}/${id}`],
      evidence: { observation: 'Short title.', metrics: {} },
      status: 'open',
      deterministic: true,
      traffic: { clicks, impressions: 1200, ...dates },
      verification: 'Inspect page',
      change: 'Review title',
      history: [],
      checkpoints: [],
    })
  }
  const ctx = { store, now: new Date('2026-12-13T12:00:00Z'), env: {} }
  const next = async (report, metric = 'organic-events') => {
    const snapshot = await store.save(report)
    return (
      await runReport(
        'issues.next',
        {
          project,
          commercial: {
            snapshot,
            metric,
            ...(metric === 'organic-events' ? { singleOrigin: origin } : {}),
          },
        },
        ctx,
      )
    ).data
  }
  const ga = async () =>
    runReport(
      'analytics.conversions',
      { project, ...dates },
      {
        ...ctx,
        google: {
          accessToken: 'fixture',
          fetch: async () => Response.json({ rows: events(), rowCount: 2 }),
        },
      },
    )
  const crm = async () =>
    runReport(
      'crm.organic-pipeline',
      {
        organicOnly: true,
        qualifiedStage: 'sql',
        ...dates,
        offline: {
          complete: true,
          contacts: ['guide', 'pricing', 'pricing'].map((page, i) => ({
            id: `c${i}`,
            createdAt: '2026-11-15T12:00:00Z',
            source: 'ORGANIC_SEARCH',
            landingPage: `${origin}/${page}`,
            stage: i ? 'sql' : 'lead',
            dealIds: [`d${i}`],
          })),
          deals: ['won', 'open', 'open'].map((status, i) => ({
            id: `d${i}`,
            status,
            currency: 'USD',
            amount: 100,
          })),
        },
      },
      ctx,
    )
  return { ctx, store, next, ga, crm }
}
test('GA4 snapshots must retain row-count proof and reconcile totals with distinct organic dimensions', async (t) => {
  const { ga, next } = await fixture(t)
  const report = await ga()
  const ok = await next(report)
  assert.equal(ok.commercial.applied, true, ok.commercial.reason)
  assert.equal(ok.today.id, 'pricing')
  assert.equal(ok.today.commercialEvidence.startDate, dates.startDate)
  assert.match(ok.today.why, /One person can trigger multiple occurrences/)
  for (const change of [
    (d) => delete d.rowCountKnown,
    (d) => (d.rowCountKnown = false),
    (d) => (d.countScope = 'returned-rows'),
    (d) => d.returnedRows--,
    (d) => d.byChannel[0].count++,
    (d) => d.totals.count++,
    (d) => (d.rows[0].channel = 'other'),
    (d) => (d.rows[0].sessionSource = '(other)'),
    (d) => (d.eventName = 'request_demo'),
    (d) => (d.rows[0].landingPage = '/users/private'),
    (d) => {
      d.rows.push({ ...d.rows[0] })
      d.totalRows++
      d.returnedRows++
      d.byChannel[0].count += 10
      d.totals.count += 10
    },
  ]) {
    const edited = structuredClone(report)
    change(edited.data)
    const r = await next(edited)
    assert.equal(r.commercial.applied, false, String(change))
    assert.equal(r.today.id, 'guide')
    assert.equal(r.today.commercialEvidence, undefined)
  }
})
test('CRM rows require the organic source, consistent stages, complete contacts and reconciled money', async (t) => {
  const { crm, next } = await fixture(t)
  const report = await crm()
  const metric = 'qualified-open-pipeline'
  const ok = await next(report, metric)
  assert.equal(ok.commercial.applied, true, ok.commercial.reason)
  assert.equal(ok.today.commercialEvidence.observed, 200)
  for (const change of [
    (d) => d.contactsAnalyzed++,
    (d) => (d.bySource[0].source = 'PAID_SEARCH'),
    (d) => d.bySource[0].contacts++,
    (d) => (d.contactsRead = 1),
    (d) => (d.qualifiedStage = 'customer'),
    (d) => d.landingPages[0].contacts++,
    (d) => (d.landingPages[0].qualifiedOpenPipeline = 999),
    (d) => (d.landingPages.find((r) => r.openDeals > 0).openDeals = 0),
    (d) => (d.evidence.missingDeals = 1),
    (d) => (d.landingPages[0].unknownStatusDeals = 1),
  ]) {
    const edited = structuredClone(report)
    change(edited.data)
    const r = await next(edited, metric)
    assert.equal(r.commercial.applied, false, String(change))
    assert.equal(r.today.id, 'guide')
  }
  const contacts = structuredClone(report)
  contacts.data.evidence.incompleteDeals = true
  contacts.data.evidence.incompleteAmounts = true
  assert.equal((await next(contacts, metric)).commercial.applied, false)
  assert.equal(
    (await next(contacts, 'qualified-contacts')).commercial.applied,
    true,
  )
})
test('scope skips sitewide checks and absent traffic on mixed ledgers, but supports projects without Search Console', async (t) => {
  const { ga, next, store } = await fixture(t)
  const report = await ga()
  const page = await store.read('issue-scope-pricing')
  for (const code of [
    'audit-search-crawlers',
    'audit-answer-crawlers',
    'audit-sitemap',
    'audit-redirects',
  ]) {
    await store.write('issue-scope-pricing', { ...page, code })
    const r = await next(report)
    assert.equal(r.commercial.applied, false)
    assert.deepEqual(r.commercial.excluded, { scope: 1 })
    assert.match(r.alternates[0].why, /lacks one attributable landing page/)
  }
  delete page.traffic
  await store.write('issue-scope-pricing', page)
  const mixed = await next(report)
  assert.deepEqual(mixed.commercial.excluded, { traffic: 1 })
  assert.equal(mixed.commercial.applied, false)
  const guide = await store.read('issue-scope-guide')
  delete guide.traffic
  await store.write('issue-scope-guide', guide)
  assert.equal((await next(report)).commercial.applied, true)
  await store.putProject({
    ...settings,
    searchConsoleSite: 'sc-domain:store.example',
  })
  const unmeasured = await next(report)
  assert.equal(unmeasured.commercial.applied, false)
  assert.deepEqual(unmeasured.commercial.excluded, { traffic: 2 })
})
test('GA4 guided consent names exact dates and scope and expires when the saved event changes', async (t) => {
  const { ctx, store } = await fixture(t)
  let calls = 0
  const options = {
    ...ctx,
    google: {
      accessToken: 'fixture',
      fetch: async () => {
        calls++
        return Response.json({ rows: events() })
      },
    },
  }
  const stale = await today(project, options, async (q) => {
    if (q.startsWith('What')) return '2'
    assert.match(q, /Request_Demo/)
    assert.match(q, /only https:\/\/store\.example/)
    assert.match(q, /2026-11-13 through 2026-12-10/)
    await store.putProject({ ...settings, conversionEvent: 'new_goal' })
    return 'yes'
  })
  assert.equal(calls, 0)
  assert.equal(stale.data.today.id, 'guide')
  assert.match(stale.data.summary, /changed/)
  await store.putProject(settings)
  const answers = ['2', 'y']
  const missing = await today(project, options, async () => answers.shift())
  assert.equal(calls, 1)
  assert.deepEqual(await store.ids('snapshot-'), [])
  assert.equal(missing.data.today.id, 'guide')
  assert.match(missing.data.summary, /complete event breakdown/)
})
test('CRM guided choice confirms host, measure, attribution and dates before applying the comparison', async (t) => {
  const { ctx, store, crm } = await fixture(t)
  const snapshot = await store.save(await crm())
  for (const answer of ['', 'n', 'yes']) {
    const questions = []
    const replies = ['4', snapshot, answer]
    const result = await today(project, ctx, async (q) => {
      questions.push(q)
      return replies.shift()
    })
    assert.equal(questions.length, 3)
    assert.match(questions[2], /USD sql qualified open pipeline/)
    assert.match(questions[2], /first-contact deal credit/)
    assert.match(questions[2], /store\.example/)
    assert.match(questions[2], /2026-11-13 through 2026-12-10/)
    assert.equal(result.data.today.id, answer === 'yes' ? 'pricing' : 'guide')
  }
  assert.deepEqual(await store.ids('snapshot-'), [snapshot])
})

test('today ranks with one recent 28-day period and preserves earlier measurements in storage', async (t) => {
  const { ctx, store, ga } = await fixture(t)
  const original = await store.read('issue-scope-guide')
  const fresh = await runReport('issues.next', { project }, ctx)
  assert.equal(fresh.coverage.status, 'complete')
  assert.equal(fresh.data.trafficScope.matched, 2)
  assert.equal(fresh.data.today.id, 'guide')
  assert.ok(fresh.coverage.notes.length)
  const snapshot = await store.save(await ga())
  for (const window of [
    { startDate: '2026-09-01', endDate: '2026-09-28' },
    { startDate: '2026-11-12', endDate: '2026-12-09' },
    { startDate: '2026-11-14', endDate: '2026-12-11' },
    { startDate: '2026-11-14', endDate: '2026-12-10' },
    { startDate: '2026-11-14', endDate: 'invalid' },
  ]) {
    const old = {
      ...original,
      traffic: { ...original.traffic, ...window, clicks: 10000 },
    }
    await store.write('issue-scope-guide', old)
    const r = await runReport(
      'issues.next',
      {
        project,
        commercial: {
          snapshot,
          metric: 'organic-events',
          singleOrigin: origin,
        },
      },
      ctx,
    )
    assert.equal(r.data.today.id, 'pricing')
    assert.equal(r.coverage.status, 'partial')
    assert.equal(r.data.trafficScope.excluded, 1)
    assert.equal(r.data.commercial.applied, false)
    assert.equal(r.data.alternates[0].expectedClicks, null)
    assert.doesNotMatch(r.data.alternates[0].why, /10000 clicks/)
    assert.deepEqual(await store.read('issue-scope-guide'), old)
  }
})

test('first use from today separates event discovery, choice and permission to save evidence', async (t) => {
  const { ctx, store } = await fixture(t)
  const unset = { ...settings, conversionEvent: undefined }
  await store.putProject(unset)
  let reads = 0
  ctx.google = {
    accessToken: 'fixture',
    fetch: async (_url, init) => {
      reads++
      const body = JSON.parse(init.body)
      if (body.dimensionFilter)
        assert.equal(
          body.dimensionFilter.filter.stringFilter.value,
          'Request_Demo',
        )
      return Response.json({
        rowCount: 2,
        rows: body.dimensionFilter
          ? events()
          : ['page_view', 'Request_Demo'].map((value, i) => ({
              dimensionValues: [{ value }],
              metricValues: [{ value: i ? '11' : '400' }, { value: '0' }],
            })),
      })
    },
  }
  const run = async (...answers) => {
    const result = await today(project, ctx, async (q) => {
      if (q.startsWith('What should'))
        assert.match(q, /Choose the completed GA4 action/)
      if (q.includes('business label'))
        assert.match(q, /Organic Search accounted for 11/)
      return answers.shift()
    })
    assert.deepEqual(answers, [])
    return result.data
  }
  assert.equal((await run('2', 'n')).today.id, 'guide')
  assert.equal(reads, 0)
  const preview = ['2', 'yes', '2', 'Booked demo']
  assert.equal((await run(...preview, 'no')).today.id, 'guide')
  assert.equal(reads, 2)
  assert.equal((await store.project(project)).conversionEvent, undefined)
  assert.equal((await run(...preview, 'yes', 'no')).today.id, 'guide')
  assert.equal(reads, 4)
  assert.equal((await store.project(project)).conversionLabel, 'Booked demo')
  assert.deepEqual(await store.ids('snapshot-'), [])
  await store.putProject(unset)
  const ranked = await run(...preview, 'yes', 'yes')
  assert.equal(reads, 7)
  assert.equal(ranked.today.id, 'pricing')
  assert.equal(ranked.commercial.applied, true)
  assert.equal((await store.ids('snapshot-')).length, 1)
})
test('today withholds the snapshot if the project changes during the GA4 read', async (t) => {
  const { ctx, store } = await fixture(t)
  ctx.google = {
    accessToken: 'fixture',
    fetch: async () => {
      await store.putProject({ ...settings, analyticsProperty: '456' })
      return Response.json({ rowCount: 2, rows: events() })
    },
  }
  const answers = ['2', 'yes']
  const result = await today(project, ctx, async () => answers.shift())
  assert.match(result.data.summary, /changed during/)
  assert.deepEqual(await store.ids('snapshot-'), [])
})
