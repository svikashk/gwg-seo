import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  briefReport,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'

const project = 'course'
const origin = 'https://course.example'
const dates = { startDate: '2026-11-13', endDate: '2026-12-10' }
const metric = 'qualified-icp'
const rule = { industries: ['Education', 'Software'], qualifiedStage: 'sql' }
const privateData =
  /private-contact|private-query|software|education|retail|private-segment/i
const picks = (data) => [data.today, ...data.alternates]
const ranks = (data) => picks(data).map((row) => row.id)
const evidence = (data, id) =>
  picks(data).find((row) => row.id === id).commercialEvidence
const groups = (d) => [d.totals, d.bySource[0], ...d.landingPages]
const page = (d, path) => d.landingPages.find((row) => row.path === path)
const contact = (id, path, industry, stage, source = 'ORGANIC_SEARCH') => ({
  id: `private-contact-${id}`,
  createdAt: '2026-11-23T12:03:22Z',
  landingPage: `${origin + path}?ref=private-query`,
  source,
  industry,
  stage,
  dealIds: [],
})
const contacts = [
  contact('a', '/guide', 'Retail', 'customer'),
  contact('b', '/guide', 'Software', 'lead'),
  contact('c', '/guide', 'Education', 'sql', 'PAID_SEARCH'),
  contact('d', '/pricing', ' software ', 'sql'),
  contact('e', '/pricing/', 'EDUCATION', 'opportunity'),
  contact('f', '/pricing', 'Retail', 'sql'),
]
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-fit-'))
  const outbound = t.mock.method(globalThis, 'fetch', async () =>
    assert.fail('Offline priority checks must never contact a provider.'),
  )
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    assert.equal(outbound.mock.callCount(), 0)
  })
  const store = new LocalStore(root)
  await store.putProject({ name: project, url: origin })
  for (const [id, path, clicks] of [
    ['guide', '/guide', 120],
    ['demo', '/demo', 110],
    ['title', '/pricing', 100],
    ['link', '/pricing/', 90],
  ]) {
    await store.write(`issue-${project}-${id}`, {
      id,
      project,
      code: id,
      source: 'site.seo-audit',
      severity: 'review',
      family: 'snippet',
      status: 'open',
      urls: [origin + path],
      change: 'Review the title',
      verification: 'Inspect the page',
      evidence: { observation: 'Short title', metrics: {} },
      history: [],
      checkpoints: [],
      deterministic: true,
      traffic: { clicks, impressions: 1100, ...dates },
    })
  }
  const ctx = {
    store,
    now: new Date('2026-12-13T03:00:00Z'),
    env: {},
    fetch: globalThis.fetch,
  }
  const configure = (customerFit) =>
    runReport(
      'project.profile',
      {
        project,
        action: 'set',
        idealCustomers: ['private-segment'],
        customerFit,
      },
      ctx,
    )
  const report = (rows = contacts, params = {}) =>
    runReport(
      'crm.organic-pipeline',
      {
        offline: { contacts: rows, deals: [], complete: true },
        ...dates,
        qualifiedStage: 'sql',
        icpIndustries: ['software', ' EDUCATION '],
        organicOnly: true,
        ...params,
      },
      ctx,
    )
  const snapshot = (r) => store.save(r)
  const run = (id, m = metric) =>
    runReport(
      'issues.next',
      {
        project,
        alternates: 10,
        ...(id ? { commercial: { snapshot: id, metric: m } } : {}),
      },
      ctx,
    )
  const next = async (id, m) => (await run(id, m)).data
  return { configure, report, snapshot, next, run, store }
}
function withheld(data, base, label = '') {
  assert.equal(data.commercial.applied, false, label)
  assert.deepEqual(ranks(data), ranks(base), label)
  assert.equal(data.commercial.uniqueObserved, null, label)
  assert.ok(
    picks(data).every((item) => !item.commercialEvidence),
    label,
  )
  assert.ok(data.commercial.reason, label)
}
test('customer fit ranks the intersection of industry and qualification, counts shared pricing evidence once and keeps the original ledger private', async (t) => {
  const { configure, report, snapshot, run, next, store } = await fixture(t)
  await configure(rule)
  const base = await next()
  assert.deepEqual(ranks(base), ['guide', 'demo', 'title', 'link'])
  const saved = await report()
  const d = saved.data
  assert.equal(d.contactsRead, 6)
  assert.equal(d.contactsAnalyzed, 5)
  assert.equal(d.totals.qualifiedIcp, 2)
  assert.equal(d.totals.qualifiedIcpUnknown, 0)
  assert.equal(page(d, '/guide').qualified, 1)
  assert.equal(page(d, '/guide').icpMatches, 1)
  assert.equal(page(d, '/guide').qualifiedIcp, 0)
  assert.equal(page(d, '/pricing').qualifiedIcp, 2)
  assert.equal(d.customerFit.version, 1)
  assert.equal(d.customerFit.qualifiedStage, 'sql')
  assert.equal(d.customerFit.industryCount, 2)
  assert.ok(d.customerFit.fingerprint)
  const id = await snapshot(saved)
  const result = await run(id)
  const data = result.data
  const c = data.commercial
  assert.equal(c.applied, true, c.reason)
  assert.equal(c.metric, metric)
  assert.deepEqual(c.customerFit, d.customerFit)
  assert.equal(c.pages, 2)
  assert.equal(c.matched, 3)
  assert.equal(c.sharedPages, 1)
  assert.equal(c.uniqueObserved, 2)
  assert.deepEqual(ranks(data), ['title', 'demo', 'link', 'guide'])
  assert.equal(evidence(data, 'title').observed, 2)
  assert.equal(evidence(data, 'title').countOnce, 2)
  assert.equal(evidence(data, 'link').countOnce, null)
  assert.equal(evidence(data, 'guide').observed, 0)
  assert.equal(evidence(data, 'demo'), undefined)
  for (const r of [saved, result]) {
    for (const fmt of ['json', 'markdown', 'html', 'csv', 'evidence-csv'])
      assert.doesNotMatch(renderReport(r, fmt), privateData)
    assert.doesNotMatch(JSON.stringify(briefReport(r)), privateData)
  }
  assert.deepEqual(await next(), base)
  assert.deepEqual(await store.ids('snapshot-'), [id])
})

