import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  listReports,
  runReport,
  summarizeCruxHistory,
  summarizeEntities,
} from '../dist/index.js'

const KEY = 'test-google-key-7f3a'
const env = { GOOGLE_API_KEY: KEY }
const noKey = (value) =>
  assert.ok(!JSON.stringify(value).includes(KEY), 'API key leaked')

const day = (s) => {
  const [year, month, d] = s.split('-').map(Number)
  return { year, month, day: d }
}
const ENDS = [
  '2026-10-24',
  '2026-10-31',
  '2026-11-07',
  '2026-11-14',
  '2026-11-21',
  '2026-11-28',
]
const bins = (latest) => [
  { start: 0, end: 1, densities: ['NaN', 0.5, 0.5, 0.5, latest[3], latest[0]] },
  { start: 1, end: 2, densities: ['NaN', 0.3, 0.3, 0.3, latest[4], latest[1]] },
  { start: 2, densities: ['NaN', 0.2, 0.2, 0.2, latest[5], latest[2]] },
]
const record = (key) => ({
  key,
  metrics: {
    largest_contentful_paint: {
      histogramTimeseries: bins([0.62, 0.25, 0.13, 0, 0, 0]),
      percentilesTimeseries: { p75s: [2000, 2100, 2200, 2300, 2400, 3100] },
    },
    interaction_to_next_paint: {
      histogramTimeseries: bins(['NaN', 'NaN', 'NaN', 0.8, 0.15, 0.05]),
      percentilesTimeseries: { p75s: [180, null, 190, 'NaN', 170, null] },
    },
    cumulative_layout_shift: {
      histogramTimeseries: bins([0.4, 0.2, 0.4, 0, 0, 0]),
      percentilesTimeseries: {
        p75s: ['0.05', '0.06', '0.30', '0.31', '0.32', '0.33'],
      },
    },
  },
  collectionPeriods: ENDS.map((end) => ({
    firstDate: day('2026-10-01'),
    lastDate: day(end),
  })),
})

function cruxFetch(log, { status = 200 } = {}) {
  return async (url, init) => {
    log.push({ url: String(url), body: JSON.parse(init.body) })
    if (status !== 200)
      return new Response(
        JSON.stringify({
          error: {
            code: status,
            message: status === 404 ? 'chrome ux report data not found' : url,
            status: status === 404 ? 'NOT_FOUND' : 'INVALID_ARGUMENT',
          },
        }),
        { status },
      )
    const body = JSON.parse(init.body)
    return new Response(
      JSON.stringify({
        record: record({ origin: body.origin, url: body.url }),
      }),
      { status: 200 },
    )
  }
}

test('catalog lists both reports with the google-api-key requirement', () => {
  const ids = Object.fromEntries(listReports().map((r) => [r.id, r]))
  assert.deepEqual(ids['site.cwv-history'].requires, ['google-api-key'])
  assert.equal(ids['site.cwv-history'].category, 'site')
  assert.deepEqual(ids['ai.entity-graph'].requires, ['google-api-key'])
  assert.equal(ids['ai.entity-graph'].category, 'ai')
})

