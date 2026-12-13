/** Opt-in live, read-only checks. Print only status and row counts, never results or account identifiers. */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore, runReport } from '../dist/index.js'

const { GSC_SITE: site, GA4_PROPERTY_ID: property } = process.env
if (!site || !property)
  throw Error(
    'Set GSC_SITE and GA4_PROPERTY_ID before running the live checks.',
  )
if (process.env.GA4_SA_JSON)
  process.env.GOOGLE_APPLICATION_CREDENTIALS ??= process.env.GA4_SA_JSON
const day = (n) =>
  new Date(Date.now() - 86400000 * n).toISOString().slice(0, 10)
const dates = { startDate: day(11), endDate: day(5) }
const dir = await mkdtemp(join(tmpdir(), 'gwg-live-google-'))
const store = new LocalStore(dir)
const ctx = { store, google: { store } }
console.log(dates)
try {
  for (const [id, params] of [
    ['google.search', { site, dimensions: ['page'] }],
    ['google.analytics', { property }],
    ['search.overview', { site }],
    ['search.decay', { site }],
    ['search.ai-referrals', { property }],
  ]) {
    try {
      const r = await runReport(id, { ...params, ...dates, maxRows: 100 }, ctx)
      assert.equal(r.id, id)
      const rows = r.data.rows ?? r.data.topPages ?? r.data.byAssistant
      if (id === 'google.search' || id === 'google.analytics') {
        assert.ok(rows?.length)
        if (id === 'google.search')
          assert.ok(
            rows.every((row) => Number.isFinite(row.clicks) && row.clicks >= 0),
          )
        else
          assert.ok(
            rows.every(
              (row) =>
                row.metricValues.length === 3 &&
                row.metricValues.every(
                  (m) =>
                    Number.isFinite(Number(m.value)) && Number(m.value) >= 0,
                ),
            ),
          )
      }
      if (id === 'google.search') {
        const url = rows
          .map((r) => r.keys?.[0])
          .find((v) => v?.startsWith('https://'))
        assert.ok(url)
        const inspection = await runReport(
          'index.inspect',
          { site, urls: [url], maxUrls: 1 },
          ctx,
        )
        assert.equal(inspection.data.results.length, 1)
        assert.ok(inspection.data.results[0].verdict)
        console.log(
          'index.inspect',
          inspection.coverage.status,
          'rows',
          inspection.data.results.length,
        )
      }
      if (id === 'search.overview')
        assert.ok(r.data.totals.change && rows.length)
      if (id === 'search.decay')
        assert.ok(rows.every((x) => x.before.clicks > x.after.clicks))
      console.log(
        id,
        r.coverage.status,
        'rows',
        rows?.length ?? 'n/a',
        'coverage notes',
        r.coverage.reasons.length,
      )
    } catch (error) {
      console.error(id, 'failed', error.code ?? 'unexpected error')
      process.exitCode = 1
    }
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
