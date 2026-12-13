import assert from 'node:assert/strict'
import { test } from 'node:test'
import { briefReport, runReport } from '../dist/index.js'

const domain = 'pumps.example'
const site = `sc-domain:${domain}`
const now = new Date('2026-12-13T18:00:00Z')
const groups = [{ name: 'Planning', keywords: ['AI', 'line sizing'] }]
const rank = (day, positions, property = site) => ({
  id: 'search.rank-tracking',
  generatedAt: `${day}T08:00:00Z`,
  data: {
    site: property,
    searchType: 'web',
    rows: Object.entries(positions).map(([keyword, position]) => ({
      keyword,
      observed: position !== null,
      position,
    })),
  },
})
const answer = (
  day,
  prompt,
  mentioned = true,
  citations = [domain],
  model = 'v1',
) => ({
  id: 'ai.prompt-run',
  generatedAt: `${day}T12:00:00Z`,
  data: {
    brand: { name: 'Pump', domain },
    answers: [
      {
        prompt,
        mode: 'search',
        model,
        provider: 'perplexity',
        brand: { mentioned, cited: true },
        searchObserved: true,
        evidence: {
          citedSources: citations.map((d) => ({
            url: `https://${d}/manual`,
          })),
        },
      },
    ],
  },
})
const google = (fn) => ({
  accessToken: 'fixture',
  fetch: async (_url, init) =>
    Response.json({ rows: fn(JSON.parse(init.body)) }),
})
const result = (reports, input = {}, provider) =>
  runReport(
    'reporting.share-of-voice',
    { groups, ...input },
    {
      now,
      store: {
        ids: async () => Object.keys(reports),
        read: async (key) => reports[key],
      },
      google: provider,
      env: {},
      fetch: async () => {
        throw Error('Unexpected call')
      },
    },
  )
const first = '2026-11-30',
  second = '2026-12-07'
const row = (keys, clicks = 1) => ({
  keys,
  clicks,
  impressions: 100,
  ctr: clicks / 100,
  position: 2,
})

test('saved visibility requires the same scoped, adjacent sample before raising a drop', async () => {
  const a = rank(first, { ai: 1 }),
    b = rank(second, { ai: 6 })
  const full = await result([a, b])
  assert.equal(full.findings[0].url, 'https://pumps.example/')
  assert.equal(full.data.groups[0].points[1].comparableToPrevious, true)
  for (const other of [
    rank(second, { 'line sizing': 6 }),
    rank('2026-11-16', { ai: 21 }),
    { ...b, data: { ...b.data, searchType: 'image' } },
    rank(second, { ai: null }),
  ]) {
    const trial = await result([a, other])
    assert.deepEqual(trial.findings, [])
    assert.equal(trial.data.groups[0].points.at(-1).comparableToPrevious, false)
  }
  const other = rank(second, { ai: 8 }, 'sc-domain:other.example')
  await assert.rejects(result([a, other]), /multiple domains/)
  const scoped = await result([a, other], { domain })
  assert.deepEqual(scoped.data.weeks, [first])
  await assert.rejects(
    result([a], { domain, site: 'sc-domain:other.example' }),
    /same domain/,
  )
  await assert.rejects(
    result([a], { groups: [...groups, ...groups] }),
    /distinct/,
  )
})
test('matched answer metadata is required, even when the cited flag is true', async () => {
  const a = answer(first, 'AI options')
  const b = answer(second, 'AI options', false, ['other.example'])
  const r = await result([a, b, answer(second, 'maintain a pump')])
  const [before, after] = r.data.groups[0].points
  assert.equal(before.aiScore, 1)
  assert.equal(after.aiAnswers, 1)
  assert.equal(after.citationRate, 0)
  assert.equal(r.findings.length, 1)
  const unknown = answer(second, 'AI options', false, [])
  const hidden = await result([a, unknown])
  const point = hidden.data.groups[0].points[1]
  assert.equal(point.mentionRate, 0)
  assert.equal(point.citationRate, null)
  assert.equal(point.aiScore, null)
  assert.deepEqual(hidden.findings, [])
  for (const changed of [
    answer(second, 'AI options', false, ['other.example'], 'v2'),
    answer(second, 'other AI prompt', false, ['other.example']),
  ]) {
    assert.deepEqual((await result([a, changed])).findings, [])
  }
  b.data.answers[0].searchObserved = false
  assert.equal((await result([b])).coverage.status, 'unavailable')
})
test('a missing AI source can move the index without creating a finding and missing clicks stay unknown', async () => {
  const snapshots = [
    rank(first, { ai: 16 }),
    answer(first, 'AI options'),
    rank(second, { ai: 16 }),
  ]
  const r = await result(
    snapshots,
    { site },
    google(() => [
      row(['AI sizing', first], 0),
      row(['maintain a pump', second], 50),
    ]),
  )
  const [a, b] = r.data.groups[0].points
  assert.equal(a.searchClicks, 0)
  assert.equal(b.searchClicks, null)
  assert.deepEqual([a.score, b.score], [62.5, 25])
  assert.equal(b.comparableToPrevious, false)
  assert.equal(r.findings.length, 0)
  const failed = await result(
    snapshots,
    { site },
    {
      accessToken: 'mock',
      fetch: async () => new Response('', { status: 403 }),
    },
  )
  assert.equal(failed.data.sources.searchConsole, false)
  assert.equal(failed.data.groups[0].points[0].score, 62.5)
  assert.equal(failed.coverage.status, 'partial')
})
test('missing ranks, shallow result sets and future dates stay outside the observed denominator', async () => {
  const shallow = (n) => ({
    id: 'keywords.live-rank',
    generatedAt: first,
    data: {
      domain,
      keywords: [{ keyword: 'ai', position: null, organicResults: n }],
    },
  })
  const r = await result([
    shallow(10),
    rank(second, { ai: null }),
    rank('2026-12-14', { ai: 1 }),
  ])
  assert.equal(r.coverage.status, 'unavailable')
  assert.deepEqual(
    r.data.groups[0].points.map((p) => p.rankScore),
    [null, null],
  )
  assert.equal(
    (await result([shallow(20)])).data.groups[0].points[0].rankScore,
    0,
  )
})
const go = (id, params, fn) =>
  runReport(id, { site, ...params }, { now, google: google(fn), env: {} })
