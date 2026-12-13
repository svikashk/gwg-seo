import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  aiAssistantOf,
  analyzeCrmPipeline,
  landingPath,
  listReports,
  runReport,
} from '../dist/index.js'

const TOKEN = 'pat-test-hubspot-91c2'
const env = { HUBSPOT_ACCESS_TOKEN: TOKEN }
const now = new Date('2026-12-07T00:00:00Z')
const noToken = (v) =>
  assert.ok(!JSON.stringify(v).includes(TOKEN), 'token leaked')

// Shapes mirror HubSpot's documented CRM search, associations v4 batch read
// and deals batch read responses. Fictional data.
const contact = (id, properties) => ({
  id,
  properties: { hs_object_id: id, ...properties },
  createdAt: properties.createdate,
  updatedAt: properties.createdate,
  archived: false,
})
const CONTACTS = [
  contact('101', {
    createdate: '2026-11-02T10:00:00.000Z',
    hs_analytics_source: 'ORGANIC_SEARCH',
    hs_analytics_first_url: 'https://acme.example/guide/?ref=x',
    lifecyclestage: 'customer',
  }),
  contact('102', {
    createdate: '2026-11-03T10:00:00.000Z',
    hs_analytics_source: 'ORGANIC_SEARCH',
    hs_analytics_first_url: 'https://acme.example/guide',
    lifecyclestage: 'salesqualifiedlead',
  }),
  contact('103', {
    createdate: '2026-11-04T10:00:00.000Z',
    hs_analytics_source: 'AI_REFERRALS',
    hs_analytics_first_referrer: 'https://chatgpt.com/',
    hs_analytics_first_url: 'https://acme.example/pricing',
    lifecyclestage: 'opportunity',
  }),
  contact('104', {
    createdate: '2026-11-05T10:00:00.000Z',
    hs_analytics_source: 'REFERRALS',
    hs_analytics_first_referrer: 'https://www.perplexity.ai/search',
    hs_analytics_first_url:
      'https://acme.example/pricing?utm_source=perplexity.ai',
    lifecyclestage: 'lead',
    hs_lifecyclestage_marketingqualifiedlead_date: '2026-11-06T00:00:00Z',
  }),
  contact('105', {
    createdate: '2026-11-06T10:00:00.000Z',
    hs_analytics_source: 'DIRECT_TRAFFIC',
    hs_analytics_first_url: 'https://acme.example/direct',
    lifecyclestage: 'subscriber',
  }),
]
const ASSOC = {
  101: ['9001', '9002'],
  102: ['9002', '9003'],
  103: ['9004'],
}
const deal = (id, amount, won, closed) => ({
  id,
  properties: {
    amount: String(amount),
    dealstage: won ? 'closedwon' : closed ? 'closedlost' : 'contractsent',
    hs_is_closed_won: String(won),
    hs_is_closed: String(closed),
    deal_currency_code: 'USD',
  },
})
const DEALS = {
  9001: deal('9001', 5000, true, true),
  9002: deal('9002', 2000, false, false),
  9003: deal('9003', 1000, false, true),
  9004: deal('9004', 3000, false, false),
}

function hubspotFetch(log, { contacts = CONTACTS, broken = false } = {}) {
  let limited = false
  return async (url, init) => {
    const path = new URL(String(url)).pathname
    const body = JSON.parse(init.body)
    log.push({ path, body, auth: init.headers.Authorization })
    const json = (v, status = 200, headers = {}) =>
      new Response(JSON.stringify(v), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      })
    if (path === '/crm/v3/objects/contacts/search') {
      if (broken) return json({ total: 1, rows: [] })
      if (!limited) {
        limited = true
        return json({ status: 'error', category: 'RATE_LIMITS' }, 429, {
          'retry-after': '0',
        })
      }
      const start = Number(body.after ?? 0)
      const page = contacts.slice(start, start + 3)
      return json({
        total: contacts.length,
        results: page,
        ...(start + 3 < contacts.length
          ? { paging: { next: { after: String(start + 3) } } }
          : {}),
      })
    }
    if (path === '/crm/v4/associations/contacts/deals/batch/read')
      return json({
        status: 'COMPLETE',
        results: body.inputs.map((i) => ({
          from: { id: i.id },
          to: (ASSOC[i.id] ?? []).map((d) => ({
            toObjectId: Number(d),
            associationTypes: [
              { category: 'HUBSPOT_DEFINED', typeId: 4, label: null },
            ],
          })),
        })),
        startedAt: '2026-12-07T00:00:00Z',
        completedAt: '2026-12-07T00:00:01Z',
      })
    if (path === '/crm/v3/objects/deals/batch/read')
      return json({
        status: 'COMPLETE',
        results: body.inputs.map((i) => DEALS[i.id]).filter(Boolean),
      })
    return json({}, 404)
  }
}

