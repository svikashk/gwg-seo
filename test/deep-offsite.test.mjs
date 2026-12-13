import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { LocalStore, runReport } from '../dist/index.js'

const env = {
  DATAFORSEO_LOGIN: 'login@example.com',
  DATAFORSEO_PASSWORD: 'test-only-secret',
}
const basic = `Basic ${Buffer.from('login@example.com:test-only-secret').toString('base64')}`
let dir, server, base
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gwg-offsite-'))
  server = createServer((req, res) => {
    if (req.url === '/gone') res.writeHead(404).end()
    else res.writeHead(200).end()
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  base = `http://127.0.0.1:${server.address().port}`
})
after(async () => {
  await new Promise((r) => server.close(r))
  await rm(dir, { recursive: true, force: true })
})

const envelope = (result, cost = 0.02) => ({
  status_code: 20000,
  status_message: 'Ok.',
  cost,
  tasks: [{ status_code: 20000, status_message: 'Ok.', cost, result }],
})
const json = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
const calls = []
const responses = {
  'backlinks/summary/live': () =>
    envelope([
      {
        target: 'example.com',
        rank: 412,
        backlinks: 15000,
        referring_domains: 820,
        referring_main_domains: 700,
        referring_ips: 650,
        referring_domains_nofollow: 90,
        broken_backlinks: 12,
        broken_pages: 3,
        backlinks_spam_score: 4,
        first_seen: '2019-04-01 10:00:00 +00:00',
      },
    ]),
  'backlinks/timeseries_new_lost_summary/live': () =>
    envelope([
      {
        items: [
          {
            date: '2026-10-01 00:00:00 +00:00',
            new_backlinks: 40,
            lost_backlinks: 60,
            new_referring_domains: 5,
            lost_referring_domains: 12,
          },
          {
            date: '2026-11-01 00:00:00 +00:00',
            new_backlinks: 30,
            lost_backlinks: 70,
            new_referring_domains: 4,
            lost_referring_domains: 9,
          },
        ],
      },
    ]),
  'backlinks/referring_domains/live': () =>
    envelope([
      {
        total_count: 820,
        items: [
          {
            domain: 'small.blog',
            rank: 120,
            backlinks: 4,
            backlinks_nofollow: 1,
            first_seen: '2025-01-02 00:00:00 +00:00',
            backlinks_spam_score: 10,
          },
          {
            domain: 'news.site',
            rank: 600,
            backlinks: 10,
            referring_links_attributes: { nofollow: 5 },
            first_seen: '2024-05-06 00:00:00 +00:00',
            backlinks_spam_score: 1,
          },
        ],
      },
    ]),
  'backlinks/backlinks/live': () =>
    envelope([
      {
        items: [
          {
            url_from: 'https://news.site/story',
            domain_from: 'news.site',
            domain_from_rank: 600,
            url_to: 'https://example.com/gone',
            anchor: 'great guide',
            dofollow: true,
            last_seen: '2026-11-20 00:00:00 +00:00',
            url_to_status_code: 404,
          },
          {
            url_from: 'https://small.blog/post',
            domain_from: 'small.blog',
            domain_from_rank: 120,
            url_to: 'https://example.com/gone',
            anchor: 'example',
            dofollow: false,
            last_seen: '2026-11-10 00:00:00 +00:00',
          },
          {
            url_from: 'https://other.site/a',
            domain_from: 'other.site',
            domain_from_rank: 80,
            url_to: 'https://example.com/live',
            anchor: 'click here',
            dofollow: true,
            last_seen: '2026-11-15 00:00:00 +00:00',
          },
        ],
      },
    ]),
  'backlinks/domain_intersection/live': () =>
    envelope([
      {
        items: [
          {
            domain_intersection: {
              1: {
                target: 'rival.com',
                domain: 'review.site',
                rank: 500,
                backlinks: 3,
              },
              2: {
                target: 'other-rival.com',
                domain: 'review.site',
                rank: 500,
                backlinks: 1,
              },
            },
          },
          {
            domain_intersection: {
              1: {
                target: 'rival.com',
                domain: 'niche.blog',
                rank: 90,
                backlinks: 2,
              },
              2: null,
            },
          },
        ],
      },
    ]),
  'backlinks/anchors/live': () =>
    envelope([
      {
        items: [
          { anchor: 'Example', backlinks: 300, referring_domains: 120 },
          {
            anchor: 'https://example.com',
            backlinks: 90,
            referring_domains: 40,
          },
          { anchor: 'click here', backlinks: 20, referring_domains: 15 },
          { anchor: 'budget template', backlinks: 50, referring_domains: 25 },
        ],
      },
    ]),
  'serp/google/organic/live/advanced': (task) =>
    envelope(
      [
        {
          keyword: task.keyword,
          items:
            task.keyword === 'budget template'
              ? [
                  {
                    type: 'ai_overview',
                    rank_absolute: 1,
                    references: [
                      {
                        domain: 'rival.com',
                        url: 'https://rival.com/budget',
                      },
                    ],
                    items: [
                      {
                        type: 'ai_overview_element',
                        references: [
                          {
                            domain: 'www.example.com',
                            url: 'https://www.example.com/templates',
                          },
                        ],
                      },
                    ],
                  },
                  {
                    type: 'organic',
                    rank_group: 2,
                    rank_absolute: 3,
                    domain: 'www.example.com',
                    url: 'https://www.example.com/templates',
                  },
                ]
              : task.keyword === 'budget app'
                ? [
                    {
                      type: 'ai_overview',
                      rank_absolute: 1,
                      references: [
                        { domain: 'rival.com', url: 'https://rival.com/app' },
                      ],
                    },
                    {
                      type: 'organic',
                      rank_group: 5,
                      rank_absolute: 6,
                      domain: 'example.com',
                      url: 'https://example.com/app',
                    },
                  ]
                : [
                    {
                      type: 'organic',
                      rank_group: 1,
                      rank_absolute: 1,
                      domain: 'rival.com',
                      url: 'https://rival.com/',
                    },
                  ],
        },
      ],
      0.003,
    ),
}
async function fetchStub(url, init) {
  const u = new URL(url)
  if (u.hostname === 'api.dataforseo.com') {
    assert.equal(init.headers.Authorization, basic)
    const path = u.pathname.replace('/v3/', '')
    const task = JSON.parse(init.body)[0]
    calls.push({ path, task })
    const handler = responses[path]
    if (!handler) return new Response('{}', { status: 404 })
    return json(handler(task))
  }
  throw new Error(`unexpected fetch ${url}`)
}
const ctx = (extra = {}) => ({
  env,
  fetch: fetchStub,
  now: new Date('2026-12-07T00:00:00Z'),
  network: { allowPrivate: true },
  ...extra,
})

