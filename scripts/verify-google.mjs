/** Opt-in read-only checks. Public output is restricted to fixed labels, statuses and counts. */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ga4Rows } from '../dist/google.js'
import { coverageGaps, LocalStore, runReport } from '../dist/index.js'

const amount = (value) => Number.isFinite(value) && value >= 0
const occurrences = (value) => amount(value) && Number.isSafeInteger(value)
const sameMetric = (a, b) =>
  Math.abs(a - b) <= 1e-9 + 1e-13 * Math.max(Math.abs(a), Math.abs(b))
const limited = (metadata) =>
  !!(
    metadata?.subjectToThresholding ||
    metadata?.dataLossFromOtherRow ||
    metadata?.samplingMetadatas?.length
  )
const incomplete = (data, rows) =>
  !data.observed ||
  !data.rowCountKnown ||
  data.truncated ||
  data.thresholded ||
  data.sampled ||
  data.groupedOther ||
  data.totalRows !== rows.length ||
  rows.length >= 500

function validateTotals(rows, totals) {
  assert.ok(rows.length && rows.every((r) => occurrences(r.count)))
  assert.ok(occurrences(totals.count))
  assert.equal(
    rows.reduce((sum, r) => sum + r.count, 0),
    totals.count,
  )
  if (totals.keyEvents === null) {
    assert.ok(rows.every((r) => r.keyEvents === null))
    return
  }
  assert.ok(amount(totals.keyEvents) && rows.every((r) => amount(r.keyEvents)))
  assert.ok(
    sameMetric(
      rows.reduce((sum, r) => sum + r.keyEvents, 0),
      totals.keyEvents,
    ),
  )
}

// Use an independent filtered eventName request without landing-page or source
// dimensions. A sum of the report's own channel groups alone cannot detect
// rows lost in a dimensional breakdown or a wrong event filter.
async function exactEvent(property, eventName, dates, google, includeKeys) {
  const result = await ga4Rows(
    property,
    {
      dateRanges: [dates],
      dimensions: [{ name: 'eventName' }],
      metrics: includeKeys
        ? [{ name: 'eventCount' }, { name: 'keyEvents' }]
        : [{ name: 'eventCount' }],
      dimensionFilter: {
        filter: {
          fieldName: 'eventName',
          stringFilter: {
            matchType: 'EXACT',
            caseSensitive: true,
            value: eventName,
          },
        },
      },
      limit: 2,
    },
    google,
  )
  if (
    !result.rowCountKnown ||
    limited(result.metadata) ||
    result.rows.some((r) => r.eventName === '(other)')
  )
    return null
  if (!result.rows.length) return null
  assert.equal(result.totalRows, 1)
  assert.equal(result.rows.length, 1)
  const row = result.rows[0]
  assert.equal(row.eventName, eventName)
  assert.ok(occurrences(row.eventCount))
  if (includeKeys) assert.ok(amount(row.keyEvents))
  return row
}

function errorCategory(error) {
  if (error?.code === 'ERR_ASSERTION') return 'check'
  if (error?.code === 'GOOGLE_AUTH' || error?.code === 'CREDENTIAL_TYPE')
    return 'auth'
  if (error?.code === 'GOOGLE_API') return 'api'
  if (error?.code === 'GOOGLE_RESPONSE') return 'response'
  if (error?.code === 'INVALID_INPUT') return 'input'
  return 'unexpected'
}