const pages = [
  { page: 'https://acme.example/guide/', clicks: 2000 },
  { page: 'https://acme.example/pricing', clicks: 1000 },
  { page: 'https://acme.example/blog/x', clicks: 800 },
]

test('crm reports are listed with the hubspot requirement', () => {
  const ids = Object.fromEntries(listReports().map((r) => [r.id, r]))
  for (const id of ['crm.organic-pipeline', 'crm.ai-referral-pipeline'])
    assert.deepEqual(ids[id].requires, [
      'hubspot',
      'salesforce',
      'google-search-console',
    ])
})

test('crm.organic-pipeline aggregates stages, deals and per-1,000-click results', async () => {
  const log = []
  const r = await runReport(
    'crm.organic-pipeline',
    { startDate: '2026-11-01', endDate: '2026-11-30', pages },
    { fetch: hubspotFetch(log), env, now },
  )
  noToken(r)
  const search = log.filter((l) => l.path.endsWith('/contacts/search'))
  assert.equal(search.length, 3) // one 429 retry, then two pages
  assert.equal(search[0].body.filterGroups[0].filters[0].operator, 'BETWEEN')
  assert.equal(
    search[0].body.filterGroups[0].filters[0].value,
    String(Date.parse('2026-11-01T00:00:00.000Z')),
  )
  assert.equal(search[2].body.after, '3')
  for (const p of ['email', 'firstname', 'lastname', 'phone'])
    assert.ok(!search[0].body.properties.includes(p))
  assert.equal(log[0].auth, `Bearer ${TOKEN}`)

  const t = r.data.totals
  assert.equal(r.data.contactsAnalyzed, 5)
  assert.deepEqual(t.stages, {
    lead: 4,
    mql: 4,
    sql: 3,
    opportunity: 2,
    customer: 1,
  })
  assert.equal(t.deals, 4)
  assert.equal(t.closedWonDeals, 1)
  assert.equal(t.closedLostDeals, 1)
  assert.equal(t.closedWonRevenue, 5000)
  assert.equal(t.openPipeline, 5000)
  assert.equal(r.data.currency, 'USD')

  const guide = r.data.landingPages.find((p) => p.path === '/guide')
  assert.equal(guide.contacts, 2)
  assert.equal(guide.deals, 3)
  assert.equal(guide.clicks, 2000)
  assert.deepEqual(guide.per1000Clicks, {
    contacts: 1,
    sqls: 1,
    pipeline: 3500,
    revenue: 2500,
  })
  const organic = r.data.bySource.find((s) => s.source === 'ORGANIC_SEARCH')
  assert.equal(organic.contacts, 2)
  assert.equal(organic.closedWonRevenue, 5000)
  assert.deepEqual(
    r.findings.map((f) => [f.code, f.url]),
    [
      ['crm-clicks-without-leads', '/blog/x'],
      ['crm-ai-source-mismatch', '(all)'],
    ],
  )
  assert.ok(r.coverage.reasons.some((x) => /first-touch/.test(x)))
  assert.ok(r.coverage.reasons.some((x) => /counted once/.test(x)))
  assert.ok(!JSON.stringify(r.data).includes('"101"'), 'contact id leaked')
})

test('crm.ai-referral-pipeline keeps AI first touches and flags source mismatches', async () => {
  const r = await runReport(
    'crm.ai-referral-pipeline',
    { startDate: '2026-11-01', endDate: '2026-11-30' },
    { fetch: hubspotFetch([]), env, now },
  )
  assert.equal(r.data.contactsAnalyzed, 2)
  assert.deepEqual(
    r.data.byAssistant.map((a) => [a.assistant, a.contacts, a.openPipeline]),
    [
      ['ChatGPT', 1, 3000],
      ['Perplexity', 1, 0],
    ],
  )
  assert.equal(r.data.landingPages[0].path, '/pricing')
  assert.ok(r.findings.some((f) => f.code === 'crm-ai-source-mismatch'))
})

