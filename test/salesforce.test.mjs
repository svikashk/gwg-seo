import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import {
  salesforceCohort,
  salesforceFieldsSchema,
} from '../dist/providers/salesforce.js'
import { analyzeCrmPipeline } from '../dist/reports/crm-analysis.js'

const env = {
  SALESFORCE_INSTANCE_URL: 'https://acme--qa.sandbox.my.salesforce.com/',
  SALESFORCE_ACCESS_TOKEN: 'test-only!not-a-credential',
}
const api = '/services/data/v64.0'
const input = {
  startDate: '2026-11-01',
  endDate: '2026-11-30',
  maxContacts: 50,
}
const fields = {
  landingPage: 'First_URL__c',
  conversionPage: 'Trial_Page__c',
  referrer: 'Original_Referrer__c',
  source: 'LeadSource',
  stage: 'Lifecycle__c',
  industry: 'Sector__c',
  keywordGroup: 'Keyword_Segment__c',
  sourceMap: {
    'SEO landing page': 'ORGANIC_SEARCH',
    'Chat assistant': 'AI_REFERRALS',
  },
  stageMap: { 'Sales accepted': 'sql', 'New lead': 'lead' },
}
const id = (prefix, n) => prefix + String(n).padStart(15, '0')
const contact = (n, extra = {}) => ({
  Id: id('003', n),
  CreatedDate: '2026-11-01T00:00:00.000+0000',
  ...extra,
})
const mapped = (n, extra) =>
  contact(n, {
    LeadSource: 'SEO landing page',
    First_URL__c: 'https://shop.example/manual/?customer=PRIVATE#session',
    Trial_Page__c: 'https://shop.example/demo/?name=PRIVATE',
    Original_Referrer__c: null,
    Lifecycle__c: 'Sales accepted',
    Sector__c: 'Software',
    Keyword_Segment__c: 'installation',
    Email: 'PRIVATE@example.test',
    ...extra,
  })
const role = (c, d) => ({
  ContactId: id('003', c),
  OpportunityId: id('006', d),
})
const deal = (n, extra = {}) => ({
  Id: id('006', n),
  IsClosed: true,
  IsWon: true,
  Amount: 400,
  ...extra,
})
const page = (...records) => ({
  totalSize: records.length,
  done: true,
  records,
})
const more = (records, totalSize, name) => ({
  records,
  done: false,
  totalSize,
  nextRecordsUrl: `${api}/query/${name}`,
})
const describe = (multi = true) => ({
  fields: [
    'Id',
    'Amount',
    'IsWon',
    'IsClosed',
    ...(multi ? ['CurrencyIsoCode'] : []),
  ].map((name) => ({ name })),
})
const noDisclosure = (v) =>
  assert.doesNotMatch(JSON.stringify(v), /PRIVATE|test-only|00[36]0{9}/)