// Importing the verifier does not start a check, read credentials or select a goal.
export async function verifyGoogle({ site, property, eventName }, ctx) {
  const now = ctx.now ?? new Date()
  const day = (n) =>
    new Date(now.getTime() - 86400000 * n).toISOString().slice(0, 10)
  const dates = { startDate: day(11), endDate: day(5) }
  const checks = []
  const check = async (id, fn) => {
    try {
      const result = await fn()
      checks.push({ id, ...result })
    } catch (error) {
      // Never print provider errors, exception messages, assertions or inputs.
      checks.push({ id, status: 'failed', reason: errorCategory(error) })
    }
  }
  const read = async (id, params) => {
    const r = await runReport(id, params, ctx)
    assert.equal(r.id, id)
    return r
  }
  const summary = (r, rows, status) => ({
    status,
    rows: rows.length,
    coverage: r.coverage.status,
    notes: r.coverage.notes?.length ?? 0,
    limits: coverageGaps(r.coverage).length,
  })
  const maxRows = 100
  let url
  await check('google.search', async () => {
    const r = await read('google.search', {
      site,
      ...dates,
      dimensions: ['page'],
      maxRows,
    })
    const { rows } = r.data
    assert.ok(
      rows.every(
        (row) => occurrences(row.clicks) && occurrences(row.impressions),
      ),
    )
    url = rows
      .map((row) => row.keys[0])
      .find((v) => v.startsWith('https://') && !/[?#]/.test(v))
    return {
      ...summary(r, rows, rows.length ? 'ok' : 'incomplete'),
      rowLimitReached: rows.length === maxRows,
    }
  })
  await check('index.inspect', async () => {
    if (!url) return { status: 'incomplete', reason: 'no-page' }
    const r = await read('index.inspect', { site, urls: [url], maxUrls: 1 })
    assert.equal(r.data.results.length, 1)
    assert.ok(r.data.results[0].verdict)
    return summary(r, r.data.results, 'ok')
  })
  await check('search.overview', async () => {
    const r = await read('search.overview', { site, ...dates, maxRows })
    const { daysObserved, totals, topPages } = r.data
    if (
      daysObserved.current !== 7 ||
      daysObserved.previous !== 7 ||
      !totals.change
    ) {
      assert.equal(totals.change, null)
      return summary(r, topPages, 'incomplete')
    }
    assert.equal(
      totals.change.clicks,
      totals.current.clicks - totals.previous.clicks,
    )
    return summary(r, topPages, topPages.length ? 'ok' : 'incomplete')
  })
  await check('search.decay', async () => {
    const r = await read('search.decay', { site, ...dates, maxRows })
    const { rows } = r.data
    assert.ok(rows.every((x) => x.before.clicks > x.after.clicks))
    return summary(
      r,
      rows,
      r.coverage.status === 'unavailable'
        ? 'incomplete'
        : rows.length
          ? 'ok'
          : 'empty',
    )
  })
  await check('google.analytics', async () => {
    const r = await read('google.analytics', { property, ...dates, maxRows })
    const { rows, totalRows, metadata } = r.data
    assert.ok(
      rows.every(
        (row) =>
          row.metricValues.length === 3 &&
          row.metricValues.every((m) => amount(Number(m.value))),
      ),
    )
    return summary(
      r,
      rows,
      !rows.length || limited(metadata) || totalRows !== rows.length
        ? 'incomplete'
        : 'ok',
    )
  })
  await check('search.ai-referrals', async () => {
    const r = await read('search.ai-referrals', { property, ...dates, maxRows })
    const { byAssistant } = r.data
    if (byAssistant.some((x) => x.sessions === null))
      return summary(r, byAssistant, 'incomplete')
    assert.ok(byAssistant.every((x) => amount(x.sessions)))
    return summary(
      r,
      byAssistant,
      r.coverage.status === 'unavailable' ||
        (byAssistant.length && coverageGaps(r.coverage).length)
        ? 'incomplete'
        : byAssistant.length
          ? 'ok'
          : 'empty',
    )
  })
  let discovery
  const conversion = async (params) => {
    const r = await read('analytics.conversions', {
      property,
      ...dates,
      ...params,
    })
    const d = r.data
    assert.equal(d.property, property)
    assert.equal(d.remembered, false)
    assert.equal(d.startDate, dates.startDate)
    assert.equal(d.endDate, dates.endDate)
    return r
  }
  await check('analytics.conversions.discovery', async () => {
    const r = await conversion({ discovery: true })
    const { events } = r.data
    assert.equal(r.data.mode, 'discovery')
    assert.equal(r.data.eventName, null)
    assert.equal(new Set(events.map((e) => e.name)).size, events.length)
    assert.ok(
      events.every(
        (e, i) =>
          occurrences(e.count) &&
          (e.keyEvents === null || amount(e.keyEvents)) &&
          (!i || e.count <= events[i - 1].count),
      ),
    )
    discovery = r.data
    const partial =
      incomplete(discovery, events) || events.some((e) => e.keyEvents === null)
    return summary(r, events, partial ? 'incomplete' : 'ok')
  })
  await check('analytics.conversions.selected', async () => {
    if (!eventName) return { status: 'skipped', reason: 'choose-event' }
    const r = await conversion({ eventName })
    const d = r.data
    assert.equal(d.mode, 'performance')
    assert.equal(d.eventName, eventName)
    assert.equal(d.selectionSource, 'input')
    const rows = d.rows
    const selected = discovery?.events.find((e) => e.name === eventName)
    if (!rows.length) {
      assert.equal(d.observed, false)
      assert.equal(d.totals.count, null)
      assert.equal(d.totals.keyEvents, null)
      return { ...summary(r, rows, 'incomplete'), reason: 'no-observation' }
    }
    validateTotals(rows, d.totals)
    validateTotals(d.byChannel, d.totals)
    const partial = (reason) => ({ ...summary(r, rows, 'incomplete'), reason })
    if (!selected) return partial('missing-choice')
    const withKeys = d.totals.keyEvents !== null && selected.keyEvents !== null
    const exact = await exactEvent(
      property,
      eventName,
      dates,
      ctx.google,
      withKeys,
    )
    if (
      incomplete(discovery, discovery.events) ||
      incomplete(d, rows) ||
      !exact
    )
      return partial('coverage')
    if (
      selected.count !== exact.eventCount ||
      d.totals.count !== exact.eventCount
    )
      return { ...summary(r, rows, 'failed'), reason: 'event-count' }
    if (!withKeys) return partial('key-events-unavailable')
    if (
      !sameMetric(selected.keyEvents, exact.keyEvents) ||
      !sameMetric(d.totals.keyEvents, exact.keyEvents)
    )
      return { ...summary(r, rows, 'failed'), reason: 'key-events' }
    if (!selected.count) return partial('zero-occurrences')
    return { ...summary(r, rows, 'ok'), positiveKeyEvents: exact.keyEvents > 0 }
  })
  return {
    checks,
    exitCode: checks.some((x) => x.status === 'failed')
      ? 1
      : checks.some((x) => x.status === 'incomplete')
        ? 2
        : 0,
  }
}

async function main() {
  const {
    GSC_SITE: site,
    GA4_PROPERTY_ID: property,
    GWG_TEST_EVENT: eventName,
  } = process.env
  if (!site || !property) {
    console.error(
      'Set GSC_SITE and GA4_PROPERTY_ID before running the live checks.',
    )
    return 1
  }
  if (process.env.GA4_SA_JSON)
    process.env.GOOGLE_APPLICATION_CREDENTIALS ??= process.env.GA4_SA_JSON
  const dir = await mkdtemp(join(tmpdir(), 'gwg-live-google-'))
  try {
    const store = new LocalStore(dir)
    const result = await verifyGoogle(
      { site, property, eventName },
      { store, google: { store } },
    )
    for (const check of result.checks) console.log(JSON.stringify(check))
    return result.exitCode
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
if (import.meta.main) {
  try {
    process.exitCode = await main()
  } catch {
    console.error(
      'Read-only verification could not complete. Check the local build and temporary storage.',
    )
    process.exitCode = 1
  }
}