test('uncertain customer fit holds only the affected landing in place and preserves confirmed zero evidence', async (t) => {
  const { configure, report, snapshot, next } = await fixture(t)
  await configure(rule)
  // Unknown industry on a lead below SQL and unknown stage on a retail
  // contact are both conclusive exclusions from the joint measure.
  const known = [
    ...contacts,
    contact('lead', '/guide', undefined, 'lead'),
    contact('other', '/guide', 'Retail', undefined),
  ]
  for (const [industry, stage] of [
    [undefined, 'sql'],
    ['Software', undefined],
    [undefined, undefined],
    ['(not set)', 'opportunity'],
  ]) {
    const r = await report([
      ...known,
      contact('confirmed', '/demo', 'software', 'sql'),
      contact('maybe', '/demo', industry, stage),
    ])
    const d = r.data
    assert.equal(page(d, '/guide').qualifiedIcpUnknown, 0)
    assert.equal(page(d, '/demo').qualifiedIcp, 1)
    assert.equal(page(d, '/demo').qualifiedIcpUnknown, 1)
    assert.equal(d.totals.qualifiedIcpUnknown, 1)
    const data = await next(await snapshot(r))
    assert.equal(data.commercial.applied, true, data.commercial.reason)
    assert.equal(data.commercial.excluded.fit, 1)
    assert.equal(data.commercial.uniqueObserved, 2)
    assert.equal(evidence(data, 'guide').observed, 0)
    assert.equal(evidence(data, 'demo'), undefined)
    assert.deepEqual(ranks(data), ['title', 'demo', 'link', 'guide'])
  }
  const partial = await report([
    ...known,
    contact('maybe', '/pricing', 'Software', undefined),
  ])
  const limited = await next(await snapshot(partial))
  assert.equal(limited.commercial.applied, false)
  assert.equal(limited.commercial.excluded.fit, 2)
  assert.equal(limited.commercial.pages, 1)
  assert.equal(limited.commercial.uniqueObserved, 0)
  assert.equal(evidence(limited, 'title'), undefined)
  assert.equal(evidence(limited, 'link'), undefined)
  assert.deepEqual(ranks(limited), ranks(await next()))
})