test('crm reports are unavailable with no contacts and reject bad responses', async () => {
  const empty = await runReport(
    'crm.organic-pipeline',
    {},
    { fetch: hubspotFetch([], { contacts: [] }), env, now },
  )
  assert.equal(empty.coverage.status, 'unavailable')
  assert.deepEqual(empty.data.window, {
    startDate: '2026-09-08',
    endDate: '2026-12-06',
  })
  await assert.rejects(
    runReport(
      'crm.organic-pipeline',
      {},
      { fetch: hubspotFetch([], { broken: true }), env, now },
    ),
    { code: 'HUBSPOT_RESPONSE' },
  )
  await assert.rejects(
    runReport('crm.organic-pipeline', {}, { fetch: hubspotFetch([]), env: {} }),
    { code: 'CREDENTIAL_MISSING' },
  )
  await assert.rejects(
    runReport(
      'crm.organic-pipeline',
      { startDate: '2026-12-01', endDate: '2026-11-01' },
      { fetch: hubspotFetch([]), env, now },
    ),
    { code: 'INVALID_DATE' },
  )
  await assert.rejects(
    runReport('crm.organic-pipeline', { maxContacts: 20000 }, { env }),
    { code: 'INVALID_INPUT' },
  )
})

test('crm helpers: landing paths and AI detection', () => {
  assert.equal(landingPath('https://acme.example/a/b/?q=1#x'), '/a/b')
  assert.equal(landingPath('https://acme.example/'), '/')
  assert.equal(landingPath(''), '(unknown)')
  assert.equal(
    aiAssistantOf({
      hs_analytics_first_url: 'https://acme.example/?utm_source=claude.ai',
    }),
    'Claude',
  )
  assert.equal(
    aiAssistantOf({ hs_analytics_source: 'AI_REFERRALS' }),
    'AI referral (unspecified)',
  )
  assert.equal(
    aiAssistantOf({ hs_analytics_source: 'ORGANIC_SEARCH' }),
    undefined,
  )
  const multi = analyzeCrmPipeline({
    contacts: [
      { id: 'a', properties: { hs_analytics_first_url: 'https://ex.com/p' } },
    ],
    deals: [
      {
        id: 'd1',
        properties: {
          hs_is_closed: 'false',
          amount: '100',
          deal_currency_code: 'EUR',
        },
      },
      {
        id: 'd2',
        properties: {
          hs_is_closed: 'false',
          amount: '50',
          deal_currency_code: 'EUR',
        },
      },
      {
        id: 'd3',
        properties: {
          hs_is_closed: 'false',
          amount: '70',
          deal_currency_code: 'GBP',
        },
      },
    ],
    contactDeals: { a: ['d1', 'd2', 'd3'] },
  })
  assert.equal(multi.data.currency, 'EUR')
  assert.equal(multi.data.totals.openPipeline, null)
  assert.equal(multi.data.totals.observedAmounts.open, 150)
  assert.ok(multi.reasons.some((x) => /other than EUR/.test(x)))
})

