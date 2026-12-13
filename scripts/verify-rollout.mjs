// Opt-in read-only check. Keep property names, URLs and raw responses in memory.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { LocalStore, runReport } from '../dist/index.js'

export async function verifyRollout(
  { site, updateDate, updateEndDate, days = 7, comparisonEvents },
  ctx,
) {
  if (!site || !updateDate || !updateEndDate)
    throw Error('A site and both inclusive rollout dates are required.')
  const params = { site, updateDate, updateEndDate, days, comparisonEvents }
  const { data: impact } = await runReport('search.update-impact', params, ctx)
  const { data: movement } = await runReport(
    'search.update-winners-losers',
    { ...params, maxRows: 1000 },
    ctx,
  )
  const result = {
    start: updateDate,
    end: updateEndDate,
    days,
    datesObserved: impact.daysObserved,
    dailyRows: impact.daily.length,
    shortened: impact.shortened,
    complete: impact.dailyComplete,
    deviceReads: impact.deviceReadAvailable,
    matchedDevices: impact.devices.length,
    matchedPages: movement.matchedPages,
    oneWindowOnly: movement.oneWindowOnlyCount,
    capped: movement.rowsAtLimit,
    comparablePages: movement.dailyComplete,
    checkedCalendar: impact.calendar.checked,
    overlaps: impact.calendar.overlaps.length,
    windowsAligned: isDeepStrictEqual(
      [impact.before, impact.after, impact.calendar, impact.missingDays],
      [
        movement.before,
        movement.after,
        movement.calendar,
        movement.missingDays,
      ],
    ),
    replay: null,
  }
  if (!impact.shortened && impact.daily.length) {
    const { data: saved } = await runReport(
      'search.update-impact',
      {
        ...params,
        dailySample: impact.daily.map(({ date, clicks, impressions }) => ({
          date,
          clicks,
          impressions,
        })),
      },
      {
        fetch: async () => {
          throw Error('Offline replay attempted network access.')
        },
      },
    )
    const comparable = impact.dailyComplete && saved.dailyComplete
    result.replay = {
      matchedEvidence: isDeepStrictEqual(
        impact.windowComparison,
        saved.windowComparison,
      ),
      matchedDelta: comparable
        ? isDeepStrictEqual(
            impact.windowComparison.delta,
            saved.windowComparison.delta,
          )
        : null,
      withheldDevices:
        !saved.devices.length &&
        !saved.deviceReadAvailable.before &&
        !saved.deviceReadAvailable.after,
      withheldPositions: saved.daily.every((point) => point.position === null),
    }
  }
  return result
}
if (import.meta.main) {
  const root = await mkdtemp(join(tmpdir(), 'gwg-rollout-'))
  try {
    const store = new LocalStore(root)
    const summary = await verifyRollout(
      {
        site: process.env.GSC_SITE,
        updateDate: process.env.GWG_UPDATE_START,
        updateEndDate: process.env.GWG_UPDATE_END,
      },
      { store, google: { store } },
    )
    console.log(JSON.stringify(summary, null, 2))
    if (
      !summary.windowsAligned ||
      !summary.replay?.matchedEvidence ||
      !summary.replay.matchedDelta ||
      !summary.replay.withheldDevices ||
      !summary.replay.withheldPositions
    )
      process.exitCode = 1
  } catch {
    console.error(
      'Unable to verify the comparison. Check the property, both dates, data availability and read access.',
    )
    process.exitCode = 1
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