test('paid reports refuse without allowPaid and before any call', async () => {
  const before = calls.length
  for (const [id, params] of [
    ['links.overview', { target: 'example.com' }],
    ['links.referring-domains', { target: 'example.com' }],
    ['links.lost', { target: 'example.com' }],
    ['links.gap', { target: 'example.com', competitors: ['rival.com'] }],
    ['links.anchors', { target: 'example.com' }],
    ['keywords.ai-overview', { target: 'example.com', keywords: ['a'] }],
  ])
    await assert.rejects(runReport(id, params, ctx()), {
      code: 'PAID_CONFIRMATION',
    })
  assert.equal(calls.length, before)
  await assert.rejects(
    runReport(
      'links.overview',
      { target: 'example.com', allowPaid: true },
      { ...ctx(), env: {} },
    ),
    { code: 'CREDENTIAL_MISSING' },
  )
})

test('links.overview summarizes profile and flags net referring-domain loss', async () => {
  const r = await runReport(
    'links.overview',
    { target: 'https://www.example.com/', months: 3, allowPaid: true },
    ctx(),
  )
  assert.equal(r.data.target, 'example.com')
  assert.equal(r.data.summary.referringDomains, 820)
  assert.equal(r.data.history.length, 2)
  assert.equal(r.data.history[0].date, '2026-10-01')
  assert.equal(r.data.costUsd, 0.04)
  assert(r.findings.some((f) => f.code === 'referring-domains-net-loss'))
  const hist = calls.findLast(
    (c) => c.path === 'backlinks/timeseries_new_lost_summary/live',
  )
  assert.equal(hist.task.date_to, '2026-12-07')
})