const dry = {
  env: {},
  now,
  fetch: async () => assert.fail('unexpected HubSpot request'),
  google: {
    accessToken: 'unused',
    fetch: async () => assert.fail('unexpected Google request'),
  },
}
const host = 'https://acme.example'
const guideUrl = `${host}/guide`
const demo = {
  startDate: '2026-11-01',
  endDate: '2026-11-30',
  currency: 'USD',
  icpIndustries: ['Software'],
  offline: {
    complete: true,
    contacts: [
      {
        id: 'buyer_private',
        createdAt: '2026-11-02T00:00:00Z',
        landingPage: `${guideUrl}/?ref=secret`,
        source: 'ORGANIC_SEARCH',
        stage: 'sql',
        industry: 'software',
        keywordGroup: 'migration-tools',
        dealIds: ['win_private', 'win_private', 'open_private'],
      },
      {
        id: 'later_private',
        createdAt: '2026-11-03T00:00:00Z',
        landingPage: `${host}/pricing`,
        referrer: 'https://chatgpt.com/share/secret',
        source: 'AI_REFERRALS',
        stage: 'mql',
        dealIds: ['win_private'],
      },
      {
        id: 'other_private',
        createdAt: '2026-11-04T00:00:00Z',
        landingPage: 'https://another.example/guide',
        source: 'DIRECT_TRAFFIC',
        stage: 'lead',
        industry: 'Retail',
        dealIds: [],
      },
    ],
    deals: [
      { id: 'win_private', status: 'won', amount: 5000, currency: 'USD' },
      { id: 'open_private', status: 'open', amount: 2000, currency: 'USD' },
    ],
  },
  pages: [
    { page: guideUrl, clicks: 140, impressions: 700, position: 7 },
    {
      page: `${guideUrl}/?variant=b`,
      clicks: 10,
      impressions: 300,
      position: 9,
    },
  ],
  previousPages: [
    { page: guideUrl, clicks: 200, impressions: 1000, position: 4 },
  ],
  investments: [{ page: guideUrl, currency: 'USD', amount: 1000 }],
}
const organic = (params = demo) =>
  runReport('crm.organic-pipeline', params, dry)
const ai = (params = demo) => runReport('crm.ai-referral-pipeline', params, dry)

test('offline cohort keeps domains separate and exposes observed qualified pipeline on declining pages', async () => {
  const result = await organic()
  const d = result.data
  assert.equal(d.provider, 'offline')
  assert.equal(d.scope, 'all-sources')
  assert.equal(d.totals.contacts, 3)
  assert.equal(d.totals.qualified, 1)
  assert.equal(d.totals.icpMatches, 1)
  assert.equal(d.totals.icpUnknown, 1)
  assert.equal(d.totals.qualifiedIcp, 1)
  assert.equal(d.evidence.sharedDeals, 1)
  assert.equal(d.totals.associatedDeals, 2)
  assert.equal(d.totals.closedWonRevenue, 5000)
  assert.equal(d.totals.qualifiedOpenPipeline, 2000)
  assert.equal(d.byKeywordGroup[0].keywordGroup, 'migration-tools')
  assert.equal(d.byKeywordGroup[0].qualifiedWonRevenue, 5000)
  assert.equal(d.landingPages[0].attributedWonValuePerCost, 5)
  assert.equal(
    d.landingPages.find((r) => r.host === 'another.example').clicks,
    null,
  )
  assert.deepEqual(d.rankingExposure, [
    {
      host: 'acme.example',
      path: '/guide',
      previousClicks: 200,
      clicks: 150,
      previousPosition: 4,
      position: 7.6,
      qualifiedOpenPipeline: 2000,
    },
  ])
  assert.doesNotMatch(JSON.stringify(result), /secret|_private|software/i)
  assert.equal(
    (await organic({ ...demo, organicOnly: true })).data.contactsAnalyzed,
    1,
  )
  assert.equal(
    (await organic({ ...demo, qualifiedStage: 'opportunity' })).data
      .rankingExposureTotal,
    0,
  )
  assert.equal(
    (await organic({ ...demo, previousPages: [] })).data.rankingExposureTotal,
    0,
  )
  assert.equal(
    (
      await organic({
        ...demo,
        previousPages: [{ page: guideUrl, clicks: 200 }],
      })
    ).data.rankingExposureTotal,
    0,
  )
  assert.equal(
    (
      await organic({
        ...demo,
        investments: [
          ...demo.investments,
          { page: guideUrl, amount: 100, currency: 'EUR' },
        ],
      })
    ).data.landingPages[0].attributedWonValuePerCost,
    undefined,
  )
})

