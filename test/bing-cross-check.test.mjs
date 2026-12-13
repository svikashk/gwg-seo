import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'csv-parse/sync'
import { renderReport, runReport } from '../dist/index.js'

const siteUrl = 'https://bakery.example/'
const read = (get, params = {}) =>
  runReport(
    'bing.backlinks',
    { siteUrl, ...params },
    {
      env: { BING_WEBMASTER_API_KEY: 'fixture' },
      fetch: async (input) => {
        const u = new URL(input)
        return Response.json({
          d: get(
            u.pathname.split('/').at(-1),
            Object.fromEntries(u.searchParams),
          ),
        })
      },
    },
  )

test('Bing count coverage distinguishes absent list fields, explicit zeroes, empty pages and missing page bounds', async () => {
  const one = { Url: siteUrl, Count: 3 }
  await assert.rejects(
    read(() => ({ TotalPages: 0 })),
    { code: 'BING_WEBMASTER_RESPONSE' },
  )
  const unknown = await read((method) =>
    method === 'GetLinkCounts' ? { Links: [one] } : null,
  )
  assert.equal(unknown.data.pagination.reportedPages, null)
  assert.equal(unknown.data.evidenceCoverage.counts, 'partial')
  assert.equal(unknown.data.evidenceCoverage.details.missing, 1)
  assert.equal(unknown.data.evidenceCoverage.observedReferringDomains, null)
  const changed = await read((method, p) =>
    method === 'GetLinkCounts'
      ? {
          Links: [{ Url: siteUrl + p.page, Count: 3 }],
          TotalPages: p.page === '0' ? 3 : 20,
        }
      : { Details: [], TotalPages: 0 },
  )
  assert.equal(changed.data.evidenceCoverage.counts, 'partial')
  assert.equal(changed.data.evidenceCoverage.details.empty, 2)
  assert.equal(changed.data.pagination.pagesRead, 2)
  assert.equal(changed.data.failures.length, 1)
  assert.equal(changed.data.summary.inboundLinks, 6)
})

test('Bing disagreements cannot trigger recovery requests and omitted anchors never become blank text', async () => {
  let requests = 0
  const disputed = await read(
    () => {
      requests++
      return {
        TotalPages: 1,
        Links: [
          { Url: siteUrl, Count: 12 },
          { Url: siteUrl, Count: 3 },
        ],
      }
    },
    { checkTargets: true },
  )
  assert.equal(disputed.coverage.status, 'unavailable')
  assert.equal(disputed.data.evidenceCoverage.conflictingRecords, 1)
  assert.equal(disputed.data.summary.inboundLinks, null)
  assert.equal(disputed.data.repetitions[0].first.record, 1)
  assert.equal(disputed.data.repetitions[0].next.record, 2)
  assert.equal(requests, 1)
  const anchors = await read((m) =>
    m === 'GetLinkCounts'
      ? { TotalPages: 1, Links: [{ Url: siteUrl, Count: 2 }] }
      : {
          TotalPages: 1,
          Details: [
            { Url: 'https://b.example/' },
            { Url: 'https://z.example/', AnchorText: '' },
          ],
        },
  )
  assert.equal(anchors.data.evidenceCoverage.unknownAnchors, 1)
  assert.equal(anchors.data.targets[0].sources[0].anchor, null)
  assert.deepEqual(anchors.data.anchorText, [
    { anchor: '(no anchor text)', links: 1, share: 0.5 },
  ])
})

test('Bing large link samples cap display while retaining exact aggregates and nullable overflow', async () => {
  const input = Array.from({ length: 500 }, (_, i) => ({
    Url: siteUrl + 'x'.repeat(2048) + i,
    Count: i ? 1 : Number.MAX_SAFE_INTEGER,
  }))
  const r = await read(
    (m) =>
      m === 'GetLinkCounts'
        ? { Links: input, TotalPages: 1 }
        : {
            TotalPages: 1,
            Details: input
              .slice(0, 45)
              .map(({ Url }) => ({ Url, AnchorText: Url })),
          },
    { maxRows: 500 },
  )
  assert.ok(Buffer.byteLength(renderReport(r, 'json')) < 2_000_000)
  assert.equal(r.data.summary.inboundLinks, null)
  assert.equal(r.data.summary.linkedPages, 500)
  assert.ok(r.data.evidenceCoverage.hiddenSources > 0)
  assert.ok(r.data.evidenceCoverage.shownCountRows < 500)
  assert.equal(r.data.summary.sampledLinks, 450)
})

test('Bing rejects mismatched URL evidence and corrupt counts without sacrificing a valid sibling', async () => {
  const urls = ['ok', 'negative', 'wrong', 'wrapped'].map((u) => siteUrl + u)
  const r = await runReport(
    'bing.index-check',
    { siteUrl, urls },
    {
      env: { BING_WEBMASTER_API_KEY: 'fixture' },
      fetch: async (input) => {
        const index = urls.indexOf(new URL(input).searchParams.get('url'))
        return Response.json({
          d: [
            { HttpStatus: 404 },
            { AnchorCount: -1, LastCrawledDate: '2026-05-01' },
            { Url: siteUrl, HttpStatus: 410 },
            { LastCrawledDate: 'text /Date(1795900800000+0000)/' },
          ][index],
        })
      },
    },
  )
  assert.equal(r.data.evidenceCoverage.failed, 2)
  assert.equal(r.data.evidenceCoverage.statusOnly, 1)
  assert.equal(r.data.evidenceCoverage.noRecord, 1)
  assert.equal(r.findings.length, 1)
  assert.match(r.findings[0].observation, /age of this observation is unknown/)
})

test('Bing citation CLI CSV preserves the largest comparable loss when the top page list is clipped', () => {
  const csv = [
    'Date,Page,Citations',
    ...Array.from({ length: 14 }, (_, i) => {
      const day = `2026-11-${String(i + 1).padStart(2, '0')}`
      return [`${day},/popular,12`, `${day},/loss,${i < 7 ? 11 : 0}`]
    }).flat(),
  ].join('\n')
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('../dist/cli.js', import.meta.url)),
      'reports',
      'run',
      'ai.bing-citations',
      '--params-stdin',
      '--format',
      'csv',
    ],
    {
      env: { GWG_SEO_TELEMETRY: '0' },
      encoding: 'utf8',
      input: JSON.stringify({ csv, limit: 1 }),
    },
  )
  assert.equal(result.status, 0, result.stderr)
  const rows = parse(result.stdout, { columns: true })
  assert.deepEqual(
    rows.map((r) => [r.page, r.citations, r.change, r.inPageRanking]),
    [
      ['/popular', '168', '', 'true'],
      ['/loss', '', '-77', 'false'],
    ],
  )
})
