import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { inspectHtml } from '../dist/html.js'
import { analyzeMeta, runReport, scoreSeoAudit } from '../dist/index.js'
import {
  setDnsResolver,
  verifyCrawlers,
} from '../dist/reports/deep-render-verify.js'
import { decay } from '../dist/reports/search-analysis.js'
import { compactPage } from '../dist/reports/technical-crawl.js'

const url = 'https://example.com/'
afterEach(() => setDnsResolver(undefined))

test('all checks respect crawler scope and distinguish none from preview options', () => {
  for (const [value, expected] of [
    ['max-image-preview:none, max-snippet:0', false],
    ['bingbot: noindex, nofollow', false],
    ['bingbot: none, googlebot: index', false],
    ['googlebot: NoIndex, follow', true],
    ['none', true],
    ['index, nofollow', false],
    ['noindex nofollow', true],
  ]) {
    const headers = { 'x-robots-tag': value }
    const body =
      '<html><head><meta name="robots" content="max-image-preview:none"></head><body></body></html>'
    const page = inspectHtml({
      headers,
      body,
      url,
      status: 200,
      redirects: [],
      bytes: body.length,
    })
    assert.equal(
      page.findings.some((f) => f.code === 'indexing-directive'),
      expected,
      value,
    )
    assert.equal(compactPage(page).indexable, !expected, value)
    assert.equal(
      analyzeMeta(body, url, headers).robots.google.noindex,
      expected,
      value,
    )
  }
})
test('no score for a failed start page even if sitemap and crawler checks pass', () => {
  const input = {
    start: url,
    robotsFound: true,
    sitemap: { url: `${url}sitemap.xml`, urls: 3 },
    crawlers: [{ agent: 'Googlebot', purpose: 'search', allowed: true }],
  }
  for (const pages of [
    [],
    [
      inspectHtml({
        headers: {},
        body: '<html><body>Error</body></html>',
        url,
        status: 503,
        redirects: [],
        bytes: 0,
      }),
    ],
  ]) {
    const audit = scoreSeoAudit({ ...input, pages })
    assert.equal(audit.score, null)
    assert.ok(audit.findings.some((f) => f.code === 'audit-start-reachable'))
  }
})
test('Google Cloud, special and user-triggered fetches cannot verify a Googlebot claim', async () => {
  const ip = '8.8.8.8'
  const claims = new Map([['Google', new Set([ip])]])
  const fetch = async (u) =>
    Response.json({
      prefixes: [
        {
          ipv4Prefix: String(u).includes('common-crawlers')
            ? '66.249.66.0/24'
            : '8.8.8.0/24',
        },
      ],
    })
  for (const [host, expected] of [
    ['foo.googleusercontent.com', 'spoofed'],
    ['proxy.google.com', 'spoofed'],
    ['crawl-8-8-8-8.googlebot.com', 'verified'],
  ]) {
    setDnsResolver({ reverse: async () => [host], lookup: async () => [ip] })
    const r = await verifyCrawlers(claims, { fetch })
    assert.equal(r.verdicts.get('Google').get(ip), expected)
  }
  setDnsResolver({ reverse: async () => [], lookup: async () => [] })
  const partial = await verifyCrawlers(claims, {
    fetch: async () => Response.json({}),
  })
  assert.equal(partial.verdicts.get('Google').get(ip), 'unverifiable')
  assert.ok(partial.reasons.length)
})

const metric = (page, clicks) => ({
  page,
  clicks,
  impressions: 200,
  ctr: clicks / 200,
  position: 4,
})
test('missing observations do not become losses, observed zero clicks still count', () => {
  const d = decay(
    [metric('a', 40), metric('b', 30)],
    [metric('b', 0), metric('c', 20)],
    1,
    1,
    10,
  )
  assert.deepEqual(
    d.rows.map((r) => r.page),
    ['b'],
  )
  assert.deepEqual([d.matched, d.previousOnly, d.currentOnly], [1, 1, 1])
  assert.equal(d.rows[0].lostClicks, 30)
})
test('prior-window cap and absent year-ago rows remain visible in decay', async () => {
  const fetch = async (_, init) => {
    const { startDate } = JSON.parse(init.body)
    const pages =
      startDate === '2026-11-01'
        ? [metric('b', 1)]
        : startDate.startsWith('2025')
          ? []
          : [metric('a', 40), metric('b', 30)]
    return Response.json({ rows: pages.map((r) => ({ ...r, keys: [r.page] })) })
  }
  const r = await runReport(
    'search.decay',
    {
      site: url,
      startDate: '2026-11-01',
      endDate: '2026-11-07',
      maxRows: 2,
      yearAgo: true,
    },
    { google: { accessToken: 'fixture', fetch }, now: new Date('2026-12-01') },
  )
  assert.deepEqual(r.data.unmatched, { previousOnly: 1, currentOnly: 0 })
  assert.equal(r.data.rows[0].alsoDownYearOverYear, null)
  assert.ok(
    r.coverage.reasons.some(
      (s) => s.includes('Row limit') && s.includes('2026-10-25'),
    ),
  )
})

test('AI referral parser distinguishes observed zero from missing and nonnumeric GA4 results', async () => {
  const { ga4Rows } = await import('../dist/google.js')
  const read = (metricValues) =>
    ga4Rows(
      '123',
      {
        dateRanges: [{ startDate: '2026-11-01', endDate: '2026-11-02' }],
        dimensions: [{ name: 'sessionSource' }],
        metrics: [{ name: 'sessions' }],
        limit: 10,
      },
      {
        accessToken: 'fixture',
        fetch: async () =>
          Response.json({
            rows: [
              { dimensionValues: [{ value: 'chatgpt.com' }], metricValues },
            ],
          }),
      },
    )
  for (const values of [
    undefined,
    [],
    [{}],
    [{ value: '' }],
    [{ value: 'NaN' }],
    [{ value: 'Infinity' }],
  ])
    await assert.rejects(read(values), { code: 'GOOGLE_RESPONSE' })
  assert.equal((await read([{ value: '0' }])).rows[0].sessions, 0)
})
