import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { parse } from 'csv-parse/sync'
import { briefReport, renderReport, runReport } from '../dist/index.js'
import { createMcpServer } from '../dist/mcp.js'

const host = 'https://store.example'
const ctx = {
  env: {},
  now: new Date('2026-12-13T00:00:00Z'),
  fetch: async () => assert.fail('No network'),
}
const id = 'crm.organic-pipeline'
const dates = { startDate: '2026-11-13', endDate: '2026-12-10' }
const make = (page, clicks, position, impressions = 1000) => ({
  page: host + page,
  clicks,
  position,
  impressions,
})
function fixture() {
  return {
    ...dates,
    provider: 'offline',
    organicOnly: true,
    currency: 'USD',
    offline: {
      complete: true,
      contacts: ['guide', 'pricing'].map((p, i) => ({
        id: `private-${p}`,
        createdAt: `2026-11-2${i}T09:00:00Z`,
        stage: 'sql',
        landingPage: `${host}/${p}?label=hide_this`,
        source: 'ORGANIC_SEARCH',
        dealIds: ['private-x'],
      })),
      deals: [
        { id: 'private-x', status: 'open', amount: 12000, currency: 'USD' },
      ],
    },
    pages: [make('/guide', 80, 6), make('/pricing', 60, 7)],
    previousPages: [make('/guide', 100, 3), make('/pricing', 80, 5)],
  }
}
const run = (input) => runReport(id, input, ctx)
test('partial exposure keeps the comparable amount separate from missing, measured zero and unavailable', async () => {
  const input = fixture()
  input.previousPages.pop()
  const first = (await run(input)).data
  assert.equal(first.exposureReview.status, 'partial')
  assert.equal(first.exposureReview.observedPipeline, 12000)
  assert.deepEqual(Object.values(first.exposureReview.excluded), [1])
  const last = (await run({ ...input, attribution: 'last-contact' })).data
  assert.equal(last.exposureReview.status, 'partial')
  assert.equal(last.exposureReview.observedPipeline, 0)
  assert.equal(last.totals.qualifiedOpenPipeline, 12000)
  assert.equal(
    last.landingPages.find((r) => r.path === '/pricing').comparison
      .observedPipeline,
    null,
  )
  for (const change of [
    { incompleteSearch: true },
    { previousPages: [] },
    { previousPages: [make('/guide', 120, 2, 0)] },
    { pages: [make('/guide', 10, 4, 7)] },
    { pages: [make('/guide', 80, 6), make('/guide/?v=2', 1, undefined)] },
    { pages: [make('/guide', 80, 6), make('/account/123456789', 1, 3)] },
    { offline: { ...input.offline, complete: false } },
  ]) {
    const d = (await run({ ...input, ...change })).data
    assert.equal(d.exposureReview.status, 'unavailable')
    assert.equal(d.exposureReview.observedPipeline, null)
    assert.equal(d.evidence.rankingPagesCompared, 0)
    assert.deepEqual(d.rankingExposure, [])
    assert.ok(
      d.landingPages.every((row) => row.comparison.observedPipeline === null),
    )
  }
})
test('normalized search variants pool by impressions, exclude duplicate identities and never manufacture a visible decline', async () => {
  const input = fixture()
  input.pages = [
    make('/guide/?v=private-a', 40, 3, 250),
    make('/guide?v=private-b', 40, 7, 750),
    make('/pricing', 60, 7),
  ]
  const report = await run(input)
  const guide = report.data.landingPages.find(
    (x) => x.path === '/guide',
  ).comparison
  assert.deepEqual(guide.current, {
    impressions: 1000,
    clicks: 80,
    position: 6,
    variants: 2,
  })
  assert.equal(guide.previous.variants, 1)
  assert.doesNotMatch(JSON.stringify(report), /private-|hide_this/)
  for (const page of [
    'https://STORE.EXAMPLE:443/guide/?v=private-a',
    'https://store.example/guide/?v=private-a#anchor',
  ]) {
    await assert.rejects(
      run({ ...input, pages: [...input.pages, { ...input.pages[0], page }] }),
      { code: 'INVALID_INPUT' },
    )
  }
  for (const row of [
    make('/guide', 100, 8),
    make('/guide', 90, 3.004),
    make('/guide', 90, 2),
  ]) {
    const d = (await run({ ...input, pages: [row, make('/pricing', 60, 7)] }))
      .data
    assert.equal(d.exposureReview.status, 'complete')
    assert.equal(d.exposureReview.observedPipeline, 0)
  }
})
test('exposure export and local MCP give the same observed amount, counts, prior dates and no participant identifiers', async () => {
  const input = fixture()
  const report = await run(input)
  const expected = report.data.exposureReview
  const rows = parse(renderReport(report, 'csv'), {
    columns: true,
    skip_empty_lines: true,
  })
  assert.equal(rows.length, 2)
  assert.deepEqual(
    rows.map((r) => r.observedPipeline),
    ['12000', '0'],
  )
  assert.equal(rows[0].exposureStatus, 'exposed')
  assert.equal(rows[0].previousStartDate, '2026-10-16')
  assert.equal(rows[0].previousPosition, '3')
  assert.equal(rows[0].position, '6')
  for (const fmt of ['html', 'markdown']) {
    const output = renderReport(report, fmt)
    assert.match(output, /USD 12000/)
    assert.match(output, /2 of 2 landing groups/)
    assert.doesNotMatch(output, /hide_this|private-/)
  }
  const checkBrief = (brief) => {
    assert.deepEqual(
      brief.evidence.find((r) => r.ref === '/data/exposureReview').value,
      expected,
    )
    assert.equal(
      brief.evidence.find((r) => r.ref === '/data/rankingExposure/0').value
        .path,
      '/guide',
    )
  }
  checkBrief(briefReport(report))
  const server = createMcpServer(ctx)
  const client = new Client({ name: 'offline-exposure', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([client.connect(a), server.connect(b)])
  try {
    for (const view of ['full', 'brief']) {
      const res = await client.callTool({
        name: 'seo_run',
        arguments: { id, params: input, view },
      })
      const out = JSON.parse(res.content[0].text)
      assert.ok(!res.isError)
      assert.doesNotMatch(res.content[0].text, /hide_this|private-/)
      if (view === 'brief') checkBrief(out)
      else assert.deepEqual(out.data.exposureReview, expected)
    }
  } finally {
    await client.close()
    await server.close()
  }
})
test('provider search gaps suppress observed exposure even when both returned periods retain the affected landing', async () => {
  const contact = {
    id: '123',
    properties: {
      createdate: '2026-11-21T00:00:00Z',
      hs_analytics_source: 'ORGANIC_SEARCH',
      hs_analytics_first_url: `${host}/guide`,
      lifecyclestage: 'salesqualifiedlead',
    },
  }
  const fetch = async (url) => {
    const path = new URL(url).pathname
    if (path === '/crm/v3/objects/contacts/search')
      return Response.json({ total: 1, results: [contact] })
    if (path === '/crm/v4/associations/contacts/deals/batch/read')
      return Response.json({
        status: 'COMPLETE',
        results: [{ from: { id: '123' }, to: [{ toObjectId: 456 }] }],
      })
    assert.equal(path, '/crm/v3/objects/deals/batch/read')
    return Response.json({
      status: 'COMPLETE',
      results: [
        {
          id: '456',
          properties: {
            amount: '12000',
            hs_is_closed: 'false',
            deal_currency_code: 'USD',
          },
        },
      ],
    })
  }
  for (const failure of [
    'none',
    'blank',
    'duplicate',
    'prior-failed',
    'current-failed',
    'alias',
  ]) {
    let calls = 0
    const google = {
      accessToken: 'fixture-token',
      fetch: async () => {
        const prior = ++calls === 2
        if (failure === (prior ? 'prior-failed' : 'current-failed'))
          return new Response('private detail', { status: 403 })
        const row = {
          keys: [`${host}/guide`],
          clicks: prior ? 100 : 80,
          impressions: 1000,
          position: prior ? 3 : 6,
          ctr: 0.1,
        }
        const rows = [row]
        if (prior && failure === 'duplicate')
          for (let i = 0; i < 2; i++)
            rows.push({ ...row, keys: [`${host}/other`] })
        if (prior && failure === 'blank') rows.push({ ...row, keys: [''] })
        if (prior && failure === 'alias')
          rows.push({ ...row, keys: [`${host}/guide#extra`] })
        return Response.json({ rows })
      },
    }
    const r = await runReport(
      id,
      {
        ...dates,
        provider: 'hubspot',
        organicOnly: true,
        site: host,
        compareRankings: true,
      },
      { ...ctx, google, env: { HUBSPOT_ACCESS_TOKEN: 'pat-fake' }, fetch },
    )
    assert.equal(r.data.totals.qualifiedOpenPipeline, 12000)
    assert.equal(
      r.data.exposureReview.observedPipeline,
      failure === 'none' ? 12000 : null,
      failure,
    )
    assert.equal(r.data.evidence.incompleteSearch, failure !== 'none', failure)
    assert.doesNotMatch(
      JSON.stringify(r),
      /fixture-token|pat-fake|private detail/,
    )
  }
})