test('local modifiers keep Unicode place boundaries and query samples disclose hidden groups', async () => {
  const r = await go('search.local-queries', { places: ['東京', 'Łódź'] }, () =>
    [
      'locks near me open now',
      '東京 駅',
      '東京湾',
      'café Łódź',
      'near Cork open today',
    ].map((k) => row([k])),
  )
  assert.equal(r.data.matched, 4)
  assert.deepEqual(
    r.data.byPlace.map((v) => v.key).sort(),
    ['cork', 'łódź', '東京'].sort(),
  )
  const q = await go(
    'search.query-pages',
    { queryRegex: 'lock', limit: 1 },
    () => ['locks', 'lock key'].map((k) => row([k, 'https://pumps.example/'])),
  )
  assert.equal(q.data.hiddenQueries, 1)
  assert.equal(q.data.matchedQueries, 2)
  assert.equal(q.coverage.status, 'partial')
  const p = await go(
    'search.page-queries',
    { page: 'https://pumps.example/' },
    () => [],
  )
  assert.equal(p.data.totals.clicks, null)
  for (const page of [
    'https://user:password@pumps.example/',
    'file:///etc/test',
  ])
    await assert.rejects(
      go('search.page-queries', { page }, () => []),
      { code: 'INVALID_URL' },
    )
})
test('calendar means use actual days and summary names the chosen search surface', async () => {
  const days = ({ dimensions, startDate, endDate }) => {
    if (dimensions[0] !== 'date') return [row(['example'])]
    const rows = []
    for (let d = Date.parse(startDate); d <= Date.parse(endDate); d += 86400000)
      rows.push(row([new Date(d).toISOString().slice(0, 10)], 10))
    return rows
  }
  const r = await go('reporting.month-review', { month: '2026-02' }, days)
  assert.equal(r.data.totals.vsPreviousMonth.clicks, -30)
  assert.deepEqual(r.data.dailyAverages.month, {
    expectedDays: 28,
    observedDays: 28,
    complete: true,
    clicks: 10,
    impressions: 100,
  })
  assert.equal(r.data.dailyAverages.previousMonth.clicks, 10)
  const gap = await go('reporting.month-review', { month: '2026-02' }, (b) =>
    days(b).slice(1),
  )
  assert.equal(gap.data.dailyAverages.month.clicks, null)
  const summary = await go('reporting.summary', { searchType: 'news' }, days)
  assert.match(summary.data.text, /News tab/)
})

test('the compact view keeps the last two actual observations for a long history', async () => {
  const r = await result(
    ['2026-11-09', '2026-11-16', '2026-11-23', first, second].map((d, i) =>
      rank(d, { ai: i + 1 }),
    ),
  )
  const brief = briefReport(r)
  const snapshots = brief.evidence.filter((e) => e.ref.includes('/points/'))
  assert.deepEqual(
    snapshots.map((s) => s.ref),
    ['/data/groups/0/points/3', '/data/groups/0/points/4'],
  )
  assert.equal(snapshots[1].value.comparableToPrevious, true)
  assert.deepEqual(snapshots[1].value, r.data.groups[0].points[4])
})
