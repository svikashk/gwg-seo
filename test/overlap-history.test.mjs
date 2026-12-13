import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'
import { MENTION_RULE } from '../dist/reports/entity-mentions.js'

const prompt = 'Which calendar handles conflicts?'
const domain = 'acme.example'
const parent = { name: 'Acme', domain }
const child = { name: 'Acme Pro', domain: 'pro.acme.example' }
const deep = { name: 'Delta', domain: 'docs.pro.acme.example' }
const external = { name: 'Rival', domain: 'rival.example' }
const page = 'https://acme.example/team'
const subpage = 'https://docs.pro.acme.example/team'
const other = 'https://rival.example/team'
const before = '2026-11-30'
const after = '2026-12-07'
const capture = (day, url, mentioned, competitors = [child, deep]) => ({
  id: 'ai.prompt-run',
  generatedAt: `${day}T10:00:00Z`,
  data: {
    promptSetKey: 'same-saved-key',
    mentionRule: MENTION_RULE,
    brand: parent,
    competitors,
    mode: 'search',
    samples: 1,
    providers: ['perplexity'],
    prompts: [{ text: prompt, generated: false }],
    failures: [],
    answers: [
      {
        model: 'fixture',
        mode: 'search',
        searchObserved: true,
        provider: 'perplexity',
        sample: 1,
        prompt,
        // A historical parent flag would have counted a child's annotation.
        brand: { mentioned, cited: new URL(url).hostname.endsWith(domain) },
        competitors: Object.fromEntries(
          competitors.map((c) => [
            c.name,
            { mentioned: false, cited: false, position: null },
          ]),
        ),
        evidence: {
          citedSources: [{ url, spans: 1 }],
          generatedUrls: [],
          retrievedSources: [],
          verifiedCitations: null,
        },
      },
    ],
  },
})
function read(runs, google) {
  const store = {
    ids: async () => runs.map((_, i) => `snapshot-${i}`),
    read: async (id) => runs[Number(id.slice(9))],
  }
  const ctx = {
    store,
    env: {},
    fetch: assert.fail,
    now: new Date('2026-12-13'),
    google,
  }
  return {
    ledger: (input = {}) =>
      runReport('ai.citations', { domain, ...input }, ctx),
    weekly: () =>
      runReport(
        'reporting.share-of-voice',
        { domain, groups: [{ name: 'Calendar', prompts: [prompt] }] },
        ctx,
      ),
  }
}
const referral = (host, count) => ({
  dimensionValues: ['chatgpt.com', '/team', host, 'Referral'].map((value) => ({
    value,
  })),
  metricValues: [{ value: String(count) }],
})
const ga4 = (...rows) => ({
  accessToken: 'synthetic',
  fetch: async () => Response.json({ rowCount: rows.length, rows }),
})

test('saved citations and referral paths use only the most specific configured host', async () => {
  const a = capture(before, page, true)
  const b = capture(after, subpage, false, [deep, child])
  const runs = [a, b]
  const copy = structuredClone(runs)
  const { ledger, weekly } = read(
    runs,
    ga4(
      referral(domain, 3),
      referral(deep.domain, 45),
      referral(child.domain, 10),
    ),
  )
  const result = await ledger({ property: '123' })
  assert.equal(result.data.summary.promptsWithBrandCitation, 1)
  assert.deepEqual(
    result.data.pages.map((p) => [p.url, p.aiReferralSessions, p.trend]),
    [[page, 3, 'lost']],
  )
  assert.deepEqual(result.data.referrals.referredNotCited, [])
  assert.deepEqual(
    result.data.competitorUrls.map((p) => [p.url, p.domain]),
    [[subpage, deep.domain]],
  )
  assert.deepEqual(
    result.findings.map((f) => f.code),
    ['citation-lost'],
  )
  await assert.rejects(ledger({ targetPage: subpage }), {
    code: 'INVALID_INPUT',
  })
  const weeks = await weekly()
  assert.deepEqual(
    weeks.data.groups[0].points.map((p) => [
      p.score,
      p.citationRate,
      p.comparableToPrevious,
    ]),
    [
      [100, 1, false],
      [0, 0, true],
    ],
  )
  assert.equal(weeks.findings[0].code, 'share-of-voice-down')
  assert.deepEqual(runs, copy)
  const only = await read([capture(after, subpage, false)]).ledger()
  assert.equal(only.data.summary.promptsWithBrandCitation, 0)
  assert.equal(only.findings[0].code, 'competitor-cited-instead')
})