test('links.referring-domains sorts by rank and computes nofollow share', async () => {
  const r = await runReport(
    'links.referring-domains',
    { target: 'example.com', limit: 50, allowPaid: true },
    ctx(),
  )
  assert.deepEqual(
    r.data.domains.map((d) => d.domain),
    ['news.site', 'small.blog'],
  )
  assert.equal(r.data.domains[0].nofollowShare, 0.5)
  assert.equal(r.data.domains[1].nofollowShare, 0.25)
  assert(r.coverage.reasons.some((x) => x.includes('Showing 2 of 820')))
})

async function localProbes(t) {
  // Keep the provider targets in scope while the local HTTP fixture serves the page.
  const { Network } = await import('../dist/network.js')
  t.mock.method(Network.prototype, 'get', async (url) => {
    assert.equal(new URL(url).pathname, '/robots.txt')
    return {
      url,
      status: 200,
      headers: {},
      body: 'User-agent: *\nAllow: /',
      bytes: 22,
      redirects: [],
    }
  })
  const oldHop = Network.prototype.hop
  t.mock.method(Network.prototype, 'hop', function (url, method) {
    return oldHop.call(this, new URL(new URL(url).pathname, base).href, method)
  })
}
test('links.lost groups by target and probes live status', async (t) => {
  await localProbes(t)
  const r = await runReport(
    'links.lost',
    {
      target: 'example.com',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      allowPaid: true,
    },
    ctx(),
  )
  const call = calls.findLast((c) => c.path === 'backlinks/backlinks/live')
  assert.equal(call.task.backlinks_status_type, 'lost')
  assert.equal(call.task.filters[0][2], '2026-11-01 00:00:00 +00:00')
  assert.equal(r.data.summary.lostLinks, 3)
  const gone = r.data.targets.find((t) => t.target.endsWith('/gone'))
  assert.equal(gone.lostLinks, 2)
  assert.equal(gone.liveStatus, 404)
  assert.equal(gone.recoveryCandidate, true)
  const live = r.data.targets.find((t) => t.target.endsWith('/live'))
  assert.equal(live.liveOutcome, 'ok')
  assert.equal(r.findings.length, 1)
  assert.equal(r.findings[0].code, 'lost-link-broken-target')
  await assert.rejects(
    runReport(
      'links.lost',
      {
        target: 'example.com',
        startDate: '2026-12-01',
        endDate: '2026-11-01',
        allowPaid: true,
      },
      ctx(),
    ),
    { code: 'INVALID_DATE' },
  )
})

test('links.lost leaves private targets unverified without allowPrivate', async (t) => {
  await localProbes(t)
  const r = await runReport(
    'links.lost',
    { target: 'example.com', allowPaid: true },
    { ...ctx(), network: {} },
  )
  assert(r.data.targets.every((t) => t.liveOutcome === 'unverified'))
  assert.equal(r.findings.length, 0)
})

test('links.gap lists domains linking to competitors only', async () => {
  const r = await runReport(
    'links.gap',
    {
      target: 'example.com',
      competitors: ['rival.com', 'other-rival.com'],
      allowPaid: true,
    },
    ctx(),
  )
  const call = calls.findLast(
    (c) => c.path === 'backlinks/domain_intersection/live',
  )
  assert.deepEqual(call.task.exclude_targets, ['example.com'])
  assert.deepEqual(r.data.domains[0].linksTo, ['other-rival.com', 'rival.com'])
  assert.deepEqual(r.data.domains[1].linksTo, ['rival.com'])
  assert.equal(r.findings.length, 1)
  assert.equal(r.findings[0].url, 'https://review.site/')
  await assert.rejects(
    runReport(
      'links.gap',
      { target: 'example.com', competitors: ['example.com'], allowPaid: true },
      ctx(),
    ),
    { code: 'INVALID_INPUT' },
  )
})