test('channel filtering never steals credit for shared deals, and AI tags are distinct from referrers', async () => {
  const first = await ai()
  assert.equal(first.data.totals.associatedDeals, 1)
  assert.equal(first.data.totals.deals, 0)
  assert.equal(first.data.totals.closedWonRevenue, 0)
  assert.equal(first.data.byAssistant[0].assistant, 'ChatGPT')
  assert.equal(first.data.evidence.aiSignals.referrer, 1)
  assert.equal(first.data.landingPages[0].per1000Clicks, null)
  assert.equal(first.data.landingPages.length, 1)
  const last = await ai({
    ...demo,
    attribution: 'last-contact',
    qualifiedStage: 'mql',
  })
  assert.equal(last.data.totals.qualifiedWonRevenue, 5000)
  const other = await organic({
    ...demo,
    attribution: 'last-contact',
    organicOnly: true,
  })
  assert.equal(other.data.totals.qualifiedWonRevenue, 0)
  const tagged = structuredClone(demo)
  delete tagged.offline.contacts[1].referrer
  tagged.offline.contacts[1].landingPage = `${guideUrl}?utm_source=perplexity.ai`
  const campaign = await ai(tagged)
  assert.equal(campaign.data.evidence.aiSignals.utm, 1)
  assert.equal(campaign.data.evidence.aiSignals.referrer, 0)
  assert.equal(campaign.data.landingPages[0].per1000Clicks, null)
  assert.equal(
    aiAssistantOf({ hs_analytics_first_referrer: 'https://openai.com/about' }),
    undefined,
  )
  assert.equal(
    aiAssistantOf({
      hs_analytics_first_referrer: 'https://chatgpt.com.example/',
    }),
    undefined,
  )
})

test('unpriced, missing and unknown deals, partial contacts and incomplete searches are never treated as zero', async () => {
  for (const mutate of [
    (v) => {
      v.offline.complete = false
    },
    (v) => {
      v.offline.deals.pop()
    },
    (v) => {
      delete v.offline.deals[1].amount
    },
    (v) => {
      v.offline.deals[1].status = 'unknown'
    },
    (v) => {
      delete v.offline.deals[1].currency
    },
  ]) {
    const input = structuredClone(demo)
    mutate(input)
    const r = await organic(input)
    assert.equal(r.data.totals.openPipeline, null)
    assert.equal(r.data.rankingExposureTotal, 0)
    assert.equal(
      r.data.landingPages.find(
        (l) => l.host === 'acme.example' && l.path === '/guide',
      ).qualifiedOpenPipeline,
      null,
    )
    assert.equal(
      r.findings.some((f) => f.code.includes('without')),
      false,
    )
  }
  const empty = await organic({ ...demo, pages: [] })
  assert.equal(empty.data.clicks, null)
  assert.equal(empty.data.landingPages[0].clicks, null)
  const bad = structuredClone(demo)
  delete bad.offline.contacts[0].stage
  assert.equal((await organic(bad)).data.totals.qualifiedWonRevenue, null)
  const none = await organic({ ...demo, startDate: '2026-11-15' })
  assert.equal(none.coverage.status, 'unavailable')
  assert.equal(none.data.totals.closedWonRevenue, null)
})

test('sensitive paths and drill-down values stay out of output', async () => {
  for (const path of [
    'users/alice',
    'unsubscribe/alice',
    'alice%40example.org',
    'alice%2540example.org',
    'checkout/123456789',
    'abc%0Adef',
    'token/not-for-sharing',
  ])
    assert.equal(landingPath(`${host}/${path}`), '(unknown)')
  const result = analyzeCrmPipeline({
    contacts: [
      {
        id: 'sensitive',
        properties: {
          hs_analytics_first_url: `${host}/users/sensitive`,
          hs_analytics_source: 'sensitive@example.org',
          hs_analytics_source_data_1: 'sensitive@example.org',
        },
      },
    ],
    deals: [],
    contactDeals: {},
    clicks: [{ page: guideUrl, clicks: 900 }],
  })
  assert.doesNotMatch(JSON.stringify(result.data), /sensitive/i)
  assert.equal(result.findings.length, 0)
})

test('offline inputs reject mixed provider modes, ambiguous joins and invalid dates before any API call', async () => {
  for (const input of [
    { ...demo, site: host },
    { ...demo, startDate: '2026-11-31' },
    {
      ...demo,
      offline: {
        ...demo.offline,
        contacts: [...demo.offline.contacts, demo.offline.contacts[0]],
      },
    },
    {
      ...demo,
      offline: {
        ...demo.offline,
        deals: [...demo.offline.deals, demo.offline.deals[0]],
      },
    },
    {
      ...demo,
      offline: {
        ...demo.offline,
        contacts: [{ ...demo.offline.contacts[0], email: 'x@example.org' }],
      },
    },
    { ...demo, pages: undefined },
  ])
    await assert.rejects(organic(input), { code: 'INVALID_INPUT' })
})

