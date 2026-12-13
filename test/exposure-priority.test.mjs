import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parse } from 'csv-parse/sync'
import {
  briefReport,
  LocalStore,
  renderReport,
  runReport,
} from '../dist/index.js'
import { today } from '../dist/priority-setup.js'

const project = 'shop'
const origin = 'https://store.example'
const dates = { startDate: '2026-11-13', endDate: '2026-12-10' }
const previous = { startDate: '2026-10-16', endDate: '2026-11-12' }
const metric = 'declining-pipeline'
const impressions = 1250
const pages = [
  ['guide', 120, 4, 5],
  ['demo', 110, 8, null],
  ['pricing', 100, 7, 3],
]
const rows = (d) => [d.today, ...d.alternates]
const ids = (d) => rows(d).map((r) => r.id)
const evidence = (d, id) => rows(d).find((r) => r.id === id).commercialEvidence

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'gwg-decline-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const store = new LocalStore(home)
  const ctx = {
    store,
    now: new Date('2026-12-13T03:00:00Z'),
    env: {},
    fetch: async () => assert.fail('No network reads'),
  }
  await store.putProject({ name: project, url: origin })
  for (const [page, clicks] of pages) {
    const issue = {
      project,
      source: 'site.seo-audit',
      code: 'audit-title',
      family: 'snippet',
      severity: 'review',
      status: 'open',
      deterministic: true,
      urls: [`${origin}/${page}`],
      change: 'Check the title',
      verification: 'Read the title',
      traffic: { clicks, impressions, ...dates },
      history: [],
      checkpoints: [],
      evidence: { observation: 'Fictional title', metrics: {} },
    }
    await store.write(`issue-shop-${page}`, { ...issue, id: page })
    if (page === 'pricing')
      await store.write('issue-shop-second', {
        ...issue,
        id: 'second',
        code: 'description',
        urls: [`${origin}/pricing/`],
      })
  }
  const report = (extra = {}) =>
    runReport(
      'crm.organic-pipeline',
      {
        ...dates,
        organicOnly: true,
        offline: {
          complete: true,
          contacts: pages.map(([page], i) => ({
            id: `private-${page}`,
            createdAt: `2026-11-${21 - i}T10:00:00Z`,
            landingPage: `${origin}/${page}?source=private-label`,
            source: 'ORGANIC_SEARCH',
            stage: 'sql',
            dealIds:
              page === 'demo'
                ? ['pending']
                : page === 'pricing'
                  ? ['shared', 'shared']
                  : ['shared', 'stable'],
          })),
          deals: [
            ['pending', 50000],
            ['shared', 12000],
            ['stable', 40000],
          ].map(([id, amount]) => ({
            id,
            status: 'open',
            amount,
            currency: 'USD',
          })),
        },
        pages: pages.map(([name, clicks, position]) => ({
          page: `${origin}/${name}`,
          clicks,
          impressions,
          position,
        })),
        previousPages: pages
          .filter((r) => r[3] !== null)
          .map(([name, , , position]) => ({
            page: `${origin}/${name}`,
            clicks: 150,
            impressions,
            position,
          })),
        ...extra,
      },
      ctx,
    )
  const run = async (snapshot) =>
    (
      await runReport(
        'issues.next',
        {
          project,
          alternates: 10,
          ...(snapshot ? { commercial: { metric, snapshot } } : {}),
        },
        ctx,
      )
    ).data
  return { store, ctx, report, run }
}

