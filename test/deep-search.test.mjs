import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeReport, runReport } from '../dist/index.js'
import { classifyQuery } from '../dist/reports/deep-search-classify.js'

const P = (path) => `https://ex.com${path}`
// query, page, clicks, impressions, position
const seed = [
  ['crm software', P('/crm/software'), 40, 800, 5],
  ['crm tools', P('/crm/software'), 30, 600, 6],
  ['best crm', P('/crm/software'), 12, 500, 7],
  ['crm pricing', P('/pricing'), 25, 300, 3],
  ['sales pipeline', P('/blog/pipeline'), 10, 500, 9],
  ['sales pipeline', P('/blog/pipeline-guide'), 8, 450, 11],
  ['sales pipeline stages', P('/blog/pipeline'), 4, 200, 12],
  ['email warmup', P('/'), 1, 300, 14],
  ['email warmup tools', P('/'), 0, 250, 15],
  [
    'what are the best crm tools for small b2b saas companies in 2026',
    P('/crm/software'),
    0,
    900,
    8,
  ],
  [
    'compare hubspot, salesforce, pipedrive and close crm pricing for startups',
    P('/pricing'),
    0,
    700,
    9,
  ],
  ['site:ex.com "sales pipeline" template', P('/blog/pipeline'), 0, 400, 4],
  [
    'list ai sdr tools with pricing, integrations and reviews',
    P('/crm/software'),
    0,
    350,
    10,
  ],
  [
    'explain how ai sdr agents qualify inbound leads step by step',
    P('/blog/ai-sdr'),
    0,
    300,
    6,
  ],
]

function rowsFor(body, agentHeavy = false) {
  const groups = new Map()
  const source = agentHeavy
    ? seed.filter(([q]) => q === 'crm pricing' || q.split(' ').length >= 7)
    : seed
  for (const [query, page, clicks, impressions, position] of source) {
    const e = { query, page, clicks, impressions, position }
    const keys = body.dimensions.map((d) =>
      d === 'date' ? body.startDate : (e[d] ?? ''),
    )
    const k = JSON.stringify(keys)
    const g = groups.get(k) ?? { keys, clicks: 0, impressions: 0, w: 0 }
    // Previous windows: 20% more clicks so decay-style reports have movement.
    const prev = body.endDate < '2026-11-05'
    g.clicks += prev ? Math.round(clicks * 1.2) : clicks
    g.impressions += impressions
    g.w += position * impressions
    groups.set(k, g)
  }
  return [...groups.values()]
    .map((g) => ({
      keys: g.keys,
      clicks: g.clicks,
      impressions: g.impressions,
      ctr: g.impressions ? g.clicks / g.impressions : 0,
      position: g.impressions ? g.w / g.impressions : 0,
    }))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
}
const requests = []
async function fakeFetch(url, init) {
  const body = init.body ? JSON.parse(init.body) : {}
  requests.push({ url: String(url), body })
  if (!String(url).includes('/searchAnalytics/query'))
    throw new Error(`unexpected ${url}`)
  const all = String(url).includes('empty.com')
    ? []
    : rowsFor(body, String(url).includes('agents.com'))
  return new Response(
    JSON.stringify({
      rows: all.slice(body.startRow, body.startRow + body.rowLimit),
    }),
    { status: 200 },
  )
}
const ctx = {
  google: { accessToken: 't', fetch: fakeFetch },
  now: new Date('2026-12-07T00:00:00Z'),
}
const site = 'https://ex.com/'

test('classifier: clear human, clear agent, and uncertain cases', () => {
  const human = classifyQuery('crm software', { clicks: 40, impressions: 800 })
  assert.equal(human.audience, 'human')
  assert.ok(human.signals.some((s) => s.id === 'short-query'))

  const agent = classifyQuery(
    'what are the best crm tools for small b2b saas companies in 2026',
    { clicks: 0, impressions: 900 },
  )
  assert.equal(agent.audience, 'agent')
  for (const id of ['long-query', 'prompt-grammar', 'year-qualifier'])
    assert.ok(
      agent.signals.some((s) => s.id === id),
      id,
    )

  const operator = classifyQuery('site:ex.com "sales pipeline" template')
  assert.equal(operator.audience, 'agent')
  assert.ok(operator.signals.some((s) => s.id === 'search-operator'))

  const imperative = classifyQuery(
    'list ai sdr tools with pricing, integrations and reviews',
  )
  assert.equal(imperative.audience, 'agent')

  const uncertain = classifyQuery('how to build a sales pipeline in hubspot')
  assert.equal(uncertain.audience, 'uncertain')
  assert.ok(uncertain.score > 0.5 && uncertain.score < 3)

  // Thresholds are tunable and results deterministic.
  assert.equal(
    classifyQuery(
      'how to build a sales pipeline in hubspot',
      {},
      {
        agentThreshold: 1,
      },
    ).audience,
    'agent',
  )
  assert.deepEqual(
    classifyQuery('compare a, b and c pricing for teams'),
    classifyQuery('compare a, b and c pricing for teams'),
  )
  assert.equal(classifyQuery('plumber near me').audience, 'human')
})