test('customer fit requires the saved rule and handles changed, removed and legacy definitions without guessing from prose', async (t) => {
  const { configure, report, snapshot, next } = await fixture(t)
  const r = await report()
  const id = await snapshot(r)
  const base = await next()
  withheld(await next(id), base)
  await configure(rule)
  assert.equal((await next(id)).commercial.applied, true)
  for (const customerFit of [
    { ...rule, industries: ['Software', 'Retail'] },
    { ...rule, qualifiedStage: 'mql' },
    null,
  ]) {
    await configure(customerFit)
    withheld(await next(id), base)
    assert.equal(
      (await next(id, 'qualified-contacts')).commercial.applied,
      true,
    )
  }
  await configure({
    industries: [' SOFTWARE ', 'education'],
    qualifiedStage: 'sql',
  })
  assert.equal((await next(id)).commercial.applied, true)
  for (const params of [
    { qualifiedStage: 'mql' },
    { icpIndustries: undefined },
    { icpIndustries: ['software', 'retail'] },
    { organicOnly: false },
  ]) {
    const different = await report(contacts, params)
    withheld(
      await next(await snapshot(different)),
      base,
      JSON.stringify(params),
    )
  }
  const old = structuredClone(r)
  delete old.data.customerFit
  for (const row of groups(old.data)) delete row.qualifiedIcpUnknown
  const previous = await snapshot(old)
  withheld(await next(previous), base)
  assert.equal(
    (await next(previous, 'qualified-contacts')).commercial.applied,
    true,
  )
})

test('customer fit rejects altered definitions, inconsistent intersections and truncated landing evidence', async (t) => {
  const { configure, report, snapshot, next } = await fixture(t)
  await configure(rule)
  const base = await next()
  const original = await report()
  for (const change of [
    (d) => d.customerFit.industryCount++,
    (d) => d.customerFit.version++,
    (d) => (d.customerFit.qualifiedStage = 'mql'),
    (d) => (d.customerFit.fingerprint = '0'.repeat(64)),
    (d) => (d.evidence.incompleteContacts = true),
    (d) => d.landingPages.pop(),
    (d) => d.totals.qualifiedIcp--,
    (d) => d.bySource[0].icpUnknown++,
    (d) => d.bySource[0].icpMatches--,
    (d) => d.bySource[0].qualifiedIcpUnknown++,
    (d) => delete d.landingPages[0].qualifiedIcpUnknown,
    (d) => (d.landingPages[0].qualifiedIcp = -1),
    (d) => (d.landingPages[0].qualifiedIcp = 0.5),
    (d) => (d.landingPages[0].icpMatches = '3'),
    // All three tables agree, but there are more claimed matches than
    // contacts in the target industries on the pricing page.
    (d) => {
      for (const row of [d.totals, d.bySource[0], page(d, '/pricing')])
        row.qualifiedIcp++
    },
    // Every pricing contact has qualified. Each known industry match must
    // also appear in the intersection, even if all the tables agree.
    (d) => {
      for (const row of [d.totals, d.bySource[0], page(d, '/pricing')])
        row.qualifiedIcp--
    },
    // No stage or industry is missing, so the intersection is fully known.
    (d) => {
      for (const row of [d.totals, d.bySource[0], page(d, '/guide')])
        row.qualifiedIcpUnknown++
    },
  ]) {
    const edited = structuredClone(original)
    change(edited.data)
    withheld(await next(await snapshot(edited)), base, String(change))
  }
})