test('a saved redirect into a rival subdomain cannot establish a verified brand destination', async () => {
  const a = capture(before, page, true)
  a.data.answers[0].evidence.verifiedCitations = [
    { url: page, status: 200, finalUrl: subpage },
  ]
  const result = await read([a]).ledger({ targetPage: page })
  assert.deepEqual(
    result.data.pages.map((p) => [p.url, p.verifiedAnswers]),
    [[page, 0]],
  )
  assert.equal(result.data.targetVerification.perRun[0].unresolved, 1)
  assert.deepEqual(result.findings, [])
  assert.match(result.coverage.reasons.join(' '), /conflicted/)
})

test('duplicate saved owners exclude ambiguous answers and prevent GA4 access and weekly alerts', async () => {
  for (const bad of [
    { name: 'Different', domain: 'WWW.ACME.EXAMPLE' },
    { name: domain, domain: '' },
  ]) {
    const a = capture(before, page, true)
    const b = capture(after, subpage, false, [bad])
    let calls = 0
    const { weekly, ledger } = read([a, b], {
      accessToken: 'synthetic',
      fetch: async () => {
        calls++
        throw Error('unexpected')
      },
    })
    const result = await ledger({ property: '123' })
    assert.equal(calls, 0)
    assert.equal(result.data.referrals, null)
    assert.equal(result.data.runs[1].eligibleCitationAnswers, 0)
    assert.equal(result.data.runs[1].excludedAnswers, 1)
    assert.equal(result.data.pages[0].trend, 'unknown')
    assert.equal(result.data.competitorUrls.length, 0)
    assert.deepEqual(result.findings, [])
    const weeks = await weekly()
    assert.deepEqual(
      weeks.data.groups[0].points.map((p) => p.score),
      [100, null],
    )
    assert.deepEqual(weeks.findings, [])
    for (const r of [result, weeks])
      assert.match(r.coverage.reasons.join(' '), /multiple tracked entities/)
    const single = read([b])
    for (const report of [await single.ledger(), await single.weekly()])
      assert.equal(report.coverage.status, 'unavailable')
  }
})

test('changed competitor definitions or mention rules suppress alerts despite an identical saved prompt key', async () => {
  for (const change of [
    (d) => {
      d.competitors = [{ ...external, name: 'Other' }]
    },
    (d) => {
      d.competitors = [{ ...external, domain: 'another.example' }]
    },
    (d) => {
      d.mentionRule = 'entity-text-v2'
    },
  ]) {
    const a = capture(before, page, true, [external])
    const b = capture(after, other, false, [external])
    change(b.data)
    const { ledger, weekly } = read([a, b], ga4(referral(domain, 0)))
    const r = await ledger({ property: '123' })
    assert.deepEqual(r.data.pages[0].perRun, [1, 0])
    assert.equal(r.data.pages[0].trend, 'unknown')
    assert.equal(r.data.referrals.limited, true)
    assert.deepEqual(r.data.referrals.citedNotReferred, [])
    assert.deepEqual(r.findings, [])
    const weeks = await weekly()
    assert.equal(weeks.data.groups[0].points[1].comparableToPrevious, false)
    assert.deepEqual(weeks.findings, [])
  }
})

test('mixed weekly definitions and clipped older overlaps withhold scores without erasing measured citations', async () => {
  const a = capture(before, page, true)
  const b = capture(after, subpage, true)
  b.data.mentionRule = 'entity-text-v2'
  b.data.answers[0].excerpt = 'Only the first part of a longer answer'
  const report = await read([a, b]).weekly()
  const last = report.data.groups[0].points.at(-1)
  assert.deepEqual(
    [
      last.mentionRate,
      last.citationRate,
      last.aiScore,
      last.comparableToPrevious,
    ],
    [null, 0, null, false],
  )
  assert.match(report.coverage.reasons.join(' '), /overlapping labels/)
  assert.deepEqual(report.findings, [])
  const mixed = await read([
    a,
    capture(after, other, false, [external]),
    capture('2026-12-08', subpage, false),
  ]).weekly()
  const final = mixed.data.groups[0].points.at(-1)
  assert.deepEqual(
    [
      final.mentionRate,
      final.citationRate,
      final.aiScore,
      final.comparableToPrevious,
    ],
    [null, null, null, false],
  )
  assert.match(
    mixed.coverage.reasons.join(' '),
    /competitor definitions changed/,
  )
  assert.deepEqual(mixed.findings, [])
})
