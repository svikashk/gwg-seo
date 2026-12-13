import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runReport, searchConsoleSitemaps } from '../dist/index.js'
import { Network } from '../dist/network.js'

const site = 'https://sample.example/'
const now = new Date('2026-03-02T00:00:00Z')
const file = (i, n = '1') => ({
  path: `${site + i}.xml`,
  lastDownloaded: '2026-03-01T00:00:00Z',
  warnings: '0',
  errors: 0,
  contents: [{ type: 'web', submitted: n }],
})
const context = (sitemap) => ({
  env: {},
  now,
  google: {
    accessToken: 'fixture',
    fetch: async () => Response.json({ sitemap }),
  },
})
const report = (sitemap, options = {}) =>
  runReport('search.sitemaps', { site, ...options }, context(sitemap))
function mockXml(t, paths) {
  t.mock.method(Network.prototype, 'get', async (url) => ({
    status: 200,
    url,
    headers: { 'content-type': 'application/xml' },
    bytes: 0,
    redirects: [],
    body: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((path) => `<url><loc>${path}</loc></url>`).join('')}</urlset>`,
  }))
}
test('reported sitemap totals cover extra files and content types even when the details are capped', async () => {
  const files = Array.from({ length: 1000 }, (_, i) => file(i))
  const boundary = await report(files)
  assert.equal(boundary.coverage.status, 'complete')
  assert.equal(boundary.data.hiddenSitemaps, 0)
  files.push({ ...file(1000), errors: '9', warnings: 1 })
  files[0].contents = Array.from({ length: 21 }, (_, i) => ({
    type: `type${i}`,
    submitted: '2',
  }))
  const raw = await searchConsoleSitemaps(site, context(files).google)
  assert.equal(raw.length, 1001)
  assert.equal(raw[0].contents.length, 21)
  const { coverage, data } = await report(files)
  assert.equal(coverage.status, 'partial')
  assert.equal(data.hiddenSitemaps, 1)
  assert.equal(data.hiddenContentRows, 1)
  assert.equal(data.sitemaps.length, 1000)
  assert.equal(data.sitemaps[0].submitted, 42)
  assert.equal(data.sitemaps[0].contents.length, 20)
  assert.deepEqual(data.totals, {
    sitemaps: 1001,
    submittedUrls: 1042,
    withErrors: 1,
    withWarnings: 1,
    pending: 0,
  })
})
test('invalid or missing counts stay unknown and never manufacture live changes', async (t) => {
  mockXml(t, [`${site}real`])
  const bad = [
    -1,
    true,
    null,
    '',
    '3e2',
    '1.5',
    7.2,
    Number.MAX_SAFE_INTEGER + 1,
  ]
  const files = bad.map((n, i) => ({ ...file(i, n), warnings: n, errors: n }))
  files.push({ path: `${site}empty.xml` })
  const first = await report(files)
  assert.equal(first.coverage.status, 'partial')
  assert.equal(first.data.totals.submittedUrls, null)
  assert.equal(first.data.totals.withErrors, null)
  assert.equal(first.data.totals.withWarnings, null)
  files.push(file('zero', '0'))
  const { data } = await report(files, { fetchSitemaps: true })
  assert.deepEqual(data.unknownCounts, { submitted: 9, errors: 9, warnings: 9 })
  assert.equal(data.totals.submittedUrls, 0)
  assert.equal(data.totals.withErrors, 0)
  assert.equal(data.totals.withWarnings, 0)
  for (const row of data.sitemaps.slice(0, -1)) {
    assert.equal(row.submitted, null)
    assert.equal(row.live.entries, 1)
    assert.equal(row.live.difference, null)
  }
  assert.equal(data.sitemaps.at(-1).live.difference, 1)
})
test('a partial content breakdown and an overflow cannot stand in for submitted counts', async () => {
  const partial = file(0)
  partial.contents.push({ type: 'image' })
  const result = await report([
    partial,
    file(1, Number.MAX_SAFE_INTEGER),
    file(2),
  ])
  assert.equal(result.data.sitemaps[0].submitted, null)
  assert.equal(result.data.unknownCounts.submitted, 1)
  assert.equal(result.data.totals.submittedUrls, null)
  assert.ok(result.coverage.reasons.some((x) => x.includes('safe integer')))
})
test('a malformed live location is included in the entry count but cannot justify a change', async (t) => {
  mockXml(t, [`${site}real`, 'invalid'])
  const { coverage, data } = await report([file(0)], { fetchSitemaps: true })
  assert.equal(coverage.status, 'partial')
  assert.equal(data.sitemaps[0].live.entries, 2)
  assert.equal(data.sitemaps[0].live.invalidLocations, 1)
  assert.equal(data.sitemaps[0].live.difference, null)
})
test('a listed canonical disagreement stays a review on PASS and escalates on NEUTRAL', async (t) => {
  mockXml(t, [`${site}pass`, `${site}neutral`])
  const { findings } = await runReport(
    'index.action-plan',
    { site, sitemap: `${site}sitemap.xml` },
    {
      env: {},
      now,
      google: {
        accessToken: 'fixture',
        fetch: async (_url, init) => {
          const { inspectionUrl } = JSON.parse(init.body)
          const pass = inspectionUrl.endsWith('pass')
          return Response.json({
            inspectionResult: {
              indexStatusResult: {
                verdict: pass ? 'PASS' : 'NEUTRAL',
                coverageState: pass ? 'Indexed' : 'Duplicate',
                pageFetchState: 'SUCCESSFUL',
                googleCanonical: `${site}other`,
                userCanonical: inspectionUrl,
              },
            },
          })
        },
      },
    },
  )
  assert.deepEqual(
    findings.map((f) => [f.url, f.code, f.severity]),
    [
      [`${site}pass`, 'index-canonical-mismatch', 'review'],
      [`${site}neutral`, 'index-canonical-mismatch', 'error'],
    ],
  )
})
