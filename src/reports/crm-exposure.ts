/** Each point pools one host and path within one period. No URL parameters,
 * contact IDs or participant-level records belong in this evidence. */
export type SearchPoint = {
  clicks: number
  impressions: number
  position: number
  variants: number
}
export type PipelineComparison = {
  current: SearchPoint | null
  previous: SearchPoint | null
  status: 'excluded' | 'exposed' | 'clear'
  reason: string
  observedPipeline: number | null
}

export function comparePipeline(
  current: SearchPoint | null,
  previous: SearchPoint | null,
  qualifiedOpenPipeline: number | null,
  blocked?: string,
): PipelineComparison {
  const skip = (reason: string): PipelineComparison => ({
    current,
    previous,
    status: 'excluded',
    reason,
    observedPipeline: null,
  })
  if (blocked) return skip(blocked)
  if (!current)
    return skip(
      'Check current clicks, impressions and position for this landing page.',
    )
  if (!previous)
    return skip(
      'Check prior clicks, impressions and position for this landing page.',
    )
  if (
    qualifiedOpenPipeline === null ||
    qualifiedOpenPipeline < 0 ||
    !Number.isSafeInteger(Math.round(qualifiedOpenPipeline * 100))
  )
    return skip(
      'Check qualification, deal status, amount, currency and association coverage.',
    )
  const fewer = current.clicks < previous.clicks
  const worse = current.position > previous.position
  if (!fewer || !worse || !qualifiedOpenPipeline)
    return {
      current,
      previous,
      status: 'clear',
      observedPipeline: 0,
      reason: !fewer
        ? 'Clicks held or grew. Check query mix before acting on a position change.'
        : !worse
          ? 'Average position held or improved. Check demand, impressions and click-through rate.'
          : 'Both search signals declined but this page has no positive qualified open credit.',
    }
  return {
    current,
    previous,
    status: 'exposed',
    observedPipeline: qualifiedOpenPipeline,
    reason:
      'Clicks fell and average position worsened. Check query and device mix, then inspect changes to the landing page.',
  }
}
type Row = {
  host: string | null
  path: string
  comparison?: PipelineComparison
}
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
/** Count once per landing, before truncating the output. Credit has already
 * been assigned once per deal across all channels in the contact cohort. */
export function summarizeExposure(rows: Row[], limit: number) {
  let organicPages = 0,
    comparedPages = 0,
    cents = 0
  const excluded: Record<string, number> = {}
  const exposure = []
  for (const { host, path, comparison: c } of rows) {
    if (!c) continue
    organicPages++
    if (
      c.status === 'excluded' ||
      !c.current ||
      !c.previous ||
      c.observedPipeline === null
    ) {
      excluded[c.reason] = (excluded[c.reason] ?? 0) + 1
      continue
    }
    comparedPages++
    if (c.status !== 'exposed') continue
    cents += Math.round(c.observedPipeline * 100)
    exposure.push({
      host,
      path,
      previousPosition: c.previous.position,
      position: c.current.position,
      previousClicks: c.previous.clicks,
      clicks: c.current.clicks,
      qualifiedOpenPipeline: c.observedPipeline,
    })
  }
  exposure.sort(
    (a, b) =>
      b.qualifiedOpenPipeline - a.qualifiedOpenPipeline ||
      order(a.host ?? '', b.host ?? '') ||
      order(a.path, b.path),
  )
  const safe = Number.isSafeInteger(cents)
  return {
    rankingExposure: exposure.slice(0, limit),
    rankingExposureTotal: exposure.length,
    exposureReview: {
      status: !comparedPages
        ? 'unavailable'
        : comparedPages < organicPages || !safe
          ? 'partial'
          : 'complete',
      organicPages,
      comparedPages,
      exposedPages: exposure.length,
      observedPipeline: comparedPages && safe ? cents / 100 : null,
      excluded,
      interpretation: !safe
        ? 'The combined amount exceeds safe precision. Review individual page amounts.'
        : !comparedPages
          ? 'No eligible pair of periods. Review the missing CRM or search evidence before making a decision.'
          : 'Sum of credited qualified organic open deals on declining pages among comparable landings only. Each deal receives one credit. No revenue loss or causal effect is estimated.',
    },
  }
}

// Shared CSV columns for an existing JSON decision or a direct CSV request.
export function comparisonColumns(value: unknown) {
  const field = (v: unknown, k: string): unknown =>
    v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined
  const current = field(value, 'current')
  const previous = field(value, 'previous')
  return {
    exposureStatus: field(value, 'status'),
    exposureReason: field(value, 'reason'),
    previousClicks: field(previous, 'clicks'),
    currentClicks: field(current, 'clicks'),
    previousImpressions: field(previous, 'impressions'),
    currentImpressions: field(current, 'impressions'),
    previousPosition: field(previous, 'position'),
    currentPosition: field(current, 'position'),
  }
}
