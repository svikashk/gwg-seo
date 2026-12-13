import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  briefReport,
  coverageGaps,
  listReports,
  report,
  runReport,
} from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const dates = { startDate: '2026-11-02', endDate: '2026-11-08' }
const params = { site: 'sc-domain:example.com', dimensions: ['page'], ...dates }
const googleRows = (n, width = 1) =>
  Array.from({ length: n }, (_, i) => ({
    keys: [`https://example.com/${'p'.repeat(width)}${i}`],
    clicks: i,
    impressions: Math.max(n, 500),
    ctr: i / Math.max(n, 500),
    position: 3,
  }))
const valueAt = (r, ref) => r.evidence.find((e) => e.ref === ref)?.value
async function connect(t, ctx = {}) {
  const runs = []
  const server = createMcpServer(
    { env: {}, ...ctx },
    { onRun: (r) => runs.push(r) },
  )
  const client = new Client({ name: 'fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  t.after(() => client.close())
  const call = async (name, args = {}, expectError = false) => {
    const res = await client.callTool({ name, arguments: args })
    assert.equal(!!res.isError, expectError, res.content[0].text.slice(0, 250))
    return JSON.parse(res.content[0].text)
  }
  return { client, call, runs }
}

test('local MCP discovery keeps the full catalog by default and supports compact filtering before a read', async (t) => {
  const { client, call, runs } = await connect(t)
  const list = await client.listTools()
  const run = list.tools.find((tool) => tool.name === 'seo_run')
  assert.equal(run.annotations.readOnlyHint, false)
  assert.deepEqual(run.inputSchema.properties.view.enum, ['full', 'brief'])
  const all = await call('seo_reports')
  assert.deepEqual(all, listReports())
  const match = await call('seo_reports', {
    view: 'brief',
    query: ' GA4   analytics.conversions ',
  })
  assert.deepEqual(match, [
    {
      id: 'analytics.conversions',
      category: 'search',
      requires: ['google-analytics'],
    },
  ])
  assert.deepEqual(
    await call('seo_reports', { query: 'no-report-matches-this' }),
    [],
  )
  assert.ok(
    (await call('seo_reports', { query: 'search-console' })).some(
      (r) => r.id === 'google.search' && r.description,
    ),
  )
  assert.deepEqual(runs, [])
})

test('local MCP and Node agree on observed zero, coverage limits, note separation and omitted rows', async (t) => {
  let reads = 0
  const rows = googleRows(80)
  const { call, runs } = await connect(t, {
    google: {
      accessToken: 'fixture',
      fetch: async () => {
        reads++
        return Response.json({ rows })
      },
    },
  })
  const request = { id: 'google.search', params: { ...params, maxRows: 80 } }
  const full = await call('seo_run', request)
  assert.deepEqual(full.data.rows, rows)
  assert.equal(full.schemaVersion, 1)
  assert.equal(full.coverage.status, 'partial')
  const brief = await call('seo_run', { ...request, view: 'brief' })
  assert.equal(brief.view, 'brief')
  assert.equal(brief.id, full.id)
  assert.equal(brief.reportSchemaVersion, 1)
  assert.deepEqual(brief, {
    ...briefReport(full),
    generatedAt: brief.generatedAt,
  })
  assert.deepEqual(brief.coverage.gaps, coverageGaps(full.coverage))
  assert.deepEqual(brief.coverage.notes, full.coverage.notes)
  assert.equal(brief.coverage.status, 'partial')
  assert.equal(brief.omitted.rows, 78)
  assert.equal(valueAt(brief, '/data/rows/0').clicks, 0)
  assert.equal(valueAt(brief, '/data/startDate'), dates.startDate)
  assert.equal(valueAt(brief, '/data/endDate'), dates.endDate)
  assert.equal(valueAt(brief, '/data/site'), params.site)
  assert.equal(valueAt(brief, '/data/rows/2'), undefined)
  assert.ok(JSON.stringify(brief).length < JSON.stringify(full).length / 3)
  assert.equal(reads, 2)
  assert.deepEqual(
    runs.map((r) => r.ok),
    [true, true],
  )
})

test('coverage and detail omissions remain separate even for long, unavailable and legacy reports', () => {
  const gap = 'Missing source. '.repeat(200)
  const next = {
    code: 'inspect-title',
    confidence: 0.61,
    why: 'x'.repeat(3000),
    change: 'Review title',
    verification: 'Check the HTML',
  }
  const findings = Array.from({ length: 8 }, (_, i) => ({
    severity: 'review',
    url: 'https://example.com/',
    code: 'short-title',
    observation: i ? 'Missing title' : 'Ω'.repeat(900),
    verify: 'Inspect raw HTML',
  }))
  const source = report(
    'issues.next',
    {
      today: next,
      score: null,
      rows: [{ text: '🧪'.repeat(1500) }, { clicks: 0 }],
      answers: [{ text: 'retained locally only' }],
    },
    [gap, 'missing later row'],
    findings,
    ['a', 'b', 'c', 'd', 'e'],
  )
  source.coverage.status = 'unavailable'
  const brief = briefReport(source)
  assert.equal(brief.coverage.status, 'unavailable')
  assert.deepEqual(brief.coverage.gaps, ['missing later row'])
  assert.deepEqual(brief.omitted, {
    gaps: 1,
    notes: 1,
    findings: 6,
    dataFields: 3,
    rows: 2,
  })
  assert.deepEqual(
    brief.findings.map((f) => f.ref),
    ['/findings/1', '/findings/2'],
  )
  assert.equal(valueAt(brief, '/data/today/confidence'), 0.61)
  assert.equal(valueAt(brief, '/data/score'), null)
  assert.deepEqual(valueAt(brief, '/data/rows/1'), { clicks: 0 })
  assert.doesNotMatch(JSON.stringify(brief), /🧪|Ω|retained locally/)
  assert.match(brief.recovery, /full report/)
  const legacy = report('legacy', {}, ['gap'])
  assert.deepEqual(briefReport(legacy).coverage, {
    status: 'partial',
    gaps: ['gap'],
    notes: [],
  })
})

test('brief has a byte ceiling, preserves source coverage and escapes no private paths through nested objects', () => {
  const row = {
    access_token: 'privateTOKEN',
    email: 'alice@example.org',
    landingPage: '/users/privateNAME',
    url: 'https://example.com/pricing?email=privateQUERY#fragment',
    message:
      'see https://example.com/users/privateID and https://example.com/book?token=privateURL',
    headers: { authorization: 'secret' },
  }
  const source = report('site.example', {
    rows: [row],
    summary: 'Contact alice@example.org via https://example.org/?privateEMAIL',
    settings: { apiKey: 'secret' },
  })
  const brief = briefReport(source)
  assert.equal(brief.redacted, true)
  assert.equal(brief.coverage.status, 'complete')
  assert.equal(
    valueAt(brief, '/data/rows/0').url,
    'https://example.com/pricing',
  )
  assert.doesNotMatch(
    JSON.stringify(brief),
    /private[A-Z]|alice|secret|fragment/,
  )
  assert.match(JSON.stringify(source), /privateTOKEN/)
  const long = '𝟙'.repeat(276)
  const many = report(
    'site.example',
    Object.fromEntries(
      [
        'totals',
        'evidence',
        'project',
        'site',
        'summary',
        'start',
        'startDate',
        'endDate',
        'cost',
        'mode',
        'next',
        'today',
        'window',
        'scope',
        'status',
        'input',
        'estimatedCost',
      ].map((k) => [k, long]),
    ),
  )
  const limited = briefReport(many)
  assert.ok(Buffer.byteLength(JSON.stringify(limited, null, 2)) <= 12000)
  assert.ok(limited.omitted.dataFields > 1)
  assert.ok(limited.evidence.length > 1)
  assert.ok(limited.evidence.every((item) => item.value === long))
  assert.equal(limited.coverage.status, 'complete')
})

test('migration proposals retain supplied confidence and no confidence is invented for rows without it', async (t) => {
  const { call } = await connect(t)
  const args = {
    oldUrls: ['https://old.example.com/pricing', 'https://old.example.com/zzz'],
    newUrls: ['https://new.example.com/pricing'],
  }
  const full = await runReport('site.migration-plan', args, { env: {} })
  const brief = await call('seo_run', {
    view: 'brief',
    id: 'site.migration-plan',
    params: args,
  })
  const pair = valueAt(brief, '/data/pairs/0')
  assert.equal(pair.confidence, 'high')
  assert.deepEqual(pair, full.data.pairs[0])
  assert.equal(brief.findings[0].ref, '/findings/0')
  assert.equal(brief.findings[0].verify, full.findings[0].verify)
  assert.equal(brief.findings[0].confidence, undefined)
})

test('GA4 event scope and redaction survive local brief view without returning source or landing detail in summaryOnly', async (t) => {
  const { call } = await connect(t, {
    google: {
      accessToken: 'fixture',
      fetch: async () =>
        Response.json({
          rows: [
            {
              dimensionValues: [
                '/pricing',
                'private-source',
                'Organic Search',
              ].map((value) => ({ value })),
              metricValues: ['8', '0'].map((value) => ({ value })),
            },
          ],
        }),
    },
  })
  const out = await call('seo_run', {
    view: 'brief',
    id: 'analytics.conversions',
    params: {
      ...dates,
      property: '123',
      eventName: 'Booked_Demo',
      summaryOnly: true,
    },
  })
  assert.equal(out.coverage.status, 'partial')
  assert.equal(valueAt(out, '/data/countScope'), 'returned-rows')
  assert.equal(valueAt(out, '/data/rowCountKnown'), false)
  assert.equal(valueAt(out, '/data/returnedRows'), 1)
  assert.equal(valueAt(out, '/data/totals').count, 8)
  assert.equal(valueAt(out, '/data/eventName'), 'Booked_Demo')
  assert.equal(valueAt(out, '/data/remembered'), false)
  assert.doesNotMatch(JSON.stringify(out), /pricing|private-source/)
})

test('dry-run prices remain separate from execution and brief does not grant paid approval', async (t) => {
  let calls = 0
  const { call } = await connect(t, {
    fetch: async () => {
      calls++
      throw Error('unexpected request')
    },
  })
  const args = { view: 'brief', id: 'competitors.top-pages' }
  const input = { target: 'example.com', provider: 'ahrefs' }
  const out = await call('seo_run', {
    ...args,
    params: { ...input, dryRun: true },
  })
  assert.equal(valueAt(out, '/data/dryRun'), true)
  assert.equal(valueAt(out, '/data/estimatedUsdMax'), null)
  assert.ok(valueAt(out, '/data/estimatedAhrefsUnitsMax') > 0)
  const error = await call('seo_run', { ...args, params: input }, true)
  assert.equal(error.error.code, 'PAID_CONFIRMATION')
  assert.equal(calls, 0)
})

test('2 MB acquisition limit stays in force for both views and asks for a narrower scope before retrying', async (t) => {
  let reads = 0
  const { call, runs } = await connect(t, {
    google: {
      accessToken: 'fixture',
      fetch: async () => {
        reads++
        return Response.json({ rows: googleRows(520, 3900) })
      },
    },
  })
  for (const view of ['brief', 'full']) {
    const out = await call(
      'seo_run',
      { view, id: 'google.search', params: { ...params, maxRows: 520 } },
      true,
    )
    assert.equal(out.error.code, 'OUTPUT_LIMIT')
    assert.match(out.error.message, /saved results.*charges.*seo_describe/)
    assert.ok(JSON.stringify(out).length < 500)
  }
  assert.equal(reads, 2)
  assert.deepEqual(
    runs.map((r) => r.ok),
    [false, false],
  )
})

test('brief shows webhook delivery, saved state, and IndexNow approval scope without exposing key URLs', () => {
  const saved = report('issues.sync', {
    saved: true,
    webhook: { delivered: false, attempts: 1 },
    profile: { webhookUrl: 'https://service.example/privateWEBHOOK' },
  })
  const status = briefReport(saved)
  assert.deepEqual(valueAt(status, '/data/webhook'), {
    delivered: false,
    attempts: 1,
  })
  assert.equal(valueAt(status, '/data/saved'), true)
  assert.doesNotMatch(JSON.stringify(status), /privateWEBHOOK/)
  const preview = briefReport(
    report(
      'site.indexnow',
      {
        dryRun: true,
        keyVerified: false,
        keyLocation: 'https://example.com/privateKEY.txt',
        payloadPreview: { key: 'privateKEY' },
      },
      [],
      [
        {
          code: 'indexnow-key-mismatch',
          url: 'https://example.com/privateKEY.txt',
          severity: 'error',
          observation: 'Key file does not match.',
          verify: 'Check file contents.',
        },
      ],
    ),
  )
  assert.equal(valueAt(preview, '/data/dryRun'), true)
  assert.equal(valueAt(preview, '/data/keyVerified'), false)
  assert.equal(preview.findings[0].code, 'indexnow-key-mismatch')
  assert.equal(preview.redacted, true)
  assert.doesNotMatch(JSON.stringify(preview), /privateKEY/)
})

test('offline competitor review returns the same evidence-backed decision over local MCP', async (t) => {
  const { call } = await connect(t)
  const request = {
    id: 'competitors.monitor',
    params: {
      target: 'our.example',
      competitors: ['rival.example'],
      keywords: ['bike locks'],
      review: {
        date: '2025-01-01',
        source: 'Fixture',
        market: 'US en desktop',
        queries: [
          {
            keyword: 'bike locks',
            priority: 4,
            results: [
              { position: 3, url: 'https://our.example/a' },
              { position: 1, url: 'https://rival.example/b' },
            ],
          },
        ],
      },
    },
  }
  const full = await call('seo_run', request)
  const brief = await call('seo_run', { ...request, view: 'brief' })
  assert.equal(full.data.next.keyword, 'bike locks')
  assert.equal(full.data.costUsd, 0)
  assert.deepEqual(valueAt(brief, '/data/next'), full.data.next)
})

test('domain and referring-host exports work through local MCP with no secrets', async (t) => {
  const { call } = await connect(t)
  const supplied = { observedOn: '2025-01-02', source: 'fixture' }
  const links = await call('seo_run', {
    id: 'links.referring-domains',
    params: {
      target: 'a.example',
      supplied: {
        ...supplied,
        csv: 'source,target,anchor,rel,target_status\nhttps://b.example/,https://a.example/,A,,404',
      },
    },
  })
  assert.equal(links.data.summary.errorTargets, 1)
  assert.equal(links.data.costUsd, 0)
  const ranks = await call('seo_run', {
    id: 'keywords.domain-summary',
    params: {
      domain: 'a.example',
      supplied: {
        ...supplied,
        market: 'UK en mobile',
        csv: 'keyword,url,position\nsize,https://a.example/,4\nsize,https://b.example/,2',
      },
    },
  })
  assert.equal(ranks.data.competitors[0].ahead, 1)
  assert.equal(ranks.data.competitors[0].rivalMonthlyClicks, null)
})
