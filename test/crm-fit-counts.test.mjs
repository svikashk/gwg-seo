import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analyzeCrmPipeline, renderReport, runReport } from '../dist/index.js'

const origin = 'https://buyer.example'
const target = 'Café equipment'
const contact = (id, industry, lifecyclestage, fields = {}) => ({
  id: `private-contact-${id}`,
  properties: {
    industry,
    lifecyclestage,
    hs_analytics_source: 'ORGANIC_SEARCH',
    hs_analytics_first_url: `${origin}/products`,
    ...fields,
  },
})
const evaluate = (contacts, fields = {}) =>
  analyzeCrmPipeline({
    contacts,
    icpIndustries: [target],
    contactDeals: {},
    deals: [],
    ...fields,
  })
function counts(row) {
  return [
    row.contacts,
    row.icpMatches,
    row.icpUnknown,
    row.qualifiedIcp,
    row.qualifiedIcpUnknown,
  ]
}

test('industry and stage jointly determine qualification with one withheld contact for each ambiguous intersection', () => {
  const table = [
    // industry, lifecycle stage, confirmed, unresolved
    [' CAFE\u0301 equipment  ', ' SalesQualifiedLead ', 1, 0],
    [target, 'lead', 0, 0],
    [target, 'custom-stalled', 0, 1],
    ['retail', 'opportunity', 0, 0],
    ['retail', 'subscriber', 0, 0],
    ['retail', null, 0, 0],
    [null, 'customer', 0, 1],
    [null, 'marketingqualifiedlead', 0, 0],
    [undefined, 'custom-stalled', 0, 1],
  ]
  const contacts = table.map(([industry, stage, confirmed, uncertain], i) => {
    const c = contact(i, industry, stage)
    const { data, reasons } = evaluate([c])
    assert.equal(data.totals.qualifiedIcp, confirmed)
    assert.equal(data.totals.qualifiedIcpUnknown, uncertain)
    assert.equal(
      reasons.some((s) => s.includes('qualifiedIcp')),
      !!uncertain,
    )
    return c
  })
  const { data, reasons } = evaluate(contacts)
  for (const row of [
    data.totals,
    data.bySource[0],
    data.landingPages[0],
    data.landingPages[0].organic,
  ])
    assert.deepEqual(counts(row), [9, 3, 3, 1, 3])
  assert.equal(data.totals.qualificationUnknown, 3)
  assert.equal(data.totals.qualified, 3)
  assert.match(data.evidence.customerFitNote, /qualifiedIcpUnknown/)
  assert.match(reasons.join(' '), /Withheld 3/)
})

test('a measured zero remains distinct from unknown industry inputs and deliberate exclusion of the rule', () => {
  const placeholders = [
    '',
    null,
    undefined,
    '  ',
    ' (NOT SET) ',
    'Unknown',
    'n/a',
    'NULL',
    '[REDACTED]',
    '(other)',
    'someone@buyer.example',
    'https://buyer.example/hidden',
    'private\nvalue',
    '123456789',
    '=Private',
    'a'.repeat(101),
  ]
  const contacts = placeholders.map((value, i) => contact(i, value, 'customer'))
  const { data } = evaluate(contacts)
  const size = contacts.length
  assert.deepEqual(counts(data.totals), [size, 0, size, 0, size])
  const zero = evaluate([
    contact('a', 'supply', 'customer'),
    contact('b', null, 'lead'),
  ])
  assert.deepEqual(counts(zero.data.totals), [2, 0, 1, 0, 0])
  assert.deepEqual(zero.reasons, [])
  const noFit = evaluate(contacts, { icpIndustries: undefined })
  assert.doesNotMatch(JSON.stringify(noFit), /icp|customerFitNote/i)
  assert.equal(noFit.data.totals.qualified, size)
})

test('dated stage history accepts real calendar and epoch evidence while malformed CRM placeholders never qualify', () => {
  for (const [stageDate, pass] of [
    ['2026-01-01', true],
    ['2024-02-29T22:01:01.234Z', true],
    ['2026-01-31T23:20:01-07:00', true],
    [String(Date.parse('2026-02-02T00:00:00Z')), true],
    ['0', false],
    ['1', false],
    ['2026-02-29', false],
    ['2026-04-31T12:00:00Z', false],
    ['2026-01-01T25:01:00Z', false],
    ['invalid date', false],
    [null, false],
  ]) {
    const { data } = evaluate([
      contact('historic', target, 'custom', {
        hs_lifecyclestage_salesqualifiedlead_date: stageDate,
      }),
    ])
    assert.equal(data.totals.qualifiedIcp, Number(pass), stageDate)
    assert.equal(data.totals.qualifiedIcpUnknown, Number(!pass), stageDate)
    assert.equal(data.totals.qualificationUnknown, Number(!pass), stageDate)
  }
})

test('assistant, paid and organic cohorts keep their own fit observations with no raw identifiers in any output', async () => {
  const params = {
    startDate: '2026-11-01',
    endDate: '2026-11-28',
    icpIndustries: ['private-industry'],
    qualifiedStage: 'sql',
    offline: {
      complete: true,
      deals: [],
      contacts: [
        ['ORGANIC_SEARCH', 'private-industry', 'sql'],
        ['ORGANIC_SEARCH', undefined, 'lead'],
        ['PAID_SEARCH', 'private-industry', 'customer'],
        ['AI_REFERRALS', 'private-industry', 'opportunity'],
        ['AI_REFERRALS', '(not set)', 'sql'],
        ['AI_REFERRALS', 'private-sector', 'sql'],
      ].map(([source, industry, stage], i) => ({
        id: `private_person_${i}`,
        createdAt: '2026-11-12T00:00:00Z',
        source,
        industry,
        stage,
        landingPage: `${origin}/demo/?visitor=private-person`,
        conversionPage: `${origin}/success`,
        keywordGroup: 'trial',
        ...(source === 'AI_REFERRALS'
          ? { referrer: 'https://chatgpt.com/c/private-thread' }
          : {}),
        dealIds: [],
      })),
    },
  }
  const ctx = {
    now: new Date('2026-12-13T12:00:00Z'),
    env: {},
    fetch: async () => assert.fail('No provider access'),
  }
  const organic = await runReport(
    'crm.organic-pipeline',
    { ...params, organicOnly: true },
    ctx,
  )
  const ai = await runReport('crm.ai-referral-pipeline', params, ctx)
  const all = await runReport('crm.organic-pipeline', params, ctx)
  for (const [result, expected] of [
    [organic, [2, 1, 1, 1, 0]],
    [ai, [3, 1, 1, 1, 1]],
    [all, [6, 3, 2, 3, 1]],
  ]) {
    const { data } = result
    for (const row of [
      data.totals,
      data.byConversionPage[0],
      data.byKeywordGroup[0],
      data.landingPages[0],
    ])
      assert.deepEqual(counts(row), expected)
    for (const format of ['json', 'markdown', 'html', 'csv', 'evidence-csv'])
      assert.doesNotMatch(
        renderReport(result, format),
        /private[-_](person|thread|industry|sector)/i,
      )
  }
  assert.deepEqual(
    counts(all.data.landingPages[0].organic),
    counts(organic.data.totals),
  )
  assert.deepEqual(counts(ai.data.byAssistant[0]), counts(ai.data.totals))
  assert.deepEqual(
    counts(all.data.bySource.find((g) => g.source === 'PAID_SEARCH')),
    [1, 1, 0, 1, 0],
  )
  assert.deepEqual(organic.data.byAssistant, [])
  assert.match(ai.coverage.reasons.join(' '), /qualifiedIcp/)
})