test('customer fit binds the saved rule to a project origin and compares exact normalized industry sets', async (t) => {
  const { configure, store, next, report, snapshot } = await fixture(t)
  await configure({
    industries: ['Café', ' SOFTWARE ', 'café'],
    qualifiedStage: 'sql',
  })
  const saved = await report(
    [...contacts, contact('unicode', '/demo', 'CAFE\u0301', 'sql')],
    { icpIndustries: ['software', 'cafe\u0301'] },
  )
  assert.equal(saved.data.customerFit.industryCount, 2)
  const id = await snapshot(saved)
  const ranked = await next(id)
  assert.equal(ranked.commercial.applied, true, ranked.commercial.reason)
  assert.equal(evidence(ranked, 'demo').observed, 1)
  assert.equal(evidence(ranked, 'title').observed, 1)
  await configure({ industries: ['Cafe', 'Software'], qualifiedStage: 'sql' })
  withheld(await next(id), await next())
  await configure({ industries: ['Café', 'Software'], qualifiedStage: 'sql' })
  // A project reusing the same host over a new protocol should also reuse
  // neither the former customer's criteria nor an old analyst's selection.
  const changed = 'http://course.example'
  await store.putProject({ name: project, url: changed })
  for (const key of await store.ids('issue-course-')) {
    const issue = await store.read(key)
    issue.urls = issue.urls.map((url) => url.replace(origin, changed))
    await store.write(key, issue)
  }
  withheld(await next(id), await next())
})

test('invalid customer fit settings fail locally without replacing an earlier approved selection', async (t) => {
  const { configure, report, snapshot, next } = await fixture(t)
  await configure(rule)
  const id = await snapshot(await report())
  for (const value of [
    ' ',
    'UNKNOWN',
    ' [redacted] ',
    '(other)',
    'N/A',
    'null',
    'private-contact@example.test',
    'https://site.example',
    'software\nretail',
  ]) {
    await assert.rejects(configure({ ...rule, industries: [value] }))
    await assert.rejects(report(contacts, { icpIndustries: [value] }))
  }
  for (const value of [
    { industries: ['software'] },
    { industries: [], qualifiedStage: 'sql' },
    { qualifiedStage: 'sql' },
  ])
    await assert.rejects(configure(value))
  assert.equal((await next(id)).commercial.applied, true)
})

test('CRM reports reuse only a requested local customer fit rule and reject stale or conflicting choices', async (t) => {
  const { configure, report, snapshot, next } = await fixture(t)
  const fromProfile = {
    customerFitProject: project,
    icpIndustries: undefined,
    qualifiedStage: undefined,
  }
  await assert.rejects(report(contacts, fromProfile), /customerFit/)
  await configure(rule)
  const expected = await report()
  const direct = await report(contacts, fromProfile)
  assert.deepEqual(direct.data.customerFit, expected.data.customerFit)
  assert.deepEqual(direct.data.landingPages, expected.data.landingPages)
  assert.doesNotMatch(JSON.stringify(direct), privateData)
  const saved = await snapshot(direct)
  assert.equal((await next(saved)).commercial.applied, true)
  const plain = await report(contacts, { icpIndustries: undefined })
  assert.equal(plain.data.customerFit, undefined)
  assert.equal(plain.data.totals.qualifiedIcp, undefined)
  await assert.rejects(
    report(contacts, { ...fromProfile, qualifiedStage: 'sql' }),
    /customerFitProject/,
  )
  await assert.rejects(
    report(contacts, { ...fromProfile, icpIndustries: rule.industries }),
    /customerFitProject/,
  )
  await configure(null)
  await assert.rejects(report(contacts, fromProfile), /customerFit/)
})