test('declining pipeline counts one credited deal across two fixes and holds missing prior evidence in place', async (t) => {
  const { report, store, run } = await setup(t)
  const original = await report()
  const base = await run()
  const d = await run(await store.save(original))
  assert.equal(d.commercial.applied, true, d.commercial.reason)
  assert.deepEqual(d.commercial.previousWindow, previous)
  assert.equal(d.commercial.excluded.exposure, 1)
  assert.equal(d.commercial.uniqueObserved, 12000)
  assert.equal(d.commercial.pages, 2)
  assert.equal(d.commercial.matched, 3)
  assert.equal(d.commercial.sharedPages, 1)
  assert.equal(base.today.id, 'guide')
  assert.equal(ids(d).indexOf('demo'), ids(base).indexOf('demo'))
  assert.ok(['pricing', 'second'].includes(d.today.id))
  assert.equal(evidence(d, 'guide').comparison.status, 'clear')
  assert.equal(evidence(d, 'guide').observed, 0)
  assert.equal(evidence(d, 'demo'), undefined)
  const paired = rows(d)
    .filter((r) => ['pricing', 'second'].includes(r.id))
    .map((r) => r.commercialEvidence)
  assert.deepEqual(
    paired.map((p) => p.countOnce),
    [12000, null],
  )
  for (const p of paired) {
    assert.equal(p.comparison.status, 'exposed')
    assert.equal(p.comparison.previous.position, 3)
    assert.equal(p.comparison.current.position, 7)
    assert.deepEqual(p.previousWindow, previous)
  }
  assert.match(d.today.why, /150 to 100/)
  assert.match(d.today.why, /does not forecast/)
  assert.doesNotMatch(JSON.stringify(d), /private-/)
  assert.deepEqual(await run(), base)
})
test('declining pipeline requires matching Google dates, clicks and impressions for each issue', async (t) => {
  const { report, store, run } = await setup(t)
  const saved = await store.save(await report())
  const issue = await store.read('issue-shop-second')
  for (const patch of [
    { clicks: 99 },
    { impressions: 1249 },
    { endDate: '2026-12-09', startDate: '2026-11-12' },
    null,
  ]) {
    const traffic = patch ? { ...issue.traffic, ...patch } : undefined
    await store.write('issue-shop-second', { ...issue, traffic })
    const d = await run(saved)
    const base = await run()
    assert.equal(d.commercial.applied, true, d.commercial.reason)
    assert.equal(d.commercial.excluded.exposure, 2)
    assert.equal(d.commercial.sharedPages, 0)
    assert.equal(d.commercial.uniqueObserved, 12000)
    assert.equal(evidence(d, 'second'), undefined)
    assert.equal(ids(d).indexOf('second'), ids(base).indexOf('second'))
  }
})
test('declining pipeline rejects inconsistent comparisons and altered totals even when a different page changed', async (t) => {
  const { report, store, run } = await setup(t)
  const base = await run()
  const original = await report()
  const pricing = (d) => d.landingPages.find((r) => r.path === '/pricing')
  const guide = (d) => d.landingPages.find((r) => r.path === '/guide')
  for (const edit of [
    (d) => delete d.previousWindow,
    (d) => d.previousWindow.days--,
    (d) => (d.previousWindow.endDate = '2026-11-13'),
    (d) => (d.evidence.incompleteSearch = true),
    (d) => (d.evidence.incompleteAmounts = true),
    (d) => d.evidence.rankingPagesCompared++,
    (d) => d.exposureReview.observedPipeline++,
    (d) => (d.exposureReview.status = 'complete'),
    (d) => d.rankingExposureTotal++,
    (d) => d.rankingExposure[0].qualifiedOpenPipeline++,
    (d) => d.landingPages.pop(),
    (d) => pricing(d).clicks++,
    (d) => (pricing(d).comparison.current.variants = 0),
    (d) => (pricing(d).comparison.previous.clicks = 99),
    (d) => (pricing(d).comparison.current.impressions = 0),
    (d) => (pricing(d).comparison.status = 'clear'),
    (d) => (pricing(d).comparison.observedPipeline = 40000),
    (d) => delete guide(d).comparison,
    (d) => (guide(d).comparison.reason = 'private-instruction'),
    (d) => (guide(d).comparison.previous.position = 1),
  ]) {
    const copy = structuredClone(original)
    edit(copy.data)
    const d = await run(await store.save(copy))
    assert.equal(d.commercial.applied, false, String(edit))
    assert.equal(d.commercial.uniqueObserved, null, String(edit))
    assert.deepEqual(ids(d), ids(base))
    assert.doesNotMatch(JSON.stringify(d), /private-instruction/)
  }
  for (const params of [
    { incompleteSearch: true },
    { limit: 1 },
    { organicOnly: false },
    { previousPages: undefined },
  ]) {
    const d = await run(await store.save(await report(params)))
    assert.equal(d.commercial.applied, false)
    assert.equal(d.commercial.uniqueObserved, null)
    assert.deepEqual(ids(d), ids(base))
  }
})
test('daily choice 7 previews both periods and retains the baseline if approval is withheld or the origin changed', async (t) => {
  const { ctx, store, report } = await setup(t)
  const snapshot = await store.save(await report())
  const configure = async (consent) => {
    const replies = ['7', snapshot, consent],
      prompts = []
    const r = await today(project, ctx, async (prompt) => {
      prompts.push(prompt)
      const reply = replies.shift()
      return typeof reply === 'function' ? reply() : reply
    })
    assert.equal(replies.length, 0)
    assert.match(prompts[0], /7 .*pipeline/)
    assert.match(prompts[1], /preceding 28 days/)
    assert.match(prompts[2], /2026-10-16 through 2026-11-12/)
    assert.match(prompts[2], /2026-11-13 through 2026-12-10/)
    return r.data
  }
  assert.equal((await configure('yes')).commercial.uniqueObserved, 12000)
  assert.equal((await configure('')).today.id, 'guide')
  const changed = await configure(async () => {
    await store.putProject({ name: project, url: 'https://other.example' })
    return 'yes'
  })
  assert.equal(changed.commercial, undefined)
  assert.match(changed.summary, /origin changed/i)
  assert.deepEqual(await store.ids('snapshot-'), [snapshot])
})

test('both priority CSV paths and the agent brief preserve the paired measurements and the single credited value', async (t) => {
  const { store, ctx, report } = await setup(t)
  const params = {
    project,
    alternates: 10,
    commercial: { metric, snapshot: await store.save(await report()) },
  }
  for (const format of ['json', 'csv']) {
    const res = await runReport(
      'issues.next',
      format === 'json' ? params : { ...params, format },
      ctx,
    )
    const csv = parse(renderReport(res, 'csv'), {
      columns: true,
      skip_empty_lines: true,
    })
    assert.equal(csv.length, 4)
    const pair = csv.filter((r) => r.exposureStatus === 'exposed')
    assert.equal(pair.length, 2)
    for (const row of pair) {
      assert.equal(row.previousStartDate, previous.startDate)
      assert.equal(row.previousEndDate, previous.endDate)
      assert.equal(row.previousPosition, '3')
      assert.equal(row.currentPosition, '7')
      assert.equal(row.previousClicks, '150')
      assert.equal(row.currentClicks, '100')
      assert.equal(row.currentImpressions, '1250')
    }
    assert.deepEqual(
      pair.map((r) => r.countOnce),
      ['12000', ''],
    )
    assert.equal(csv.find((r) => r.id === 'demo').observed, '')
    const brief = briefReport(res)
    const proof =
      brief.evidence.find((e) => e.ref === '/data/today')?.value
        .commercialEvidence ??
      brief.evidence.find((e) => e.ref === '/data/today/commercialEvidence')
        ?.value
    assert.equal(proof.comparison.observedPipeline, 12000)
    assert.deepEqual(proof.previousWindow, previous)
  }
})
