import { type Finding, GwgError, integer } from '../model.js'
import { finding, median, pct } from './search-lib.js'
import { daysBetween, pctChange, round } from './shared.js'

/* Pure analysis shared by API and export callers. No Google fetches here. */
type Sum = { clicks: number; impressions: number }
export type PageMetrics = Sum & { page: string }
export type DayMetrics = Sum & { date: string }
type Period = {
  startDate: string
  endDate: string
  site?: string
  searchType?: string
  filters?: string
}
export type AiFeaturesInput = {
  ai: PageMetrics[]
  previousAi?: PageMetrics[] | null
  overall?: PageMetrics[] | null
  daily?: DayMetrics[] | null
  minImpressions?: number
  limit?: number
  /** Include all observed AI page rows, independent of ranked table limits. */
  exportPages?: boolean
  /** Supplying metadata requires matching comparison windows. Legacy CSV callers can explicitly inspect warnings when no ranges are available. */
  periods?: {
    current: Period
    previous?: Period | null
    overall?: Period | null
  }
  /** A row cap can remove URLs from a total while leaving matched page rows useful. */
  capped?: { ai?: boolean; previousAi?: boolean; overall?: boolean }
}

function validDay(value: string) {
  return (
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  )
}
function validPeriod(w: Period | undefined | null): w is Period {
  return (
    !!w &&
    validDay(w.startDate) &&
    validDay(w.endDate) &&
    w.startDate <= w.endDate
  )
}
function matches(
  current: Period,
  other: Period | undefined | null,
  previous: boolean,
) {
  if (!validPeriod(other)) return false
  if (
    current.site !== other.site ||
    current.filters !== other.filters ||
    (current.searchType ?? 'web') !== (other.searchType ?? 'web')
  )
    return false
  return previous
    ? other.endDate < current.startDate &&
        daysBetween(current.startDate, current.endDate) ===
          daysBetween(other.startDate, other.endDate)
    : current.startDate === other.startDate && current.endDate === other.endDate
}

function add(target: Sum, row: Sum) {
  if (
    !Number.isSafeInteger(row.clicks) ||
    !Number.isSafeInteger(row.impressions) ||
    row.clicks < 0 ||
    row.impressions < 0 ||
    !Number.isSafeInteger(target.clicks + row.clicks) ||
    !Number.isSafeInteger(target.impressions + row.impressions)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use nonnegative whole click and impression counts. Preserve missing data separately from observed zero.',
    )
  target.clicks += row.clicks
  target.impressions += row.impressions
}

function byPage(rows: PageMetrics[] | null | undefined) {
  const map = new Map<string, Sum>()
  for (const row of rows ?? []) {
    if (typeof row.page !== 'string' || !row.page.trim())
      throw new GwgError('INVALID_INPUT', 'Each row needs a page URL.')
    const current = map.get(row.page) ?? { clicks: 0, impressions: 0 }
    add(current, row)
    map.set(row.page, current)
  }
  return map
}
function rate(value: number) {
  // Preserve very small observed rates instead of rounding them down to zero.
  return round(value, 4) || value
}
function metrics(v: Sum) {
  return {
    clicks: v.clicks,
    impressions: v.impressions,
    ctr: v.impressions ? rate(v.clicks / v.impressions) : null,
  }
}
function total(rows: Map<string, Sum>) {
  const sum = { clicks: 0, impressions: 0 }
  for (const value of rows.values()) add(sum, value)
  return metrics(sum)
}
function share(value: number, denominator: number | undefined) {
  return denominator && value <= denominator ? rate(value / denominator) : null
}

/** Validate requested secondary sources independently of the primary page report. */
export function validateAiPages(rows: PageMetrics[]) {
  total(byPage(rows))
}

