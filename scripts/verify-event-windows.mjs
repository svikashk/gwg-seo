/** Technical consistency check only. Never create an issue or select a business goal. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore, runReport } from '../dist/index.js'
import { fetchOrganicWindow } from '../dist/reports/conversion-checkpoints.js'
import { outcomeWindows } from '../dist/reports/outcomes-analysis.js'

export async function verifyEventWindows({ property, eventName }, ctx) {
  if (!eventName || !property) return { status: 'skipped' }
  const pivot = new Date((ctx.now ?? new Date()).getTime() - 12 * 86400000)
    .toISOString()
    .slice(0, 10)
  const dates = outcomeWindows(pivot, 7)
  const windows = []
  for (const [period, range] of Object.entries(dates)) {
    try {
      const { data: d } = await runReport(
        'analytics.conversions',
        { property, eventName, ...range },
        ctx,
      )
      if (
        !d.observed ||
        !d.rowCountKnown ||
        d.sampled ||
        d.thresholded ||
        d.truncated ||
        d.groupedOther ||
        d.rows.length !== d.totalRows
      ) {
        windows.push({ period, status: 'incomplete', reason: 'breakdown' })
        continue
      }
      const expected = new Map()
      for (const row of d.rows)
        if (row.channel === 'organic')
          expected.set(
            row.landingPage,
            (expected.get(row.landingPage) ?? 0) + row.count,
          )
      const result = await fetchOrganicWindow(
        range,
        { property, eventName },
        ctx,
      )
      if (!result.counts || !expected.size) {
        windows.push({
          period,
          status: result.retry ? 'failed' : 'incomplete',
          reason: expected.size ? 'organic-window' : 'no-organic-rows',
        })
        continue
      }
      const matches =
        expected.size === result.counts.size &&
        [...expected].every(([k, n]) => result.counts.get(k) === n)
      windows.push({
        period,
        status: matches ? 'ok' : 'failed',
        organicPaths: expected.size,
      })
    } catch {
      windows.push({ period, status: 'failed', reason: 'report' })
    }
  }
  return {
    status: windows.some((w) => w.status === 'failed')
      ? 'failed'
      : windows.every((w) => w.status === 'ok')
        ? 'ok'
        : 'incomplete',
    windows,
  }
}

if (import.meta.main) {
  const dir = await mkdtemp(join(tmpdir(), 'gwg-organic-window-'))
  try {
    const store = new LocalStore(dir)
    const result = await verifyEventWindows(
      {
        property: process.env.GA4_PROPERTY_ID,
        eventName: process.env.GWG_TEST_EVENT,
      },
      { store, google: { store } },
    )
    console.log(JSON.stringify(result))
    process.exitCode =
      result.status === 'ok' ? 0 : result.status === 'failed' ? 1 : 2
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