test('links.anchors classifies anchors', async () => {
  const r = await runReport(
    'links.anchors',
    { target: 'example.com', allowPaid: true },
    ctx(),
  )
  const types = Object.fromEntries(
    r.data.anchors.map((a) => [a.anchor, a.type]),
  )
  assert.equal(types.Example, 'branded')
  assert.equal(types['https://example.com'], 'url')
  assert.equal(types['click here'], 'generic')
  assert.equal(types['budget template'], 'other')
  assert.equal(r.data.distribution[0].type, 'branded')
})

test('keywords.ai-overview detects presence and citation', async () => {
  const r = await runReport(
    'keywords.ai-overview',
    {
      target: 'example.com',
      keywords: ['Budget Template', 'budget app', 'budget tips'],
      allowPaid: true,
    },
    ctx(),
  )
  const call = calls.findLast(
    (c) => c.path === 'serp/google/organic/live/advanced',
  )
  assert.equal(call.task.load_async_ai_overview, true)
  const by = Object.fromEntries(r.data.keywords.map((k) => [k.keyword, k]))
  assert.equal(by['budget template'].cited, true)
  assert.deepEqual(by['budget template'].citedDomains, [
    'example.com',
    'rival.com',
  ])
  assert.equal(by['budget template'].organicPosition, 2)
  assert.equal(by['budget app'].aiOverview, true)
  assert.equal(by['budget app'].cited, false)
  assert.equal(by['budget tips'].aiOverview, false)
  assert.deepEqual(r.data.summary, { checked: 3, withAiOverview: 2, cited: 1 })
  assert.equal(r.findings.length, 1)
  assert.equal(r.findings[0].code, 'ai-overview-not-cited')
  assert(r.coverage.reasons.some((x) => x.includes('AI Mode')))
})

// --- snapshot-based reports ---------------------------------------------

const answer = (prompt, provider, citations, mentioned, cited) => ({
  prompt,
  provider,
  model: 'm',
  brand: { mentioned, position: mentioned ? 1 : null, cited },
  competitors: {},
  citedDomains: [],
  mode: 'search',
  searchObserved: true,
  evidence: {
    citedSources: citations.map((url) => ({ url, spans: 1 })),
    retrievedSources: [],
    generatedUrls: [],
    verifiedCitations: null,
  },
  citations,
  excerpt: '',
})
const researchReport = (generatedAt, answers) => ({
  schemaVersion: 1,
  id: 'ai.prompt-changes',
  generatedAt,
  coverage: { status: 'complete', reasons: [] },
  findings: [],
  data: {
    brand: { name: 'Example', domain: 'example.com' },
    competitors: [{ name: 'Rival', domain: 'rival.com' }],
    providers: ['perplexity'],
    prompts: [...new Set(answers.map((a) => a.prompt))].map((text) => ({
      text,
      generated: false,
    })),
    mode: 'search',
    samples: 1,
    promptSetKey: 'k',
    answers,
    failures: [],
  },
})
async function seededStore(name) {
  const store = new LocalStore(join(dir, name))
  await store.write(
    'snapshot-1764900000000-aaaa0001',
    researchReport('2026-11-23T10:00:00.000Z', [
      answer(
        'best budget template',
        'perplexity',
        ['https://www.example.com/templates/', 'https://example.com/old'],
        true,
        true,
      ),
      answer(
        'budget app for couples',
        'perplexity',
        ['https://rival.com/app'],
        false,
        false,
      ),
    ]),
  )
  await store.write(
    'snapshot-1765500000000-aaaa0002',
    researchReport('2026-11-30T10:00:00.000Z', [
      answer(
        'best budget template',
        'perplexity',
        ['https://example.com/templates?ref=x', 'https://rival.com/budget'],
        true,
        true,
      ),
      answer(
        'budget app for couples',
        'perplexity',
        ['https://rival.com/app'],
        false,
        false,
      ),
    ]),
  )
  return store
}

