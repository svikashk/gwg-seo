// Opt-in read only. This exercises discovery and an explicit event filter.
// All processing is temporary. Never save the event as a business conversion.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore, runReport } from '../dist/index.js'

const property = process.env.GA4_PROPERTY_ID
if (!property)
  throw Error('Set GA4_PROPERTY_ID for an authorized test property.')
if (process.env.GA4_SA_JSON)
  process.env.GOOGLE_APPLICATION_CREDENTIALS ??= process.env.GA4_SA_JSON
const dir = await mkdtemp(join(tmpdir(), 'gwg-event-read-'))
const store = new LocalStore(dir)
const ctx = { store, google: { store } }
try {
  const id = 'analytics.conversions'
  const discovery = await runReport(id, { property, discovery: true }, ctx)
  assert.equal(discovery.data.mode, 'discovery')
  const { events } = discovery.data
  console.log({
    mode: 'discovery',
    choices: events.length,
    positiveKeyEventCounts: events.filter((e) => e.keyEvents > 0).length,
    truncated: discovery.data.truncated,
  })
  const eventName = process.env.GWG_TEST_EVENT || 'page_view'
  const selected = events.find((e) => e.name === eventName)
  if (!selected)
    throw Error('The test event was absent. Check an authorized test property.')
  const { data, coverage } = await runReport(id, { property, eventName }, ctx)
  assert.equal(data.eventName, eventName)
  assert.equal(data.remembered, false)
  assert.equal(data.mode, 'performance')
  assert.ok(data.observed)
  assert.equal(
    data.byChannel.reduce((sum, r) => sum + r.count, 0),
    data.totals.count,
  )
  console.log({
    mode: data.mode,
    coverage: coverage.status,
    observed: data.observed,
    rows: data.rows.length,
    channelGroups: data.byChannel.length,
    truncated: data.truncated,
    sampled: data.sampled,
    thresholded: data.thresholded,
    groupedOther: data.groupedOther,
    matchedDiscoveryTotal: data.totals.count === selected.count,
  })
} catch (e) {
  console.error('Read-only conversion check failed', e.code ?? 'CHECK_FAILED')
  process.exitCode = 1
} finally {
  await rm(dir, { recursive: true, force: true })
}