export function aiSeries(rows: DayMetrics[], period?: Period) {
  const dates = new Map<string, Sum>()
  for (const row of rows) {
    if (
      !validDay(row.date) ||
      (period && (row.date < period.startDate || row.date > period.endDate))
    )
      throw new GwgError(
        'INVALID_DATE',
        'Daily rows require real dates within the current reporting period.',
      )
    if (dates.has(row.date))
      throw new GwgError(
        'INVALID_INPUT',
        'Daily rows must have distinct dates.',
      )
    const sum = { clicks: 0, impressions: 0 }
    add(sum, row)
    dates.set(row.date, sum)
  }
  return [...dates]
    .map(([date, d]) => ({ date, ...metrics(d) }))
    .sort((a, b) => a.date.localeCompare(b.date))
}

export function analyzeAiFeatures(input: AiFeaturesInput) {
  const min = integer(input.minImpressions, 50, 1_000_000_000, 'minImpressions')
  const limit = integer(input.limit, 25, 1000, 'limit')
  const warnings: string[] = []
  const periods = input.periods
  if (periods && !validPeriod(periods.current))
    throw new GwgError(
      'INVALID_DATE',
      'Provide valid start and end dates for the current period.',
    )
  if (periods && (periods.current.searchType ?? 'web') !== 'web')
    throw new GwgError('INVALID_INPUT', 'Use Web Search rows for this report.')
  const daily = aiSeries(input.daily ?? [], periods?.current)
  const missingDays =
    periods && input.daily
      ? daysBetween(periods.current.startDate, periods.current.endDate) -
        daily.length
      : null
  if (missingDays)
    warnings.push(
      `${missingDays} dates have no daily AI row. No zero values were inserted. Aggregate period changes were withheld.`,
    )
  const now = byPage(input.ai)
  const before = byPage(input.previousAi)
  const all = byPage(input.overall)
  if (!now.size)
    warnings.push('No current AI page rows. Counts and CTR are unavailable.')
  if (input.previousAi && !before.size)
    warnings.push('No previous AI page rows. Period changes are unknown.')
  if (input.overall && !all.size)
    warnings.push('No overall Web page rows. AI shares are unknown.')
  if (!periods && (before.size || all.size))
    warnings.push(
      'Export dates and filters were not verified. Confirm the same property, scope and filters, equal non-overlapping comparison windows and matching Web dates before interpreting changes or shares.',
    )
  const compare =
    !!before.size &&
    (!periods || matches(periods.current, periods.previous, true))
  const denominator =
    !!all.size && (!periods || matches(periods.current, periods.overall, false))
  if (before.size && !compare)
    warnings.push(
      'Prior window missing, overlapping, unequal in duration or different in scope. No declines or period changes calculated.',
    )
  if (all.size && !denominator)
    warnings.push(
      'Web window missing or different dates or scope. No AI shares calculated.',
    )
  const previousOnly = compare
    ? [...before.keys()].filter((page) => !now.has(page)).length
    : null
  const currentOnly = compare
    ? [...now.keys()].filter((page) => !before.has(page)).length
    : null
  if (previousOnly || currentOnly)
    warnings.push(
      'The AI page sets differ. Comparing matched URLs only. Aggregate changes are withheld.',
    )
  const countMissingWeb = denominator
    ? [...now.keys()].filter((page) => !all.has(page)).length
    : null
  if (countMissingWeb)
    warnings.push(
      'Some AI URLs have no matching Web row. Aggregate shares are withheld.',
    )
  const invalid = (key: keyof Sum) =>
    denominator &&
    [...now.entries()].some(([page, value]) => {
      const web = all.get(page)
      return !!web && value[key] > web[key]
    })
  const badClicks = invalid('clicks'),
    badImpressions = invalid('impressions')
  if (badClicks || badImpressions)
    warnings.push(
      'AI counts exceed corresponding Web counts. Check dates, filters, duplicate rows and report scope. Affected shares were withheld.',
    )
  const capped = input.capped ?? {}
  if (capped.ai || capped.previousAi || capped.overall)
    warnings.push(
      'A row cap was reached. Affected aggregate comparisons are withheld. Tables and medians describe the supplied rows only.',
    )
  const canCompare =
    compare &&
    now.size > 0 &&
    !previousOnly &&
    !currentOnly &&
    !missingDays &&
    !capped.ai &&
    !capped.previousAi
  const canShare =
    denominator &&
    now.size > 0 &&
    !countMissingWeb &&
    !capped.ai &&
    !capped.overall
  const aiTotal = total(now)
  const aiPrevious = before.size ? total(before) : null
  const overallTotal = all.size ? total(all) : null

  // Keep a like-for-like subset separate from whole-list trends. Match
  // before limiting the displayed tables and never create rows for absences.
  const commonNow = { clicks: 0, impressions: 0 }
  const commonBefore = { clicks: 0, impressions: 0 }
  let commonPages = 0
  if (
    compare &&
    !missingDays &&
    !capped.ai &&
    !capped.previousAi &&
    input.daily !== null
  ) {
    for (const [url, current] of now) {
      const previous = before.get(url)
      if (!previous) continue
      add(commonNow, current)
      add(commonBefore, previous)
      commonPages++
    }
  }
  const matchedPages =
    commonPages && aiPrevious
      ? {
          pages: commonPages,
          previous: metrics(commonBefore),
          current: metrics(commonNow),
          clicksChangePct: pctChange(commonBefore.clicks, commonNow.clicks),
          impressionsChangePct: pctChange(
            commonBefore.impressions,
            commonNow.impressions,
          ),
          previousImpressionShare: share(
            commonBefore.impressions,
            aiPrevious.impressions,
          ),
          currentImpressionShare: share(
            commonNow.impressions,
            aiTotal.impressions,
          ),
          scope:
            'Exact URLs observed in both supplied AI page lists. Omits pages seen in only one window. This selection can bias the result.',
        }
      : null
  const pages = [...now.entries()].map(([page, v]) => {
    const ai = metrics(v)
    const web = denominator ? all.get(page) : undefined
    const prev = compare ? before.get(page) : undefined
    return {
      page,
      ai,
      overall: web ?? null,
      aiShareOfImpressions: share(ai.impressions, web?.impressions),
      previousAi: prev ? metrics(prev) : null,
      aiClicksChangePct: prev ? pctChange(prev.clicks, ai.clicks) : null,
      aiImpressionsChangePct: prev
        ? pctChange(prev.impressions, ai.impressions)
        : null,
    }
  })
  // Use the underlying counts, not rounded display values, for the cutoffs.
  const judged = pages.filter((r) => r.ai.impressions >= min)
  const medianCtr = median(judged.map((r) => r.ai.clicks / r.ai.impressions))
  const rare = medianCtr
    ? judged
        .filter((r) => r.ai.clicks / r.ai.impressions < medianCtr / 2)
        .map((r) => ({
          ...r,
          missedClicks: Math.round(r.ai.impressions * medianCtr - r.ai.clicks),
        }))
        .sort(
          (a, b) =>
            b.missedClicks - a.missedClicks || a.page.localeCompare(b.page),
        )
    : []
  const falling = pages
    .flatMap((r) => {
      const prev = r.previousAi
      if (!prev || prev.impressions < min) return []
      const clicksLost = prev.clicks - r.ai.clicks,
        impressionsLost = prev.impressions - r.ai.impressions
      if (
        !(clicksLost >= 5 && clicksLost / prev.clicks >= 0.3) &&
        impressionsLost / prev.impressions < 0.3
      )
        return []
      return [
        {
          page: r.page,
          ai: r.ai,
          previousAi: prev,
          clicksLost,
          impressionsLost,
          aiClicksChangePct: r.aiClicksChangePct,
          aiImpressionsChangePct: r.aiImpressionsChangePct,
        },
      ]
    })
    .sort(
      (a, b) =>
        b.impressionsLost - a.impressionsLost ||
        b.clicksLost - a.clicksLost ||
        a.page.localeCompare(b.page),
    )

  const shownNotClicked = rare.slice(0, limit)
  const declining = falling.slice(0, limit)
  const findings: Finding[] = [
    ...shownNotClicked
      .slice(0, 15)
      .map((r) =>
        finding(
          'ai-shown-not-clicked',
          r.page,
          `Shown in AI features ${r.ai.impressions} times. CTR ${pct(r.ai.clicks / r.ai.impressions)} fell below half the median for eligible supplied pages (${pct(medianCtr)}).`,
          'Review the page against a current answer and its evidence. The median comparison is a hypothetical scenario.',
        ),
      ),
    ...declining
      .slice(0, 15)
      .map((r) =>
        finding(
          'ai-traffic-declining',
          r.page,
          `AI impressions ${r.previousAi.impressions} to ${r.ai.impressions} and AI clicks ${r.previousAi.clicks} to ${r.ai.clicks} versus the previous period.`,
          'Compare the same page in overall Web results, verify reporting coverage and check the release log before inferring a cause.',
        ),
      ),
  ]
  const ranked = pages.sort(
    (a, b) =>
      b.ai.clicks - a.ai.clicks ||
      b.ai.impressions - a.ai.impressions ||
      a.page.localeCompare(b.page),
  )
  const exportRows = () => {
    const current = new Map(
      ranked.map((row, i) => [row.page, { row, rank: i + 1 }]),
    )
    const shown = new Map(rare.map((row, i) => [row.page, i + 1]))
    const decliningPages = new Map(falling.map((row, i) => [row.page, i + 1]))
    const urls = new Set(current.keys())
    if (compare) for (const page of before.keys()) urls.add(page)
    return [...urls].sort().map((page) => {
      const entry = current.get(page)
      const ai = entry?.row.ai
      const prior = compare ? before.get(page) : undefined
      const shownRank = shown.get(page) ?? null
      const declineRank = decliningPages.get(page) ?? null
      return {
        page,
        aiClicks: ai?.clicks ?? null,
        aiImpressions: ai?.impressions ?? null,
        aiCtr: ai?.impressions ? ai.ctr : null,
        aiShareOfImpressions: entry?.row.aiShareOfImpressions ?? null,
        previousAiClicks: prior?.clicks ?? null,
        previousAiImpressions: prior?.impressions ?? null,
        flag: [
          shownRank ? 'shown-not-clicked' : '',
          declineRank ? 'declining' : '',
        ]
          .filter(Boolean)
          .join('|'),
        periodStatus: !compare
          ? 'current'
          : !ai
            ? 'previous-only'
            : prior
              ? 'matched'
              : 'current-only',
        clickRank: entry?.rank ?? null,
        shownRank,
        declineRank,
      }
    })
  }
  return {
    ...(input.exportPages ? { pageEvidence: exportRows() } : {}),
    warnings,
    coverageDetails: {
      aiPages: now.size,
      previousPages: input.previousAi ? before.size : null,
      webPages: input.overall ? all.size : null,
      missingWeb: countMissingWeb,
      missingDays,
      eligiblePages: judged.length,
      listed: {
        topPages: pages.length,
        shownNotClicked: rare.length,
        declining: falling.length,
      },
      limit,
      periods: periods ?? null,
      capped: {
        ai: !!capped.ai,
        previousAi: !!capped.previousAi,
        overall: !!capped.overall,
      },
    },
    unmatched: { previousOnly, currentOnly },
    matchedPages,
    totals: {
      ai: now.size ? aiTotal : { clicks: null, impressions: null, ctr: null },
      previousAi: aiPrevious,
      aiClicksChangePct:
        canCompare && aiPrevious
          ? pctChange(aiPrevious.clicks, aiTotal.clicks)
          : null,
      aiImpressionsChangePct:
        canCompare && aiPrevious
          ? pctChange(aiPrevious.impressions, aiTotal.impressions)
          : null,
      overall: overallTotal,
      aiShareOfImpressions:
        canShare && !badImpressions
          ? share(aiTotal.impressions, overallTotal?.impressions)
          : null,
      aiShareOfClicks:
        canShare && !badClicks
          ? share(aiTotal.clicks, overallTotal?.clicks)
          : null,
    },
    medianPageAiCtr: judged.length ? rate(medianCtr) : null,
    minImpressions: min,
    topPages: ranked.slice(0, limit),
    shownNotClicked,
    declining,
    daily,
    findings,
    medianIsZero: judged.length > 0 && !medianCtr,
  }
}