test('site.cwv-history summarizes p75 series, NaN gaps, status, trend and findings', async () => {
  const log = []
  const r = await runReport(
    'site.cwv-history',
    { origin: 'https://www.ex.com/some/path' },
    { fetch: cruxFetch(log), env },
  )
  assert.match(
    log[0].url,
    /^https:\/\/chromeuxreport\.googleapis\.com\/v1\/records:queryHistoryRecord\?key=/,
  )
  assert.equal(log[0].body.origin, 'https://www.ex.com')
  assert.equal(log[0].body.collectionPeriodCount, 25)
  assert.equal(log[0].body.formFactor, undefined)
  assert.equal(log[0].body.metrics.length, 5)
  assert.equal(r.data.available, true)
  assert.equal(r.data.periods.length, 6)
  const m = Object.fromEntries(r.data.metrics.map((x) => [x.name, x]))
  // LCP: good four periods ago, needs improvement now.
  assert.deepEqual(m.LCP.latest, {
    end: '2026-11-28',
    p75: 3100,
    status: 'needs-improvement',
    distribution: { good: 0.62, needsImprovement: 0.25, poor: 0.13 },
  })
  assert.equal(m.LCP.trend.vs4PeriodsEarlier.fromP75, 2100)
  assert.equal(m.LCP.trend.vs4PeriodsEarlier.changePct, 47.6)
  assert.equal(m.LCP.trend.vsFirst.changePct, 55)
  assert.equal(m.LCP.regressed, true)
  // INP: NaN and null periods are gaps; latest is the last period with data.
  assert.deepEqual(
    m.INP.series.map((s) => s.p75),
    [180, null, 190, null, 170, null],
  )
  assert.equal(m.INP.periodsWithData, 3)
  assert.equal(m.INP.latest.end, '2026-11-21')
  assert.equal(m.INP.latest.status, 'good')
  assert.deepEqual(m.INP.latest.distribution, {
    good: 0.8,
    needsImprovement: 0.15,
    poor: 0.05,
  })
  assert.equal(m.INP.trend.vs4PeriodsEarlier.changePct, -5.6)
  assert.equal(m.INP.regressed, false)
  // CLS: numeric strings, poor now.
  assert.equal(m.CLS.latest.p75, 0.33)
  assert.equal(m.CLS.latest.status, 'poor')
  assert.equal(m.CLS.failing, true)
  const codes = r.findings.map((f) => `${f.code}:${f.observation.slice(0, 3)}`)
  assert.deepEqual(codes.sort(), [
    'cwv-failing:CLS',
    'cwv-regressed:CLS',
    'cwv-regressed:LCP',
  ])
  assert.equal(
    r.findings.find((f) => f.code === 'cwv-failing').severity,
    'error',
  )
  assert.ok(r.findings.every((f) => f.verify.length > 20))
  assert.ok(r.coverage.reasons.some((x) => x.includes('INP: 3 of 6 periods')))
  assert.ok(r.coverage.reasons.some((x) => x.includes('FCP, TTFB')))
  noKey(r)
})

test('site.cwv-history passes formFactor and count, and 404 on a URL suggests the origin', async () => {
  const log = []
  const r = await runReport(
    'site.cwv-history',
    {
      url: 'https://ex.com/blog/post?a=1',
      formFactor: 'TABLET',
      collectionPeriodCount: 40,
    },
    { fetch: cruxFetch(log, { status: 404 }), env },
  )
  assert.equal(log[0].body.url, 'https://ex.com/blog/post?a=1')
  assert.equal(log[0].body.formFactor, 'TABLET')
  assert.equal(log[0].body.collectionPeriodCount, 40)
  assert.equal(r.coverage.status, 'unavailable')
  assert.equal(r.data.available, false)
  assert.deepEqual(r.data.suggestion, { origin: 'https://ex.com' })
  assert.ok(r.coverage.reasons.some((x) => /not enough/.test(x)))
  assert.ok(r.coverage.reasons.some((x) => x.includes('"origin"')))
  noKey(r)
})

