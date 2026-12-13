import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport, summarizeBingKeywords } from '../dist/index.js'

const context = (d) => ({
  env: { BING_WEBMASTER_API_KEY: 'local-fixture' },
  fetch: async () => Response.json({ d }),
})
const seed = 'entry label printer'
const history = [
  { Date: '2026-09-01', Impressions: 10, BroadImpressions: 60 },
  { Date: '2026-09-08', Impressions: 10 },
  { Date: '2026-09-15', BroadImpressions: 60 },
  { Date: '2026-09-22', BroadImpressions: 60 },
]
test('Bing keeps a missing count distinct from zero in history and related rows', async () => {
  const result = await runReport(
    'bing.keywords',
    { keywords: [seed], related: false },
    context(history),
  )
  const data = result.data.keywords[0]
  assert.equal(data.trend12Weeks, null)
  assert.equal(data.latestWeek.impressions, null)
  assert.equal(data.last12Weeks[1].broadImpressions, null)
  assert.ok(
    result.coverage.reasons.some((x) => x.includes('missing exact counts')),
  )
  const [observed] = summarizeBingKeywords(
    { [seed]: history.map((r) => ({ ...r, Impressions: r.Impressions ?? 0 })) },
    {
      [seed]: [
        { Query: 'rolls', BroadImpressions: 90 },
        { Query: 'labels', Impressions: 0 },
      ],
    },
  )
  assert.equal(observed.trend12Weeks.changePct, -100)
  assert.deepEqual(observed.related, [
    { keyword: 'labels', impressions: 0, broadImpressions: null },
    { keyword: 'rolls', impressions: null, broadImpressions: 90 },
  ])
})
test('Bing requires contiguous unique weekly observations for the selected window', () => {
  const summarize = (rows) => summarizeBingKeywords({ [seed]: rows })[0]
  const weeks = history.map((r, i) => ({ ...r, Impressions: i < 2 ? 10 : 40 }))
  for (const date of ['2026-09-15', '2026-10-13']) {
    const incomplete = summarize([
      ...weeks.slice(0, 3),
      { Date: date, Impressions: 40 },
    ])
    assert.equal(incomplete.trend12Weeks, null)
    assert.equal(incomplete.weeks, 4)
  }
  const complete = summarize([...weeks].reverse())
  assert.equal(complete.trend12Weeks.changePct, 300)
  for (const bad of [
    { Date: '2026-02-30', Impressions: 1 },
    { Date: '2026-09-01', Impressions: -1 },
    { Date: '2026-09-01', BroadImpressions: 1.2 },
  ]) {
    assert.throws(() => summarize([bad]), { code: 'BING_WEBMASTER_RESPONSE' })
  }
})
test('a four-decimal share cannot promote a page to a split', async () => {
  for (const minority of [19999, 20000]) {
    const siteUrl = 'https://labels.example/'
    const report = await runReport(
      'bing.query-pages',
      { siteUrl, queries: ['label printer'] },
      context([
        { Url: `${siteUrl}a`, Clicks: 12, Impressions: 100000 - minority },
        { Url: `${siteUrl}b`, Clicks: 8, Impressions: minority },
      ]),
    )
    assert.equal(report.data.queries[0].pages[1].share, 0.2)
    assert.equal(report.data.queries[0].split, minority === 20000)
    assert.equal(report.findings.length, minority === 20000 ? 1 : 0)
  }
})
test('template prompts preserve all options, natural questions and commercial qualifiers', async () => {
  const queries = [
    'bulk labels vs roll labels vs. sheets versus boxes',
    'how much does a coffee grinder cost',
    'can i buy a label printer?',
    'best printer for shipping',
    'shipping label cost',
    'return label template',
  ]
  const r = await runReport(
    'search.prompt-drafts',
    { site: 'sc-domain:print.example' },
    {
      google: {
        accessToken: 'fixture',
        fetch: async () =>
          Response.json({
            rows: queries.map((q) => ({
              keys: [q],
              clicks: 1,
              impressions: 50,
              position: 3,
              ctr: 0.02,
            })),
          }),
      },
    },
  )
  const byQuery = new Map(
    r.data.byIntent.flatMap((group) => group.prompts.map((p) => [p.query, p])),
  )
  assert.match(
    byQuery.get(queries[0]).prompt,
    /Compare bulk labels, roll labels, sheets, and boxes\./,
  )
  assert.equal(byQuery.get(queries[1]).intent, 'commercial')
  assert.equal(
    byQuery.get(queries[1]).prompt,
    'How much does a coffee grinder cost?',
  )
  assert.equal(byQuery.get(queries[2]).prompt, 'Can I buy a label printer?')
  for (const q of queries.slice(3)) assert.ok(byQuery.get(q).prompt.includes(q))
})