test('ai.citations builds a URL ledger with trends and competitor URLs', async () => {
  const store = await seededStore('cite')
  const r = await runReport('ai.citations', {}, ctx({ store }))
  assert.equal(r.data.domain, 'example.com')
  assert.equal(r.data.runs.length, 2)
  const templates = r.data.pages.find((p) => p.key === 'example.com/templates')
  assert.equal(templates.timesCited, 2)
  assert.deepEqual(templates.perRun, [1, 1])
  assert.equal(templates.trend, 'flat')
  const old = r.data.pages.find((p) => p.key === 'example.com/old')
  assert.equal(old.trend, 'lost')
  assert(r.findings.some((f) => f.code === 'citation-lost'))
  assert(
    r.findings.some(
      (f) =>
        f.code === 'competitor-cited-instead' &&
        f.url === 'https://rival.com/app',
    ),
  )
  assert.equal(r.data.competitorUrls[0].url, 'https://rival.com/app')
  assert.equal(r.data.summary.promptsWithBrandCitation, 1)
})

test('ai.citations joins GA4 AI referral sessions per landing page', async () => {
  const store = await seededStore('cite-ga')
  const gaFetch = async (url, init) => {
    assert.match(url, /analyticsdata\.googleapis\.com/)
    const body = JSON.parse(init.body)
    assert.equal(body.dateRanges[0].endDate, '2026-12-06')
    assert.deepEqual(
      body.dimensions.map((d) => d.name),
      [
        'sessionSource',
        'landingPage',
        'hostName',
        'sessionDefaultChannelGroup',
      ],
    )
    return json({
      rowCount: 2,
      rows: [
        {
          dimensionValues: [
            { value: 'chatgpt.com' },
            { value: '/templates?utm_source=chatgpt.com' },
            { value: 'www.example.com' },
            { value: 'Referral' },
          ],
          metricValues: [{ value: '7' }],
        },
        {
          dimensionValues: [
            { value: 'perplexity.ai' },
            { value: '/pricing' },
            { value: 'example.com' },
            { value: 'AI Assistant' },
          ],
          metricValues: [{ value: '3' }],
        },
      ],
    })
  }
  const r = await runReport(
    'ai.citations',
    { property: '123' },
    ctx({ store, google: { accessToken: 't', fetch: gaFetch } }),
  )
  const templates = r.data.pages.find((p) => p.key === 'example.com/templates')
  assert.equal(templates.aiReferralSessions, 7)
  assert.equal(r.data.referrals.citedAndReferred, 1)
  assert.deepEqual(r.data.referrals.referredNotCited, [
    { landingPage: '/pricing', sessions: 3 },
  ])
  assert.equal(
    r.data.pages.find((p) => p.key === 'example.com/old').aiReferralSessions,
    null,
  )
  assert.deepEqual(r.data.referrals.unmatchedCitations, [
    'https://example.com/old',
  ])
  assert(!r.findings.some((f) => f.code === 'cited-not-referred'))
})

test('ai.citations handles empty storage and fresh-run paid gate', async () => {
  const store = new LocalStore(join(dir, 'empty'))
  const r = await runReport(
    'ai.citations',
    { domain: 'example.com' },
    ctx({ store }),
  )
  assert.equal(r.coverage.status, 'unavailable')
  await assert.rejects(
    runReport(
      'ai.citations',
      { fresh: { brand: 'Example', prompts: ['best budget tool'] } },
      ctx({ store, env: { OPENAI_API_KEY: 'x' } }),
    ),
    { code: 'PAID_CONFIRMATION' },
  )
  await assert.rejects(
    runReport('ai.citations', {}, { ...ctx(), store: undefined }),
    { code: 'STORE_REQUIRED' },
  )
})

