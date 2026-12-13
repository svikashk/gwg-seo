import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport } from '../dist/index.js'

const env = {
  SALESFORCE_INSTANCE_URL: 'https://example.my.salesforce.com',
  SALESFORCE_ACCESS_TOKEN: 'only-a-test',
}
const input = {
  provider: 'salesforce',
  startDate: '2026-11-01',
  endDate: '2026-11-30',
  currency: 'USD',
  salesforceFields: {
    source: 'LeadSource',
    landingPage: 'First_URL__c',
    conversionPage: 'Conversion_Page__c',
    stage: 'Qualification__c',
    sourceMap: { Natural: 'ORGANIC_SEARCH', Assistant: 'AI_REFERRALS' },
    stageMap: { Accepted: 'sql' },
  },
}
const c = '003000000000001AAA',
  o = '006000000000001AAA'
for (const source of ['Natural', 'Assistant']) {
  test(`CRM reports map an explicit Salesforce ${source} source and retain the recorded conversion separately`, async () => {
    const calls = []
    const fetch = async (url, options) => {
      const u = new URL(url)
      assert.equal(u.origin, env.SALESFORCE_INSTANCE_URL)
      assert.equal(options.method, 'GET')
      const q = u.searchParams.get('q')
      calls.push(q)
      if (u.pathname.endsWith('/describe'))
        return Response.json({
          fields: ['Amount', 'IsClosed', 'IsWon', 'CurrencyIsoCode'].map(
            (name) => ({ name }),
          ),
        })
      const records = q.includes('FROM Contact ')
        ? [
            {
              Id: c,
              CreatedDate: '2026-11-02T10:00:00Z',
              LeadSource: source,
              Qualification__c: 'Accepted',
              First_URL__c: 'https://example.com/guide?email=private',
              Conversion_Page__c: 'https://example.com/trial',
            },
          ]
        : q.includes('FROM OpportunityContactRole')
          ? [{ ContactId: c, OpportunityId: o }]
          : [
              {
                Id: o,
                IsClosed: true,
                IsWon: true,
                Amount: 2300,
                CurrencyIsoCode: 'USD',
              },
            ]
      return Response.json({ done: true, totalSize: records.length, records })
    }
    const result = await runReport(
      source === 'Natural'
        ? 'crm.organic-pipeline'
        : 'crm.ai-referral-pipeline',
      source === 'Natural' ? { ...input, organicOnly: true } : input,
      { env, fetch },
    )
    assert.equal(result.data.provider, 'salesforce')
    assert.equal(result.data.totals.qualified, 1)
    assert.equal(result.data.totals.closedWonRevenue, 2300)
    assert.equal(result.data.landingPages[0].path, '/guide')
    assert.equal(result.data.byConversionPage[0].path, '/trial')
    assert.equal(calls.length, 4)
    assert.doesNotMatch(
      JSON.stringify(result),
      /only-a-test|003000000|006000000|email=private|AI referral \(HubSpot\)/,
    )
  })
}
test('incompatible CRM selections fail before accessing a provider', async () => {
  const ctx = { env, fetch: () => assert.fail('no network') }
  for (const params of [
    { ...input, provider: 'hubspot' },
    { ...input, conversionPageProperty: 'x_url' },
    { provider: 'offline' },
    { ...input, offline: { complete: true, contacts: [], deals: [] } },
  ]) {
    await assert.rejects(runReport('crm.organic-pipeline', params, ctx), {
      code: 'INVALID_INPUT',
    })
  }
})
