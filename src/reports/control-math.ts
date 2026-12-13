import type { Verdict } from './outcomes-analysis.js'

function round(n: number, digits: number) {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

export const NOISE_GUARD = {
  minImpressions: 100,
  minClicks: 20,
  thresholdPct: 15,
}
type T = { clicks: number; impressions: number }
export function verdict(
  before: T,
  after: T,
  guard: {
    minImpressions: number
    minClicks: number
    thresholdPct: number
  } = NOISE_GUARD,
) {
  if (
    Math.min(before.impressions, after.impressions) < guard.minImpressions ||
    [before.clicks, after.clicks, before.impressions, after.impressions].some(
      (v) => !Number.isFinite(v) || v < 0,
    )
  )
    return {
      metric: 'impressions' as const,
      changePct: null,
      verdict: 'not enough data' as Verdict,
    }
  const metric: 'clicks' | 'impressions' =
    Math.max(before.clicks, after.clicks) >= guard.minClicks
      ? 'clicks'
      : 'impressions'
  const b = before[metric],
    a = after[metric]
  if (b === 0)
    return { metric, changePct: null, verdict: 'not enough data' as Verdict }
  const changePct = round(((a - b) / b) * 100, 1)
  const v: Verdict =
    changePct >= guard.thresholdPct
      ? 'improved'
      : changePct <= -guard.thresholdPct
        ? 'worse'
        : 'no clear change'
  return { metric, changePct, verdict: v }
}

/** Compare pooled GSC counts from two independently selected page groups.
 * Callers must match all URLs and check scope, dates and coverage first. */
export function comparePageGroups(
  before: T,
  after: T,
  controlBefore: T,
  controlAfter: T,
  guard = NOISE_GUARD,
) {
  const { metric, changePct } = verdict(before, after, guard)
  const unknown = (note: string) => ({
    status: 'unavailable' as const,
    metric,
    changePct,
    controlChangePct: null,
    differencePts: null,
    verdict: 'not enough data' as const,
    note,
  })
  if (
    [before, after, controlBefore, controlAfter].some((t) =>
      [t.clicks, t.impressions].some(
        (n) => !Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER,
      ),
    ) ||
    ![guard.minClicks, guard.minImpressions, guard.thresholdPct].every(
      (n) => Number.isFinite(n) && n > 0,
    )
  )
    return {
      ...unknown('Use nonnegative numeric counts and positive thresholds.'),
      changePct: null,
    }
  if (
    changePct === null ||
    Math.min(controlBefore.impressions, controlAfter.impressions) <
      guard.minImpressions ||
    (metric === 'clicks' &&
      Math.max(controlBefore.clicks, controlAfter.clicks) < guard.minClicks) ||
    !controlBefore[metric]
  )
    return unknown(
      'Not enough data for the same metric in both groups. Check the thresholds and nonzero baselines.',
    )
  const controlChangePct = round(
    ((controlAfter[metric] - controlBefore[metric]) / controlBefore[metric]) *
      100,
    1,
  )
  const differencePts = round(changePct - controlChangePct, 1)
  if (!Number.isFinite(differencePts))
    return unknown('Check both baselines before comparing changes.')
  const direction: Verdict =
    differencePts >= guard.thresholdPct
      ? 'improved'
      : differencePts <= -guard.thresholdPct
        ? 'worse'
        : 'no clear change'
  return {
    status: 'available' as const,
    metric,
    changePct,
    controlChangePct,
    differencePts,
    verdict: direction,
    note: 'Affected change minus pooled control change in percentage points. The comparison assumes unchanged controls. Other edits, seasonality or search changes could explain the difference.',
  }
}