test('HubSpot incomplete pages, association and deal failures keep contacts but withhold totals and no-lead claims', async () => {
  for (const failure of [
    'cap',
    'missing-contact',
    'association-page',
    'association-http',
    'deal-http',
  ]) {
    const fetchFixture = hubspotFetch([])
    const fetch = async (url, options) => {
      if (url.includes('/associations/') && failure.startsWith('association')) {
        if (failure === 'association-http')
          return new Response('private', { status: 403 })
        return Response.json({
          status: 'COMPLETE',
          results: [
            {
              from: { id: '101' },
              to: [],
              paging: { next: { after: 'token' } },
            },
          ],
        })
      }
      if (url.includes('/associations/') && failure === 'missing-contact')
        return Response.json({ status: 'COMPLETE', results: [] })
      if (url.includes('/objects/deals/') && failure === 'deal-http')
        return new Response('private', { status: 500 })
      return fetchFixture(url, options)
    }
    const r = await runReport(
      'crm.organic-pipeline',
      { pages, maxContacts: failure === 'cap' ? 2 : 10 },
      { fetch, env, now },
    )
    assert.ok(r.data.contactsAnalyzed > 0)
    assert.equal(r.data.evidence.incompleteDeals, true)
    assert.equal(r.data.totals.closedWonRevenue, null)
    assert.equal(r.data.totals.openPipeline, null)
    assert.ok(!r.findings.some((f) => f.code.includes('without')))
    assert.doesNotMatch(JSON.stringify(r), /private|pat-test-hubspot/)
  }
})

test('HubSpot and Search Console fixtures compare equal windows and survive a failed prior read', async () => {
  for (const fail of [false, true]) {
    const requests = [],
      log = []
    const google = {
      accessToken: 'fake',
      fetch: async (_url, init) => {
        const { startDate, endDate } = JSON.parse(init.body)
        requests.push([startDate, endDate])
        if (fail && requests.length === 2)
          return new Response('sensitive', { status: 403 })
        const prior = requests.length === 2
        return Response.json({
          rows: [
            {
              keys: [guideUrl],
              clicks: prior ? 200 : 140,
              impressions: 1000,
              ctr: 0.1,
              position: prior ? 2 : 8,
            },
          ],
        })
      },
    }
    const r = await runReport(
      'crm.organic-pipeline',
      {
        site: host,
        startDate: demo.startDate,
        endDate: demo.endDate,
        compareRankings: true,
        icpIndustries: ['retail'],
      },
      { fetch: hubspotFetch(log), env, google, now },
    )
    assert.deepEqual(requests, [
      ['2026-11-01', '2026-11-30'],
      ['2026-10-02', '2026-10-31'],
    ])
    assert.ok(log[0].body.properties.includes('industry'))
    assert.equal(r.data.totals.closedWonRevenue, 5000)
    assert.equal(r.data.evidence.incompleteSearch, fail)
    assert.equal(
      r.data.rankingExposure?.[0].qualifiedOpenPipeline,
      fail ? undefined : 2000,
    )
    assert.doesNotMatch(JSON.stringify(r), /sensitive|pat-test-hubspot/)
  }
})

test('partial exports retain counts while suppressing ratios and misleading ranking conclusions', async () => {
  const limited = await organic({ ...demo, incompleteSearch: true })
  assert.equal(limited.data.evidence.incompleteSearch, true)
  assert.equal(limited.data.evidence.rankingPagesCompared, 0)
  assert.equal(limited.data.landingPages[0].clicks, 150)
  assert.equal(limited.data.landingPages[0].per1000Clicks, null)
  await assert.rejects(
    organic({ ...demo, pages: [...demo.pages, demo.pages[0]] }),
    { code: 'INVALID_INPUT' },
  )
})

test('shared links do not turn into false no-pipeline alerts when credit goes elsewhere', async () => {
  const input = structuredClone(demo)
  for (let i = 0; i < 10; i++)
    input.offline.contacts.push({
      ...input.offline.contacts[1],
      id: `additional_${i}`,
    })
  const r = await ai(input)
  assert.equal(r.data.contactsAnalyzed, 11)
  assert.equal(r.data.totals.deals, 0)
  assert.equal(r.data.totals.associatedDeals, 1)
  assert.ok(!r.findings.some((f) => f.code.includes('without-pipeline')))
})