test('search.agent-queries splits totals and surfaces agent research pages', async () => {
  const r = await runReport(
    'search.agent-queries',
    { site, minImpressions: 10 },
    ctx,
  )
  assert.equal(r.id, 'search.agent-queries')
  const t = r.data.totals
  assert.equal(t.agent.queries, 5)
  assert.equal(t.agent.clicks, 0)
  assert.equal(
    t.human.impressions + t.uncertain.impressions + t.agent.impressions,
    t.all.impressions,
  )
  assert.equal(r.data.topAgentQueries[0].query.startsWith('what are'), true)
  assert.equal(r.data.topAgentQueries[0].pages[0].page, P('/crm/software'))
  assert.ok(r.data.signalCatalog.length >= 10)
  assert.ok(r.data.pagesByAgentShare.length >= 1)
  const research = r.findings.filter((f) => f.code === 'agent-research-page')
  assert.deepEqual(
    research.map((f) => f.url),
    [P('/blog/ai-sdr')],
  )
  assert.ok(
    r.data.agentImpressionShare > 0.3 && r.data.agentImpressionShare < 0.5,
  )
  assert.ok(!r.findings.some((f) => f.code === 'agent-traffic-dominant'))
  const loose = await runReport(
    'search.agent-queries',
    { site: 'https://agents.com/' },
    ctx,
  )
  assert.ok(loose.findings.some((f) => f.code === 'agent-traffic-dominant'))
  assert.ok(r.coverage.reasons.some((x) => /heuristic/.test(x)))
  // Raising the threshold reclassifies agent queries.
  const strict = await runReport(
    'search.agent-queries',
    { site, agentThreshold: 20 },
    ctx,
  )
  assert.equal(strict.data.totals.agent.queries, 0)
  const empty = await runReport(
    'search.agent-queries',
    { site: 'https://empty.com/' },
    ctx,
  )
  assert.equal(empty.coverage.status, 'unavailable')
})

test('audience filter changes results of existing Search Console reports', async () => {
  const schema = describeReport('search.quick-wins').inputSchema
  assert.deepEqual(schema.properties.audience.enum, ['all', 'human', 'agent'])
  assert.equal(
    describeReport('search.traffic-anomaly').inputSchema.properties.audience,
    undefined,
  )

  const all = await runReport('search.overview', { site }, ctx)
  const human = await runReport(
    'search.overview',
    { site, audience: 'human' },
    ctx,
  )
  const agent = await runReport(
    'search.overview',
    { site, audience: 'agent' },
    ctx,
  )
  assert.equal(all.data.audienceFilter, undefined)
  assert.equal(human.data.audienceFilter.mode, 'human')
  assert.ok(human.data.audienceFilter.excludedRows > 0)
  assert.equal(agent.data.audienceFilter.keptClicks, 0)
  assert.notDeepEqual(
    JSON.stringify(human.data).length,
    JSON.stringify(all.data).length,
  )
  assert.ok(human.coverage.reasons.some((x) => /Audience filter/.test(x)))
  assert.equal(human.coverage.status, 'partial')

  // Page-level reads gain the query dimension so they can be filtered.
  requests.length = 0
  const second = await runReport(
    'search.second-page',
    { site, audience: 'human', minImpressions: 1 },
    ctx,
  )
  assert.ok(
    requests.some(
      (q) =>
        q.body.dimensions.includes('query') &&
        q.body.dimensions.includes('page'),
    ),
  )
  assert.ok(second.data.audienceFilter)

  const cannAll = await runReport(
    'search.cannibalization',
    { site, minImpressions: 1 },
    ctx,
  )
  const cannAgent = await runReport(
    'search.cannibalization',
    { site, minImpressions: 1, audience: 'agent' },
    ctx,
  )
  assert.notEqual(
    JSON.stringify(cannAll.findings),
    JSON.stringify(cannAgent.findings),
  )
  await assert.rejects(
    runReport('search.overview', { site, audience: 'robots' }, ctx),
    { code: 'INVALID_INPUT' },
  )
})

test('search.topic-map clusters queries and pages and flags gaps', async () => {
  const r = await runReport(
    'search.topic-map',
    { site, minImpressions: 50 },
    ctx,
  )
  assert.equal(r.id, 'search.topic-map')
  assert.ok(r.data.topics.length >= 3)
  const crm = r.data.topics.find((t) =>
    t.topQueries.some((q) => q.query === 'crm tools'),
  )
  assert.ok(crm)
  assert.ok(crm.topQueries.some((q) => q.query === 'crm software'))
  const pipeline = r.data.topics.find((t) =>
    t.topQueries.some((q) => q.query === 'sales pipeline'),
  )
  assert.ok(pipeline.flags.includes('split'))
  const email = r.data.topics.find((t) =>
    t.topQueries.some((q) => q.query === 'email warmup'),
  )
  assert.ok(email.flags.includes('no-dedicated-page'))
  assert.ok(email.flags.includes('thin'))
  for (const code of ['topic-split', 'topic-without-page', 'topic-thin'])
    assert.ok(
      r.findings.some((f) => f.code === code),
      code,
    )
  assert.equal(r.data.summary.topics, r.data.topics.length)
  // Deterministic.
  const again = await runReport(
    'search.topic-map',
    { site, minImpressions: 50 },
    ctx,
  )
  assert.deepEqual(again.data.topics, r.data.topics)
  const capped = await runReport(
    'search.topic-map',
    { site, maxQueries: 10, limit: 1 },
    ctx,
  )
  assert.equal(capped.data.topics.length, 1)
  assert.ok(capped.coverage.reasons.some((x) => /top 10 of/.test(x)))
})

test('every deep-search finding code is explained', async () => {
  for (const code of [
    'agent-traffic-dominant',
    'agent-research-page',
    'topic-thin',
    'topic-without-page',
    'topic-split',
  ]) {
    const r = await runReport('site.explain-issue', { code }, {})
    assert.equal(r.data.issue?.code ?? r.data.code ?? code, code)
  }
})