function fixture(...responses) {
  const requests = []
  const ctx = {
    env,
    fetch: async (url, options) => {
      requests.push({ url: new URL(url), options })
      const reply = responses.shift()
      if (typeof reply === 'function') return reply()
      if (reply === undefined) throw new Error('unexpected fixture call')
      return reply instanceof Response ? reply : Response.json(reply)
    },
  }
  return { ctx, requests }
}
test('only the requested fields are queried and exact mappings survive all three paged joins', async () => {
  const { ctx, requests } = fixture(
    more([mapped(1)], 2, 'contact-1'),
    page(
      mapped(2, {
        CreatedDate: '2026-11-30T23:59:59.999Z',
        LeadSource: 'Chat assistant',
        Original_Referrer__c: 'https://chatgpt.com/c/PRIVATE?name=PRIVATE',
        Lifecycle__c: 'New lead',
      }),
    ),
    more([role(1, 1), role(2, 1)], 3, 'role-2'),
    page(role(2, 2)),
    describe(),
    more([deal(1, { CurrencyIsoCode: 'CAD' })], 2, 'opp-1'),
    page(
      deal(2, {
        Amount: 250,
        IsClosed: false,
        IsWon: false,
        CurrencyIsoCode: 'CAD',
      }),
    ),
  )
  // Continuations repeat the total number of records for the original query.
  const fetch = async (...args) => {
    const res = await ctx.fetch(...args)
    const totals = { 'contact-1': 2, 'role-2': 3, 'opp-1': 2 }
    const n = totals[new URL(args[0]).pathname.split('/').at(-1)]
    return n ? Response.json({ ...(await res.json()), totalSize: n }) : res
  }
  const cohort = await salesforceCohort(
    { ...input, fields: { ...fields, singleCurrency: 'USD' } },
    { ...ctx, fetch },
  )
  assert.equal(requests.length, 7)
  for (const { url, options } of requests) {
    assert.equal(url.origin, 'https://acme--qa.sandbox.my.salesforce.com')
    assert.equal(
      options.headers.Authorization,
      `Bearer ${env.SALESFORCE_ACCESS_TOKEN}`,
    )
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    assert.equal(options.body, undefined)
    assert.doesNotMatch(
      url.href,
      /PRIVATE|test-only|Email|Phone|FirstName|LastName|Sales%20accepted/,
    )
  }
  const q = (i) => requests[i].url.searchParams.get('q')
  assert.match(
    q(0),
    /^SELECT Id,CreatedDate,First_URL__c,Trial_Page__c,Original_Referrer__c,LeadSource,Lifecycle__c,Sector__c,Keyword_Segment__c FROM Contact WHERE CreatedDate >= 2026-11-01T00:00:00Z AND CreatedDate < 2026-12-01T00:00:00Z ORDER BY CreatedDate,Id LIMIT 51$/,
  )
  assert.match(q(2), /FROM OpportunityContactRole WHERE ContactId IN/)
  assert.equal(requests[4].url.pathname, `${api}/sobjects/Opportunity/describe`)
  assert.match(q(5), /IsWon,CurrencyIsoCode FROM Opportunity/)
  assert.equal(q(1), null)
  assert.equal(cohort.incompleteAssociations, false)
  assert.equal(cohort.incompleteDeals, false)
  assert.equal(cohort.incompleteContacts, false)
  const { data } = analyzeCrmPipeline({
    ...cohort,
    icpIndustries: ['Software'],
  })
  assert.equal(data.evidence.sharedDeals, 1)
  assert.equal(data.totals.deals, 2)
  assert.equal(data.totals.qualified, 1)
  assert.equal(data.totals.closedWonRevenue, 400)
  assert.equal(data.totals.openPipeline, 250)
  assert.equal(data.currency, 'CAD')
  assert.equal(data.byKeywordGroup[0].keywordGroup, 'installation')
  assert.equal(data.byConversionPage[0].path, '/demo')
  assert.equal(data.byAssistant[0].assistant, 'ChatGPT')
  assert.equal(data.totals.qualifiedIcp, 1)
  const ai = analyzeCrmPipeline({ ...cohort, aiOnly: true }).data
  assert.equal(ai.totals.closedWonRevenue, 0)
  assert.equal(ai.totals.openPipeline, 250)
  assert.equal(
    analyzeCrmPipeline({ ...cohort, aiOnly: true, attribution: 'last-contact' })
      .data.totals.closedWonRevenue,
    400,
  )
  noDisclosure([cohort, data, ai])
})

