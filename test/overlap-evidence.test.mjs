import assert from 'node:assert/strict'
import test from 'node:test'
import { runReport } from '../dist/index.js'
import { checkedDestinations } from '../dist/reports/ai-research.js'
import {
  classifyPrompt,
  conflictingDomain,
  hostOwner,
  mentionOrder,
  ownsHost,
} from '../dist/reports/entity-mentions.js'

const brand = { name: 'Acme', domain: 'acme.example' }
const rival = { name: 'Acme Pro', domain: 'pro.acme.example' }
const child = { name: 'Pro Max', domain: 'max.pro.acme.example' }
const prompt = 'Which scheduler has a free trial?'
const base = {
  brand: brand.name,
  domain: brand.domain,
  prompts: [prompt],
  competitors: [rival],
  mode: 'search',
  providers: ['openai'],
  allowPaid: true,
}
const link = 'https://docs.pro.acme.example/plans'
const env = { OPENAI_API_KEY: 'fixture' }
const saved = (report, id, params = {}) =>
  runReport(
    id,
    { snapshot: 'snapshot-nested', ...params },
    { store: { read: async () => report }, env: {}, fetch: assert.fail },
  )
async function search(text, url = link, verify = false) {
  let calls = 0
  const r = await runReport(
    'ai.prompt-run',
    { ...base, verifyCitations: verify },
    {
      env,
      fetch: async () => {
        calls++
        return Response.json({
          status: 'completed',
          output: [
            {
              type: 'web_search_call',
              action: {
                type: 'search',
                queries: ['trial'],
                sources: [{ url }],
              },
            },
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text,
                  annotations: [
                    { type: 'url_citation', url, start_index: 0, end_index: 2 },
                  ],
                },
              ],
            },
          ],
        })
      },
    },
  )
  assert.equal(calls, 1)
  assert.equal(r.data.answers.length, 1)
  return r
}

test('contained words and accented names keep the first independent position in either entity order', () => {
  const short = { name: 'Café', domain: '' }
  const long = { name: 'North Café Lab', domain: '' }
  const larger = { name: 'Café Lab', domain: '' }
  for (const team of [
    [short, long, larger],
    [larger, long, short],
  ]) {
    const names = (text) => mentionOrder(text, team).map((hit) => hit.e.name)
    assert.deepEqual(names('North  Cafe\u0301 Lab. Café Lab. Café.'), [
      long.name,
      larger.name,
      short.name,
    ])
    assert.deepEqual(names('Café. North Café Lab.'), [short.name, long.name])
    assert.deepEqual(names('North Café Lab, North Café Lab.'), [long.name])
  }
  assert.deepEqual(
    classifyPrompt('What are alternatives to Acme Pro?', brand, [rival]),
    { promptScope: 'competitor', namedEntities: [rival.name] },
  )
  assert.deepEqual(
    classifyPrompt('Compare Acme Pro and Acme.', brand, [rival]),
    { promptScope: 'both', namedEntities: [rival.name, brand.name] },
  )
})

test('the most specific configured host owns each nested URL and text and annotation remain independent', async () => {
  for (const team of [
    [brand, rival, child],
    [child, rival, brand],
  ]) {
    assert.equal(hostOwner('www.docs.max.pro.acme.example.', team), child)
    assert.equal(hostOwner('PRO.acme.example', team), rival)
    assert.equal(hostOwner('pro.acme.example.evil.test', team), undefined)
    assert.equal(hostOwner('shop.acme.example', team), brand)
    for (const entity of team) {
      assert.equal(
        ownsHost(
          'docs.max.pro.acme.example',
          entity.domain,
          team.filter((e) => e !== entity),
        ),
        entity === child,
      )
    }
  }
  const result = await search(
    'Use Acme. https://docs.pro.acme.example/guide',
    link,
    true,
  )
  const a = result.data.answers[0]
  assert.deepEqual(
    [
      a.brand.mentioned,
      a.brand.matchedBy,
      a.brand.cited,
      a.brand.retrieved,
      a.brand.generated,
      a.brand.verified,
    ],
    [true, 'name', false, false, false, false],
  )
  const c = a.competitors[rival.name]
  assert.deepEqual(
    [
      c.mentioned,
      c.matchedBy,
      c.cited,
      c.retrieved,
      c.generated,
      c.citationPosition,
    ],
    [true, 'domain', true, true, true, 1],
  )
  assert.equal(result.data.verification.checked, 0)
  const score = await saved(result, 'ai.visibility-score', {
    promptValues: [{ prompt, value: 35 }],
  })
  assert.deepEqual(
    score.data.scorecard[0].entities.map((e) => e.citationRate),
    [0, 1],
  )
  assert.equal(score.data.commercial.opportunities[0].priorityPoints, 35)
  assert.equal(score.data.commercial.opportunities[0].mentionGaps, 0)
  assert.equal(score.data.commercial.opportunities[0].citationGaps, 1)
  const reversed = await search('Only Acme Pro.', 'https://acme.example/guide')
  const b = reversed.data.answers[0]
  assert.deepEqual(
    [
      b.brand.mentioned,
      b.brand.cited,
      b.competitors[rival.name].mentioned,
      b.competitors[rival.name].cited,
    ],
    [false, true, true, false],
  )
})