test('site.cwv-history validates input and never echoes the key', async () => {
  await assert.rejects(
    runReport(
      'site.cwv-history',
      { origin: 'https://ex.com', url: 'https://ex.com/a' },
      { env },
    ),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(runReport('site.cwv-history', {}, { env }), {
    code: 'INVALID_INPUT',
  })
  await assert.rejects(
    runReport(
      'site.cwv-history',
      { origin: 'https://ex.com', collectionPeriodCount: 41 },
      { env },
    ),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(
    runReport(
      'site.cwv-history',
      { origin: 'https://ex.com' },
      { fetch: cruxFetch([]), env: {} },
    ),
    { code: 'CREDENTIAL_MISSING' },
  )
  for (const status of [400, 403, 429, 500]) {
    const error = await runReport(
      'site.cwv-history',
      { origin: 'https://ex.com' },
      { fetch: cruxFetch([], { status }), env },
    ).catch((e) => e)
    assert.ok(error instanceof Error, String(status))
    assert.ok(error.message.includes(String(status)))
    assert.ok(!error.message.includes(KEY))
    assert.ok(!String(error.stack).includes(KEY))
  }
  const thrown = await runReport(
    'site.cwv-history',
    { origin: 'https://ex.com' },
    {
      fetch: async () => {
        throw new Error(`boom ${KEY}`)
      },
      env,
    },
  ).catch((e) => e)
  assert.ok(!thrown.message.includes(KEY))
})

test('site.cwv-history reports a malformed record as unavailable', async () => {
  const r = await runReport(
    'site.cwv-history',
    { origin: 'https://ex.com' },
    {
      fetch: async () =>
        new Response(JSON.stringify({ record: { metrics: 'x' } }), {
          status: 200,
        }),
      env,
    },
  )
  assert.equal(r.coverage.status, 'unavailable')
  assert.deepEqual(r.data.target, { origin: 'https://ex.com' })
  const s = summarizeCruxHistory(null)
  assert.deepEqual(s.metrics, [])
  assert.deepEqual(s.findings, [])
})

const kgItem = (id, name, types, score, extra = {}) => ({
  '@type': 'EntitySearchResult',
  result: { '@id': id, name, '@type': types, ...extra },
  resultScore: score,
})
const KG_RESPONSE = {
  '@type': 'ItemList',
  itemListElement: [
    kgItem('kg:/m/0acme1', 'Acme', ['Thing', 'Organization'], 900, {
      description: 'Software company',
      detailedDescription: {
        articleBody: 'Acme is a fictional software company.',
        url: 'https://wiki.example/Acme',
        license: 'CC BY-SA',
      },
      url: 'https://www.acme.example/',
      image: { contentUrl: 'https://img.example/acme.png' },
    }),
    kgItem('kg:/m/0acme3', 'Acme Corp', ['Thing', 'Organization'], 300),
    kgItem('kg:/g/11acme2', 'acme', ['Thing', 'Corporation'], 600, {
      url: 'https://acme-tools.example',
    }),
  ],
}
function kgFetch(log, response = KG_RESPONSE, status = 200) {
  return async (url) => {
    log.push(new URL(url))
    return new Response(JSON.stringify(response), { status })
  }
}

test('ai.entity-graph picks the domain match and flags a same-name rival', async () => {
  const log = []
  const r = await runReport(
    'ai.entity-graph',
    { name: 'Acme', domain: 'https://acme.example/about' },
    { fetch: kgFetch(log), env },
  )
  const q = log[0]
  assert.equal(
    q.origin + q.pathname,
    'https://kgsearch.googleapis.com/v1/entities:search',
  )
  assert.equal(q.searchParams.get('query'), 'Acme')
  assert.equal(q.searchParams.get('limit'), '10')
  assert.equal(q.searchParams.get('languages'), 'en')
  assert.equal(q.searchParams.get('key'), KEY)
  assert.equal(r.data.query.domain, 'acme.example')
  assert.deepEqual(
    r.data.entities.map((e) => [e.id, e.resultScore]),
    [
      ['kg:/m/0acme1', 900],
      ['kg:/g/11acme2', 600],
      ['kg:/m/0acme3', 300],
    ],
  )
  const best = r.data.bestMatch
  assert.equal(best.id, 'kg:/m/0acme1')
  assert.equal(best.matchedBy, 'domain')
  assert.deepEqual(best.types, ['Thing', 'Organization'])
  assert.equal(best.hasImage, true)
  assert.deepEqual(best.detailedDescription, {
    text: 'Acme is a fictional software company.',
    url: 'https://wiki.example/Acme',
  })
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ['entity-ambiguous'],
  )
  assert.match(r.findings[0].observation, /kg:\/g\/11acme2/)
  assert.ok(
    r.coverage.reasons.some((x) =>
      /not suitable for production-critical/.test(x),
    ),
  )
  assert.ok(r.coverage.reasons.some((x) => /not the Knowledge Panel/.test(x)))
  noKey(r)
})

test('ai.entity-graph flags a url mismatch when the domain is not on the best match', async () => {
  const log = []
  const r = await runReport(
    'ai.entity-graph',
    {
      name: 'Acme',
      domain: 'other.example',
      limit: 3,
      languages: ['en', 'de'],
      types: ['Organization'],
    },
    { fetch: kgFetch(log), env },
  )
  assert.deepEqual(log[0].searchParams.getAll('languages'), ['en', 'de'])
  assert.deepEqual(log[0].searchParams.getAll('types'), ['Organization'])
  assert.equal(log[0].searchParams.get('limit'), '3')
  assert.equal(r.data.bestMatch.matchedBy, 'exact-name')
  assert.deepEqual(r.findings.map((f) => f.code).sort(), [
    'entity-ambiguous',
    'entity-url-mismatch',
  ])
  assert.equal(
    r.findings.find((f) => f.code === 'entity-url-mismatch').url,
    'https://other.example/',
  )
})

test('ai.entity-graph handles an empty result and bad input', async () => {
  const r = await runReport(
    'ai.entity-graph',
    { name: 'Nobody Brand' },
    { fetch: kgFetch([], { '@type': 'ItemList', itemListElement: [] }), env },
  )
  assert.equal(r.data.entities.length, 0)
  assert.equal(r.data.bestMatch, null)
  assert.deepEqual(
    r.findings.map((f) => f.code),
    ['entity-not-in-knowledge-graph'],
  )
  assert.ok(r.coverage.reasons.some((x) => x.includes('No entities')))
  await assert.rejects(runReport('ai.entity-graph', { name: '' }, { env }), {
    code: 'INVALID_INPUT',
  })
  await assert.rejects(
    runReport('ai.entity-graph', { name: 'Acme', limit: 51 }, { env }),
    { code: 'INVALID_INPUT' },
  )
  await assert.rejects(
    runReport(
      'ai.entity-graph',
      { name: 'Acme', domain: 'not a domain' },
      { fetch: kgFetch([]), env },
    ),
    { code: 'INVALID_INPUT' },
  )
  const error = await runReport(
    'ai.entity-graph',
    { name: 'Acme' },
    { fetch: kgFetch([], { error: KEY }, 403), env },
  ).catch((e) => e)
  assert.match(error.message, /HTTP 403/)
  assert.ok(!error.message.includes(KEY))
  // Malformed response: not a list, treated as no entities.
  const s = summarizeEntities({ itemListElement: 'x' }, { name: 'Acme' })
  assert.equal(s.entities.length, 0)
  assert.equal(s.findings[0].code, 'entity-not-in-knowledge-graph')
})

test('site.pagespeed falls back to GOOGLE_API_KEY; PAGESPEED_API_KEY wins', async () => {
  const urls = []
  const fetch = async (url) => {
    urls.push(new URL(url))
    return new Response(JSON.stringify({ lighthouseResult: {} }), {
      status: 200,
    })
  }
  const params = { urls: ['https://ex.com/'], strategies: ['mobile'] }
  await runReport('site.pagespeed', params, { fetch, env })
  assert.equal(urls[0].searchParams.get('key'), KEY)
  await runReport('site.pagespeed', params, {
    fetch,
    env: { ...env, PAGESPEED_API_KEY: 'psi-key' },
  })
  assert.equal(urls[1].searchParams.get('key'), 'psi-key')
})

test('setup.status and the finding guide know about the new key and codes', async () => {
  const s = await runReport('setup.status', { checkGoogle: false }, { env })
  assert.equal(s.data.credentials.GOOGLE_API_KEY, true)
  noKey(s)
  for (const code of [
    'cwv-regressed',
    'cwv-failing',
    'entity-not-in-knowledge-graph',
    'entity-url-mismatch',
    'entity-ambiguous',
  ]) {
    const r = await runReport('site.finding-guide', { code })
    assert.equal(r.data.issues?.[0]?.code ?? r.data.code, code)
  }
})