test('unknown sources, generic Web values and roles never establish organic search or qualification', async () => {
  const { ctx } = fixture(
    page(mapped(1, { LeadSource: 'Web', Lifecycle__c: 'Other' })),
    page(role(1, 1)),
    describe(false),
    page(deal(1)),
  )
  const cohort = await salesforceCohort({ ...input, fields }, ctx)
  const { data } = analyzeCrmPipeline({ ...cohort, currency: 'USD' })
  assert.equal(data.contactsAnalyzed, 1)
  assert.equal(data.totals.qualificationUnknown, 1)
  assert.equal(data.totals.qualifiedWonRevenue, null)
  assert.equal(data.totals.closedWonRevenue, null)
  assert.equal(
    analyzeCrmPipeline({ ...cohort, organicOnly: true }).data.contactsAnalyzed,
    0,
  )
  assert.match(cohort.reasons.join(' '), /singleCurrency/)
})
test('single-currency assumption is explicit. Missing prices, currencies and closed-lost states stay distinct', async () => {
  for (const [change, multi, expected] of [
    [{}, false, 400],
    [{ Amount: 0 }, false, 0],
    [{ Amount: null }, false, null],
    [{ IsWon: false }, false, 0],
    [{ CurrencyIsoCode: null }, true, null],
    [{ CurrencyIsoCode: 'EUR' }, true, null],
    [{ Amount: 'bad' }, false, null],
  ]) {
    const { ctx, requests } = fixture(
      page(contact(1)),
      page(role(1, 1)),
      describe(multi),
      page(deal(1, change)),
    )
    const cohort = await salesforceCohort(
      { ...input, fields: { singleCurrency: 'USD' } },
      ctx,
    )
    const result = analyzeCrmPipeline({ ...cohort, currency: 'USD' }).data
    assert.equal(result.totals.closedWonRevenue, expected)
    assert.equal(
      requests[3].url.searchParams.get('q').includes('CurrencyIsoCode'),
      multi,
    )
    assert.match(
      requests[0].url.searchParams.get('q'),
      /^SELECT Id,CreatedDate FROM Contact/,
    )
  }
})
test('bounded pagination, missing rows, repeated locators and quota failures never produce false zero amounts', async () => {
  const cases = [
    ['incompleteContacts', page(contact(1), contact(2)), page()],
    ['incompleteContacts', { ...page(contact(1)), totalSize: 3 }, page()],
    [
      'incompleteAssociations',
      page(contact(1)),
      new Response('PRIVATE', { status: 403 }),
    ],
    ['incompleteAssociations', page(contact(1)), page(role(2, 1))],
    [
      'incompleteAssociations',
      page(contact(1)),
      more([role(1, 1)], 3, 'links'),
      more([role(1, 2)], 3, 'links'),
      describe(false),
      page(deal(1), deal(2)),
    ],
    ['incompleteDeals', page(contact(1)), page(role(1, 1)), describe(), page()],
    [
      'incompleteDeals',
      page(contact(1)),
      page(role(1, 1)),
      describe(),
      page(deal(2)),
    ],
    ['incompleteDeals', page(contact(1)), page(role(1, 1)), { fields: [] }],
    [
      'incompleteDeals',
      page(contact(1)),
      page(role(1, 1)),
      describe(),
      new Response('PRIVATE', { status: 429 }),
    ],
    [
      'incompleteDeals',
      page(contact(1)),
      page(role(1, 1)),
      describe(),
      page(deal(1, { IsClosed: false, IsWon: true, CurrencyIsoCode: 'USD' })),
    ],
  ]
  for (const [flag, ...responses] of cases) {
    const { ctx } = fixture(...responses)
    const cohort = await salesforceCohort({ ...input, maxContacts: 1 }, ctx)
    assert.equal(cohort[flag], true, flag)
    const result = analyzeCrmPipeline(cohort).data
    assert.equal(result.totals.openPipeline, null)
    assert.equal(result.totals.closedWonRevenue, null)
    noDisclosure(cohort)
  }
})
test('custom field schema is JSON-exportable and rejects personal fields, expressions and invalid date ranges before any request', async () => {
  const schema = z.toJSONSchema(salesforceFieldsSchema)
  assert.equal(schema.additionalProperties, false)
  assert.ok(
    schema.properties.stageMap.additionalProperties.enum.includes('sql'),
  )
  const { ctx, requests } = fixture()
  for (const bad of [
    { source: 'Email' },
    { source: 'Description' },
    { referrer: 'Account.Website' },
    { landingPage: 'Token__c' },
    { stage: 'Test__c,Name' },
    { industry: '(SELECT Id FROM Contact)' },
    { sourceMap: { Web: 'ORGANIC_SEARCH' } },
    { stage: 'Step__c', stageMap: { advanced: 'executive' } },
    { other: 'x' },
  ]) {
    await assert.rejects(salesforceCohort({ ...input, fields: bad }, ctx), {
      code: 'INVALID_INPUT',
    })
  }
  for (const extra of [
    { startDate: '2026-11-01 OR true' },
    { endDate: '2026-02-29' },
    { maxContacts: 10001 },
    { endDate: '2026-10-31' },
  ])
    await assert.rejects(salesforceCohort({ ...input, ...extra }, ctx), {
      code: 'INVALID_INPUT',
    })
  assert.equal(requests.length, 0)
})
test('credentials are restricted to one org, paths stay tenant-bound, errors never echo the body or original URL', async () => {
  const { ctx, requests } = fixture()
  for (const host of [
    'http://acme.my.salesforce.com',
    'https://acme.my.salesforce.com:443',
    'https://acme.my.salesforce.com.attacker.example',
    'https://acme.my.salesforce.com@other.example',
    'https://login.salesforce.com',
    'https://a.my.salesforce.com/../',
    'https://a.my.salesforce.com?secret',
    'https://%61.my.salesforce.com',
    'https://attacker.invalid',
    'https://a.my.salesforce.com#x',
  ]) {
    await assert.rejects(
      salesforceCohort(input, {
        ...ctx,
        env: { ...env, SALESFORCE_INSTANCE_URL: host },
      }),
      { code: 'INVALID_INPUT' },
    )
  }
  await assert.rejects(salesforceCohort(input, { ...ctx, env: {} }), {
    code: 'CREDENTIAL_MISSING',
  })
  assert.equal(requests.length, 0)
  for (const cursor of [
    'https://other.my.salesforce.com/path',
    '//attacker.test',
    '/services/data/v64.0/query/..',
    '/services/data/v64.0/query/a?secret',
    '/services/data/v64.0/query/a%2fquery',
    '/services/data/v64.0/sobjects/Contact',
    '/services/data/v61.0/query/x',
  ]) {
    const f = fixture(
      { ...more([contact(1)], 2, 'x'), nextRecordsUrl: cursor },
      page(),
    )
    const cohort = await salesforceCohort(input, f.ctx)
    assert.equal(cohort.incompleteContacts, true)
    assert.equal(f.requests.length, 2)
    assert.match(
      f.requests[1].url.searchParams.get('q'),
      /OpportunityContactRole/,
    )
  }
  for (const failure of [
    new Response('PRIVATE', { status: 401 }),
    new Response('PRIVATE', { status: 302 }),
    () => {
      throw Error('PRIVATE')
    },
    new Response('PRIVATE'),
    { records: [], totalSize: -1, done: true },
  ]) {
    const f = fixture(failure)
    await assert.rejects(salesforceCohort(input, f.ctx), (e) => {
      noDisclosure(e.message)
      return /^SALESFORCE_/.test(e.code)
    })
  }
})
test('malformed IDs and timestamps are dropped, partial pages retained, complete empty associations are explicit', async () => {
  const { ctx, requests } = fixture(
    more(
      [
        contact(1),
        contact(2, { Id: "003'PRIVATE" }),
        contact(3, { CreatedDate: '2026-12-01T00:00:00Z' }),
      ],
      4,
      'last',
    ),
    new Response('PRIVATE', { status: 503 }),
    page(),
  )
  const cohort = await salesforceCohort(input, ctx)
  assert.equal(cohort.contacts.length, 1)
  assert.equal(cohort.incompleteContacts, true)
  assert.equal(cohort.incompleteAssociations, false)
  assert.deepEqual(cohort.contactDeals[cohort.contacts[0].id], [])
  assert.doesNotMatch(requests.at(-1).url.href, /PRIVATE/)
  const empty = fixture(page())
  assert.equal((await salesforceCohort(input, empty.ctx)).contacts.length, 0)
  assert.equal(empty.requests.length, 1)
})
test('normalized codes work without maps, only recognized UTM source hosts survive and private paths are redacted', async () => {
  const { sourceMap, stageMap, ...names } = fields
  const { ctx } = fixture(
    page(
      mapped(1, {
        First_URL__c:
          'https://shop.example/item/?utm_source=claude.ai&ref=PRIVATE',
        Trial_Page__c: 'https://shop.example/users/PRIVATE/',
        LeadSource: 'ORGANIC_SEARCH',
        Lifecycle__c: 'sql',
        Keyword_Segment__c: 'PRIVATE@example.com',
      }),
    ),
    page(),
  )
  const cohort = await salesforceCohort({ ...input, fields: names }, ctx)
  assert.equal(
    cohort.contacts[0].properties.hs_analytics_first_url,
    'https://shop.example/item/?utm_source=claude.ai',
  )
  assert.equal(
    analyzeCrmPipeline({ ...cohort, aiOnly: true }).data.totals.qualified,
    1,
  )
  noDisclosure(cohort)
})
test('a 201-contact cohort keeps shared opportunities unique across query batches', async () => {
  const rows = Array.from({ length: 201 }, (_, i) => contact(i + 1))
  const roles = Array.from({ length: 200 }, (_, i) => role(i + 1, i + 1))
  const firstBatch = Array.from({ length: 200 }, (_, i) => deal(i + 1))
  const { ctx, requests } = fixture(
    page(...rows),
    page(...roles),
    page(role(201, 200), role(201, 201)),
    describe(false),
    page(...firstBatch),
    page(deal(201)),
  )
  const cohort = await salesforceCohort(
    { ...input, maxContacts: 201, fields: { singleCurrency: 'GBP' } },
    ctx,
  )
  assert.equal(requests.length, 6)
  assert.equal(cohort.contacts.length, 201)
  assert.equal(cohort.deals.length, 201)
  assert.equal(cohort.incompleteAssociations, false)
  assert.equal(cohort.incompleteDeals, false)
  const result = analyzeCrmPipeline(cohort).data
  assert.equal(result.evidence.sharedDeals, 1)
  assert.equal(result.totals.closedWonRevenue, 80400)
  noDisclosure(result)
})
test('incomplete role pagination retains observed values without crediting unknown totals', async () => {
  const { ctx } = fixture(
    page(contact(1), contact(2)),
    more([role(1, 1)], 2, 'role-cursor'),
    new Response('PRIVATE', { status: 503 }),
    describe(false),
    page(deal(1)),
  )
  const cohort = await salesforceCohort(
    { ...input, fields: { singleCurrency: 'CAD' } },
    ctx,
  )
  assert.equal(cohort.incompleteAssociations, true)
  assert.equal(cohort.deals.length, 1)
  assert.equal(Object.hasOwn(cohort.contactDeals, cohort.contacts[1].id), false)
  const result = analyzeCrmPipeline(cohort).data
  assert.equal(result.totals.closedWonRevenue, null)
  assert.equal(result.evidence.incompleteAmounts, true)
  noDisclosure([result, cohort])
})
test('the request ceiling terminates an endless series of unique locators and suppresses revenue', async () => {
  let calls = 0
  const ctx = {
    env,
    fetch: async () => {
      calls++
      if (calls > 200) throw Error('Exceeded budget')
      return Response.json(more([contact(calls)], 500, `page-${calls}`))
    },
  }
  const cohort = await salesforceCohort({ ...input, maxContacts: 500 }, ctx)
  assert.equal(calls, 200)
  assert.equal(cohort.incompleteContacts, true)
  assert.equal(cohort.incompleteAssociations, true)
  assert.equal(analyzeCrmPipeline(cohort).data.totals.closedWonRevenue, null)
})
test('unknown Contact properties and identifying values in mapped fields are never returned', async () => {
  const { ctx } = fixture(
    page(
      mapped(1, {
        Trial_Page__c: `https://shop.example/${id('003', 1)}`,
        First_URL__c: 'https://user:PRIVATE@shop.example/item',
        Original_Referrer__c: 'https://PRIVATE.chatgpt.com/c/PRIVATE',
        Sector__c: id('006', 1),
        Keyword_Segment__c: `term-${id('003', 1)}`,
      }),
    ),
    page(),
  )
  const cohort = await salesforceCohort({ ...input, fields }, ctx)
  noDisclosure(cohort)
  const props = cohort.contacts[0].properties
  assert.equal(props.hs_analytics_first_referrer, 'https://chatgpt.com')
  assert.equal(props.hs_analytics_first_url, undefined)
  assert.equal(props.conversion_page, undefined)
  assert.equal(props.keyword_group, undefined)
  assert.equal(props.industry, undefined)
})