test('reporting.share-of-voice combines rank and AI snapshots weekly', async () => {
  const store = await seededStore('sov')
  const rank = (generatedAt, rows) => ({
    schemaVersion: 1,
    id: 'search.rank-tracking',
    generatedAt,
    coverage: { status: 'complete', reasons: [] },
    findings: [],
    data: { site: 'sc-domain:example.com', list: 'budget', rows },
  })
  await store.write(
    'snapshot-1764900000001-bbbb0001',
    rank('2026-11-24T09:00:00.000Z', [
      { keyword: 'budget template', position: 1 },
      { keyword: 'budget app', position: 11 },
    ]),
  )
  await store.write(
    'snapshot-1765500000001-bbbb0002',
    rank('2026-12-01T09:00:00.000Z', [
      { keyword: 'budget template', position: 21 },
      { keyword: 'budget app', position: 31 },
    ]),
  )
  await store.write('keywords-budget', {
    name: 'budget',
    keywords: ['budget template', 'budget app'],
    updatedAt: '2026-11-01T00:00:00Z',
  })
  const r = await runReport(
    'reporting.share-of-voice',
    { groups: [{ name: 'Budgeting', list: 'budget' }] },
    ctx({ store }),
  )
  assert.deepEqual(r.data.weeks, ['2026-11-23', '2026-11-30'])
  const [w1, w2] = r.data.groups[0].points
  assert.equal(w1.rankScore, 0.75)
  assert.equal(w1.aiAnswers, 2)
  assert.equal(w1.aiScore, 0.5)
  assert.equal(w1.score, 62.5)
  assert.equal(w2.rankScore, 0)
  assert.equal(w2.score, 25)
  assert(r.findings.some((f) => f.code === 'share-of-voice-down'))
  assert(r.coverage.reasons.some((x) => x.includes('searchConsole')))
  assert.match(r.data.formula.rankScore, /21 - position/)
})