test('a duplicated tracked domain or a rival target stops before a provider dispatch', async () => {
  let calls = 0
  const ctx = {
    env,
    fetch: async () => {
      calls++
      throw Error('Unexpected dispatch')
    },
  }
  for (const competitor of [
    'www.acme.example',
    { name: 'Beta', domain: 'HTTPS://WWW.ACME.EXAMPLE/pricing' },
  ]) {
    for (const estimateOnly of [true, false]) {
      await assert.rejects(
        runReport(
          'ai.prompt-run',
          { ...base, competitors: [competitor], estimateOnly },
          ctx,
        ),
        (e) => e.code === 'INVALID_INPUT' && /same domain/.test(e.message),
      )
    }
  }
  assert.equal(
    conflictingDomain([brand, { name: 'Beta', domain: 'www.ACME.example' }]),
    true,
  )
  assert.equal(
    hostOwner('acme.example', [brand, { domain: 'acme.example' }]),
    undefined,
  )
  await assert.rejects(
    runReport(
      'ai.prompt-run',
      { ...base, page: link, verifyCitations: true },
      ctx,
    ),
    (e) => e.code === 'INVALID_INPUT' && /brand domain/.test(e.message),
  )
  assert.equal(calls, 0)
})

test('a v2 snapshot reassigns nested provider citations in memory and rejects a brand redirect to a rival', async () => {
  const result = await search('Try Acme Pro.')
  const a = result.data.answers[0]
  result.data.mentionRule = 'entity-text-v2'
  Object.assign(a.brand, {
    mentioned: true,
    cited: true,
    retrieved: true,
    verified: true,
    citationPosition: 1,
    position: 1,
  })
  a.evidence.verifiedCitations = [
    { url: link, finalUrl: link, status: 200, matchesPage: true },
  ]
  const original = structuredClone(result)
  const score = await saved(result, 'ai.visibility-score')
  assert.equal(score.data.mentionRule, 'entity-text-v3')
  assert.deepEqual(
    score.data.scorecard[0].entities.map((e) => [e.mentions, e.citationRate]),
    [
      [0, 0],
      [1, 1],
    ],
  )
  assert.deepEqual(result, original)
  const own = 'https://acme.example/pricing'
  a.evidence.citedSources = [{ url: own, spans: 1 }]
  a.evidence.verifiedCitations = [
    { url: own, finalUrl: link, status: 200, matchesPage: true },
  ]
  assert.equal(checkedDestinations(a, brand.domain, [rival]), undefined)
})

test('an unresolved v2 overlap cannot rank a gap or report a price discrepancy', async () => {
  const result = await search(`Acme Pro pricing is $59. ${'more '.repeat(150)}`)
  result.data.mentionRule = 'entity-text-v2'
  const a = result.data.answers[0]
  Object.assign(a.brand, { mentioned: true, cited: true, position: 1 })
  a.brandSentences = ['Acme Pro pricing is $59.']
  const score = await saved(result, 'ai.visibility-score', {
    promptValues: [{ prompt, value: 55 }],
  })
  assert.equal(score.data.evidenceCoverage.ambiguousAnswers, 1)
  assert.equal(score.data.commercial.opportunities[0].priorityPoints, null)
  assert.equal(score.coverage.status, 'unavailable')
  assert.deepEqual(score.findings, [])
  const facts = await saved(result, 'ai.fact-check', {
    facts: [{ claim: 'Pricing', correct: '$29' }],
  })
  assert.equal(facts.coverage.status, 'unavailable')
  assert.deepEqual(facts.findings, [])
})

test('a product price does not become an incorrect parent price in fact checks or sentiment excerpts', async () => {
  const result = await search('Acme Pro pricing is $59. Acme pricing is $29.')
  assert.deepEqual(result.data.answers[0].brandSentences, [
    'Acme pricing is $29.',
  ])
  const facts = await saved(result, 'ai.fact-check', {
    facts: [{ claim: 'Pricing', correct: '$29' }],
  })
  assert.deepEqual(facts.findings, [])
  assert.equal(facts.data.rows[0].evidence[0].verdict, 'supported')
})

test('a stale saved key cannot compare a different competitor definition', async () => {
  const current = await search('Try Acme Pro.')
  const old = structuredClone(current)
  old.generatedAt = '2026-01-01T12:00:00Z'
  current.generatedAt = '2026-01-08T12:00:00Z'
  old.data.competitors[0].domain = 'another.example'
  const report = await runReport(
    'ai.prompt-changes',
    { snapshot: 'snapshot-current' },
    {
      env: {},
      store: {
        read: async (id) => (id === 'snapshot-current' ? current : old),
        ids: async () => ['snapshot-old', 'snapshot-current'],
      },
    },
  )
  assert.deepEqual(report.data.rates, [])
  assert.deepEqual(report.findings, [])
  assert.match(JSON.stringify(report.coverage), /tracked entity definitions/)
})
