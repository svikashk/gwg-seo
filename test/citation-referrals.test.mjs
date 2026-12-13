import assert from 'node:assert/strict'
import { test } from 'node:test'
import { briefReport, renderReport, runReport } from '../dist/index.js'

const domain = 'store.example'
const prompt =
  'Which product at https://store.example/item?id=private-prompt or /item?id=private-relative works?'
const snapshots = ['snapshot-a', 'snapshot-b']
const address = 'https://store.example/item'
const product = `${address}?id=private-one`
function report(day, url) {
  const answer = {
    prompt,
    provider: 'perplexity',
    model: 'fixture',
    sample: 1,
    mode: 'search',
    searchObserved: true,
    brand: { mentioned: true, cited: true },
    competitors: {},
    citations: [url],
    citedDomains: [domain],
    excerpt: 'Acme',
    evidence: {
      generatedUrls: [],
      retrievedSources: [],
      citedSources: [{ url, spans: 1 }],
      verifiedCitations: [{ url, finalUrl: url, status: 200 }],
    },
  }
  return {
    id: 'ai.prompt-run',
    schemaVersion: 1,
    generatedAt: `2026-12-0${day}T12:00:00Z`,
    coverage: { status: 'complete', reasons: [] },
    findings: [],
    data: {
      brand: { name: 'Acme', domain },
      competitors: [],
      providers: ['perplexity'],
      mode: 'search',
      samples: 1,
      promptSetKey: 'example',
      prompts: [{ text: prompt, generated: false }],
      answers: [answer],
      failures: [],
    },
  }
}
function event(path, n = 7) {
  return {
    dimensionValues: ['chatgpt.com', path, domain, 'Referral'].map((value) => ({
      value,
    })),
    metricValues: [{ value: String(n) }],
  }
}
function run({
  urls = [address, address],
  rows = [event('/item')],
  flags = {},
  edit = () => {},
  params = {},
} = {}) {
  const data = urls.map((url, i) => report(i + 1, url))
  edit(data[1].data.answers[0].evidence, data)
  return runReport(
    'ai.citations',
    { snapshots, domain, property: '123', targetPage: product, ...params },
    {
      store: { read: async (id) => data[snapshots.indexOf(id)] },
      env: {},
      now: new Date('2026-12-13'),
      fetch: async () => assert.fail('offline'),
      google: {
        accessToken: 'fixture',
        fetch: async () =>
          Response.json({ rowCount: rows.length, rows, ...flags }),
      },
    },
  )
}
test('product query variants withhold path sessions across exports and preserve the exact target comparison', async () => {
  for (const landing of [
    '/item',
    '/item?utm_source=private-tag',
    '/item?id=private-third',
  ]) {
    const r = await run({
      urls: [product, `${address}?id=private-two`],
      rows: [event(landing)],
    })
    const { pages, referrals, summary, targetVerification } = r.data
    assert.equal(summary.ambiguousPaths, 1)
    assert.equal(summary.pathTrendsComparable, true)
    assert.equal(summary.trendsComparable, false)
    assert.equal(pages[0].trend, 'unknown')
    assert.equal(pages[0].pathTrend, 'flat')
    assert.equal(targetVerification.trend, 'lost')
    assert.equal(pages[0].aiReferralSessions, null)
    assert.equal(referrals.limited, true)
    assert.deepEqual(referrals.withheld, [
      {
        key: `${domain}/item`,
        observedPathSessions: 7,
        reason: 'ambiguous-query',
      },
    ])
    assert.equal(referrals.citedAndReferred, 0)
    for (const key of [
      'unmatchedCitations',
      'unmatchedReferrals',
      'citedNotReferred',
      'referredNotCited',
    ])
      assert.deepEqual(referrals[key], [])
    const brief = briefReport(r)
    assert.equal(
      brief.evidence.find((x) => x.ref === '/data/referrals/withheld/0').value
        .observedPathSessions,
      7,
    )
    assert.doesNotMatch(JSON.stringify(brief), /private-/)
    for (const format of ['json', 'html', 'markdown', 'csv', 'evidence-csv']) {
      const content = renderReport(r, format)
      assert.doesNotMatch(content, /private-|\?id=/)
      if (['html', 'markdown'].includes(format)) {
        assert.match(content, /Verified exact target trend · lost/)
        assert.match(content, /7 observed sessions/)
      }
      if (format === 'csv') assert.match(content, /ambiguousQuery/)
    }
  }
})
test('GA4 query ambiguity affects its own group and campaign tags retain path context', async () => {
  for (const suffix of [
    'id=private',
    'page=2',
    'locale=fr',
    '%72ef=tag',
    'ref=a&ref=b',
    'utm_product=2',
    'ref=x;id=y',
  ]) {
    const { data, findings } = await run({
      rows: [
        event(`/item?${suffix}`, 0),
        event('/other?sku=x', 4),
        event('/intact', 2),
      ],
    })
    assert.equal(data.referrals.withheldCount, 2)
    assert.equal(data.pages[0].aiReferralSessions, null)
    assert.deepEqual(data.referrals.referredNotCited, [
      { landingPage: '/intact', sessions: 2 },
    ])
    assert.deepEqual(findings, [])
  }
  const { data } = await run({
    urls: [`${address}?ref=x`, `${address}#here`],
    rows: [event('/item?utm_source=chatgpt.com&gclid=123')],
  })
  assert.equal(data.pages[0].trend, 'flat')
  assert.equal(data.pages[0].aiReferralSessions, 7)
  assert.equal(data.referrals.limited, false)
})
test('partial GA4 totals stay separate and malformed rows preserve saved citation evidence', async () => {
  for (const flags of [
    { rowCount: 2 },
    { rowCount: undefined },
    { metadata: { subjectToThresholding: true } },
    { metadata: { samplingMetadatas: [{}] } },
  ]) {
    const { data } = await run({ flags })
    assert.equal(data.pages[0].aiReferralSessions, null)
    assert.equal(data.referrals.withheld[0].reason, 'partial-ga4')
    assert.equal(data.referrals.citedAndReferred, 0)
  }
  for (const rows of [
    [event('/item', ' ')],
    [event('/item'), event('/item')],
  ]) {
    const { data } = await run({ rows })
    assert.equal(data.referrals, null)
    assert.equal(data.pages[0].verifiedAnswers, 2)
  }
})
test('conflicting checks and missing samples cannot establish product loss or successful verification', async () => {
  for (const edit of [
    (e) =>
      e.verifiedCitations.push({
        ...e.verifiedCitations[0],
        finalUrl: product,
      }),
    (e) => {
      e.verifiedCitations[0].status = '200'
    },
    (e) => {
      e.verifiedCitations[0].url = product
    },
    (e) => {
      e.verifiedCitations[0].finalUrl = 'https://other.example/outside'
    },
    (e) => {
      e.verifiedCitations = []
    },
    (_, data) => {
      data[1].data.answers = []
    },
  ]) {
    const { data } = await run({ urls: [product, address], edit })
    assert.equal(data.targetVerification.trend, 'unknown')
    assert.equal(data.targetVerification.perRun[1].unresolved, 1)
    assert.equal(data.pages[0].verifiedAnswers, 1)
  }
  for (const targetPage of [
    'https://other.example/item',
    'https://name@store.example/item',
    'https://store.example/accounts/private-name',
    'javascript:void(0)',
  ])
    await assert.rejects(run({ params: { targetPage } }), {
      code: 'INVALID_INPUT',
    })
  await assert.rejects(
    run({
      params: {
        fresh: { brand: 'Acme', domain, prompts: [prompt] },
        allowPaid: true,
      },
    }),
    { code: 'INVALID_INPUT' },
  )
})