test('individual reads confirm empty associations, suppress incomplete reads and separate conversion evidence', async () => {
  const input = {
    conversionPageProperty: 'subscribed_from_url',
    individualAssociations: true,
    maxContacts: 25,
  }
  for (const result of [
    { results: [] },
    { results: [], paging: { next: { after: '5' } } },
    { results: [{}] },
    { results: [], numErrors: 1 },
    null,
  ]) {
    const fetch = async (url, init) => {
      if (url.endsWith('/contacts/search')) {
        assert.ok(
          JSON.parse(init.body).properties.includes('subscribed_from_url'),
        )
        return Response.json({
          total: 1,
          results: [
            contact('99', {
              createdate: '2026-11-01T10:00:00Z',
              subscribed_from_url:
                'https://acme.example/report/?utm_source=chatgpt.com&email=secret',
            }),
          ],
        })
      }
      assert.equal(init.method, 'GET')
      assert.equal(
        url,
        'https://api.hubapi.com/crm/v4/objects/contacts/99/associations/deals?limit=100',
      )
      return result
        ? Response.json(result)
        : new Response(null, { status: 403 })
    }
    const r = await runReport('crm.organic-pipeline', input, {
      fetch,
      env,
      now,
    })
    assert.equal(r.data.evidence.unknownLandingPages, 1)
    assert.equal(r.data.evidence.recordedConversionPages, 1)
    assert.equal(r.data.byConversionPage[0].path, '/report')
    assert.equal(r.data.byConversionPage[0].contacts, 1)
    assert.equal(r.data.byAssistant.length, 0)
    assert.equal(
      r.data.evidence.incompleteDeals,
      !!(!result || result.numErrors || result.paging || result.results.length),
    )
    assert.doesNotMatch(JSON.stringify(r.data), /secret|chatgpt/)
  }
  for (const bad of [
    { ...input, maxContacts: 26 },
    { ...input, conversionPageProperty: 'email' },
  ]) {
    await assert.rejects(
      runReport('crm.organic-pipeline', bad, {
        fetch: async () => assert.fail(),
        env,
        now,
      }),
    )
  }
})
test('offline conversion pages group independently and withhold private paths', async () => {
  const v = structuredClone(demo)
  v.offline.contacts[0].conversionPage = 'https://acme.example/join'
  v.offline.contacts[1].conversionPage = 'https://acme.example/users/private'
  const { data } = await organic(v)
  assert.deepEqual(
    data.byConversionPage.map((p) => p.path),
    ['/join'],
  )
  assert.equal(data.byConversionPage[0].closedWonRevenue, 5000)
  assert.deepEqual(data.totals, (await organic(demo)).data.totals)
})

test('commercial comparison separates attributed margin and spend from pipeline and keeps missing evidence unknown', async () => {
  const input = { ...demo, organicOnly: true, grossMarginPct: 75 }
  const row = async (params) =>
    (await organic(params)).data.landingPages.find(
      (p) => p.host === 'acme.example' && p.path === '/guide',
    )
  const p = await row(input)
  assert.equal(p.attributedGrossProfit, 3750)
  assert.equal(p.attributedContribution, 2750)
  assert.equal(p.breakEvenAttributedWonValue, 1333.33)
  assert.equal(p.qualifiedOpenPipeline, 2000)
  assert.equal(
    (await row({ ...input, attribution: 'last-contact' }))
      .attributedContribution,
    -1000,
  )
  assert.equal(
    (await row({ ...input, grossMarginPct: 0 })).breakEvenAttributedWonValue,
    null,
  )
  const missing = structuredClone(input)
  missing.offline.complete = false
  assert.equal((await row(missing)).attributedContribution, null)
  const omitted = structuredClone(input)
  omitted.offline.contacts.push({
    ...omitted.offline.contacts[0],
    id: 'missing',
    landingPage: undefined,
    dealIds: [],
  })
  const incomplete = await row(omitted)
  assert.equal(incomplete.attributedWonValuePerCost, null)
  assert.equal(incomplete.attributedGrossProfit, null)
  await assert.rejects(organic({ ...input, investments: [] }), /investments/)
  await assert.rejects(organic({ ...input, grossMarginPct: 101 }), {
    code: 'INVALID_INPUT',
  })
})