test('reporting.share-of-voice is unavailable with no saved sources', async () => {
  const store = new LocalStore(join(dir, 'sov-empty'))
  const r = await runReport(
    'reporting.share-of-voice',
    { groups: [{ name: 'A', keywords: ['x'] }] },
    ctx({ store }),
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert(r.coverage.reasons.some((x) => x.includes('rank, ai')))
  await assert.rejects(
    runReport(
      'reporting.share-of-voice',
      { groups: [{ name: 'A', list: 'missing' }] },
      ctx({ store }),
    ),
    { code: 'KEYWORDS_MISSING' },
  )
})

test('site.finding-guide covers deep-offsite finding codes', async () => {
  for (const code of [
    'citation-lost',
    'competitor-cited-instead',
    'cited-not-referred',
    'referring-domains-net-loss',
    'lost-link-broken-target',
    'link-gap-domain',
    'ai-overview-not-cited',
    'share-of-voice-down',
  ]) {
    const r = await runReport('site.finding-guide', { code })
    assert.equal(r.data.issues[0].code, code)
    assert(r.data.issues[0].verify.length > 10)
  }
})

test('URL ledger needs observed search and a matched sample before inferring lost citations', async () => {
  const store = await seededStore('cite-coverage')
  const name = 'snapshot-1765500000000-aaaa0002'
  const full = await store.read(name)
  for (const change of [
    (a) => {
      a.searchObserved = false
    },
    (a) => {
      delete a.searchObserved
    },
    (a) => {
      a.evidence.citedSources = []
    },
    (a) => {
      a.model = 'different-model'
    },
    (a) => {
      a.incomplete = true
    },
    (a) => {
      a.mode = 'model-only'
    },
    (a) => {
      a.sample = 2
    },
    (a) => {
      a.evidence.citedSources = [
        { url: 'https://example.com/users/private-name' },
      ]
    },
    (_, r) => {
      r.answers.push(r.answers[0])
    },
    (_, r) => {
      r.answers.pop()
    },
  ]) {
    const copy = structuredClone(full)
    change(copy.data.answers[0], copy.data)
    await store.write(name, copy)
    const r = await runReport('ai.citations', {}, ctx({ store }))
    assert.equal(r.data.summary.trendsComparable, false)
    assert.ok(r.data.pages.every((p) => p.trend === 'unknown'))
    assert.ok(
      !r.findings.some(
        (f) =>
          f.code === 'citation-lost' || f.code === 'competitor-cited-instead',
      ),
    )
    assert.doesNotMatch(JSON.stringify(r), /private-name/)
  }
})
test('a verified destination remains distinct from repeated annotations and query tokens are withheld', async () => {
  const store = await seededStore('cite-verified')
  const name = 'snapshot-1765500000000-aaaa0002'
  const raw = await store.read(name)
  const a = raw.data.answers[0]
  const url = 'https://example.com/landing?token=private-token'
  a.evidence.citedSources.push({ url, spans: 3 })
  a.evidence.verifiedCitations = [
    {
      url,
      finalUrl: 'https://example.com/templates/?token=private-token',
      status: 200,
    },
  ]
  await store.write(name, raw)
  const r = await runReport('ai.citations', {}, ctx({ store }))
  const p = r.data.pages.find((item) => item.key === 'example.com/templates')
  assert.equal(p.timesCited, 2)
  assert.equal(p.verifiedAnswers, 1)
  assert.deepEqual(p.perRun, [1, 1])
  assert.equal(
    r.data.pages.find((item) => item.key === 'example.com/old').verifiedAnswers,
    0,
  )
  assert.doesNotMatch(JSON.stringify(r), /private-token|ref=x/)
})
test('assistant traffic join excludes paid, organic and private paths and only flags an explicit unsuppressed zero', async () => {
  const store = await seededStore('cite-channel')
  const event = (path, channel, n) => ({
    dimensionValues: ['chatgpt.com', path, 'example.com', channel].map(
      (value) => ({ value }),
    ),
    metricValues: [{ value: String(n) }],
  })
  const run = (body) =>
    runReport(
      'ai.citations',
      { property: '123' },
      ctx({
        store,
        google: { accessToken: 't', fetch: async () => json(body) },
      }),
    )
  const rows = [
    event('/templates', 'Paid Search', 95),
    event('/templates', 'Organic Search', 100),
    event('/templates', 'Referral', 3),
    event('/old', 'AI Assistant', 0),
  ]
  const r = await run({ rows, rowCount: 4 })
  assert.equal(
    r.data.pages.find((p) => p.key === 'example.com/templates')
      .aiReferralSessions,
    3,
  )
  assert.deepEqual(r.data.referrals.citedNotReferred, [
    'https://example.com/old',
  ])
  assert.equal(
    r.findings.filter((f) => f.code === 'cited-not-referred').length,
    1,
  )
  for (const flags of [
    {},
    { rowCount: 5 },
    { rowCount: 4, metadata: { subjectToThresholding: true } },
    { rowCount: 4, metadata: { samplingMetadatas: [{}] } },
    {
      rowCount: 5,
      rows: [...rows, event('/accounts/private-name', 'Referral', 11)],
    },
  ]) {
    const partial = await run({ rows, ...flags })
    assert.equal(partial.data.referrals.limited, true)
    assert.ok(!partial.findings.some((f) => f.code === 'cited-not-referred'))
    assert.deepEqual(partial.data.referrals.citedNotReferred, [])
    assert.doesNotMatch(JSON.stringify(partial), /private-name/)
  }
  const failed = await run({ rows, rowCount: -1 })
  assert.equal(failed.data.referrals, null)
  assert.equal(failed.data.pages.length, 2)
  assert.match(failed.coverage.reasons.join(' '), /join unavailable/)
})

test('competitor citation alerts exclude named comparisons while retaining their source records', async () => {
  const store = new LocalStore(join(dir, 'named-comparisons'))
  const prompt = 'Which alternatives to Rival work for couples?'
  const named = researchReport('2026-12-01T10:00:00.000Z', [
    answer(prompt, 'perplexity', ['https://rival.com/compare'], false, false),
    answer(
      'Budget app for couples?',
      'perplexity',
      ['https://rival.com/app'],
      false,
      false,
    ),
  ])
  await store.write('snapshot-1765500000000-aaaa0003', named)
  const report = await runReport('ai.citations', {}, ctx({ store }))
  assert.ok(report.data.competitorUrls.some((p) => p.prompts.includes(prompt)))
  assert.deepEqual(
    report.findings
      .filter((f) => f.code === 'competitor-cited-instead')
      .map((f) => f.url),
    ['https://rival.com/app'],
  )
})
