import type { Finding } from '../model.js'
import { cmp, finding, pct } from './search-lib.js'
import { pctChange, ratio, round } from './shared.js'

/*
 * Pure analysis behind the Search Console breakdown reports (branded split,
 * search surfaces, search appearance, hourly). No network, file or credential
 * access, so the same functions can run on exported rows.
 */

export type KeyedMetrics = {
  key: string
  clicks: number
  impressions: number
  /** Null where Google reports no position (Discover, Google News). */
  position?: number | null
}
export type Metrics = {
  clicks: number
  impressions: number
  ctr: number
  position: number | null
}

/** Sum rows; position is impression-weighted, or null if any row lacks one. */
export function sumMetrics(rows: Omit<KeyedMetrics, 'key'>[]): Metrics {
  let clicks = 0
  let impressions = 0
  let weighted = 0
  let positioned = rows.length > 0
  for (const r of rows) {
    clicks += r.clicks
    impressions += r.impressions
    if (typeof r.position === 'number') weighted += r.position * r.impressions
    else positioned = false
  }
  return {
    clicks: round(clicks, 2),
    impressions: round(impressions, 2),
    ctr: round(ratio(clicks, impressions), 4),
    position:
      positioned && impressions ? round(weighted / impressions, 2) : null,
  }
}

/** Merge rows that share a key and sort by clicks, impressions, key. */
export function byKey(rows: KeyedMetrics[]) {
  const groups = new Map<string, KeyedMetrics[]>()
  for (const r of rows) {
    const list = groups.get(r.key)
    if (list) list.push(r)
    else groups.set(r.key, [r])
  }
  return new Map(
    [...groups]
      .map(([key, list]) => [key, sumMetrics(list)] as const)
      .sort(
        (a, b) =>
          b[1].clicks - a[1].clicks ||
          b[1].impressions - a[1].impressions ||
          cmp(a[0], b[0]),
      ),
  )
}

export function delta(before: Metrics | null, after: Metrics) {
  if (!before) return null
  return {
    clicks: round(after.clicks - before.clicks, 2),
    impressions: round(after.impressions - before.impressions, 2),
    clicksPct: pctChange(before.clicks, after.clicks),
    impressionsPct: pctChange(before.impressions, after.impressions),
  }
}

export const EMPTY_METRICS: Metrics = {
  clicks: 0,
  impressions: 0,
  ctr: 0,
  position: null,
}

/** Build a case-insensitive matcher from literal brand terms (spaces and hyphens optional). */
export function brandTermsRegex(terms: string[]) {
  const parts = terms
    .map((t) => t.trim().toLowerCase())
    .filter((t) => /[^\s-]/.test(t))
    .map((t) =>
      t
        .split(/[\s-]+/)
        .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[\\s-]*'),
    )
  return parts.length ? new RegExp(parts.join('|'), 'i') : null
}

type Classified = { branded: Metrics | null; nonBranded: Metrics | null }
export type BrandedSplitInput = {
  incompletePairs?: boolean
  site: string
  current: Classified
  previous: Classified | null
  nonBrandedQueries: {
    current: KeyedMetrics[]
    previous: KeyedMetrics[] | null
  }
  nonBrandedPages: { current: KeyedMetrics[]; previous: KeyedMetrics[] | null }
  allPages: { current: KeyedMetrics[]; previous: KeyedMetrics[] | null }
  limit?: number
}

export function analyzeBrandedSplit(input: BrandedSplitInput) {
  const limit = input.limit ?? 25
  const { current, previous } = input
  const share = ({ branded, nonBranded }: Classified) => {
    if (!branded || !nonBranded) return null
    const total = branded.clicks + nonBranded.clicks
    return total ? round(branded.clicks / total, 4) : null
  }
  const side = (k: 'branded' | 'nonBranded') => ({
    current: current[k],
    previous: previous?.[k] ?? null,
    change:
      !input.incompletePairs && current[k]
        ? delta(previous?.[k] ?? null, current[k])
        : null,
  })
  const totals = {
    branded: side('branded'),
    nonBranded: side('nonBranded'),
    brandedShareOfClicks: {
      current: share(current),
      previous: previous ? share(previous) : null,
    },
  }
  const ranked = (rows: {
    current: KeyedMetrics[]
    previous: KeyedMetrics[] | null
  }) => {
    const before = rows.previous ? byKey(rows.previous) : null
    return [...byKey(rows.current)].slice(0, limit).map(([key, m]) => ({
      key,
      ...m,
      previousClicks: before?.get(key)?.clicks ?? null,
      clicksChange:
        !input.incompletePairs && before?.has(key)
          ? round(m.clicks - (before.get(key)?.clicks ?? 0), 2)
          : null,
    }))
  }
  const topNonBrandedQueries = ranked(input.nonBrandedQueries).map(
    ({ key, ...rest }) => ({ query: key, ...rest }),
  )
  const topNonBrandedPages = ranked(input.nonBrandedPages).map(
    ({ key, ...rest }) => ({ page: key, ...rest }),
  )

  // Pages whose click growth comes mostly from non-branded queries.
  const nonBrandedGrowthPages: {
    page: string
    clicksChange: number
    nonBrandedClicksChange: number
    nonBrandedShareOfGrowth: number
  }[] = []
  if (
    !input.incompletePairs &&
    input.allPages.previous &&
    input.nonBrandedPages.previous
  ) {
    const allNow = byKey(input.allPages.current)
    const allBefore = byKey(input.allPages.previous)
    const nbNow = byKey(input.nonBrandedPages.current)
    const nbBefore = byKey(input.nonBrandedPages.previous)
    for (const page of new Set([...allNow.keys(), ...allBefore.keys()])) {
      if (
        !allNow.has(page) ||
        !allBefore.has(page) ||
        !nbNow.has(page) ||
        !nbBefore.has(page)
      )
        continue
      const growth =
        (allNow.get(page)?.clicks ?? 0) - (allBefore.get(page)?.clicks ?? 0)
      if (growth <= 0) continue
      const nb =
        (nbNow.get(page)?.clicks ?? 0) - (nbBefore.get(page)?.clicks ?? 0)
      const s = nb / growth
      if (s >= 0.5)
        nonBrandedGrowthPages.push({
          page,
          clicksChange: round(growth, 2),
          nonBrandedClicksChange: round(nb, 2),
          nonBrandedShareOfGrowth: round(Math.min(s, 1), 4),
        })
    }
    nonBrandedGrowthPages.sort(
      (a, b) =>
        b.nonBrandedClicksChange - a.nonBrandedClicksChange ||
        cmp(a.page, b.page),
    )
    nonBrandedGrowthPages.splice(limit)
  }

  const findings: Finding[] = []
  const nb = totals.nonBranded.change
  const b = totals.branded.change
  if (
    previous?.branded &&
    previous.nonBranded &&
    current.branded &&
    current.nonBranded &&
    nb &&
    previous.nonBranded.clicks >= 20 &&
    nb.clicksPct !== null &&
    nb.clicksPct <= -20 &&
    b?.clicksPct != null &&
    Math.abs(b.clicksPct) <= 10 &&
    current.nonBranded.impressions > 0
  )
    findings.push(
      finding(
        'non-branded-decline',
        input.site,
        `Non-branded clicks fell ${Math.abs(nb.clicksPct)}% (${previous.nonBranded.clicks} to ${current.nonBranded.clicks}) while branded clicks held steady (${b?.clicksPct ?? 0}%). Inspect the queries and page mix before inferring a change in demand.`,
        'In Search Console Performance, add the Query filter for non-branded queries, compare the two date ranges, then sort the Pages tab by click difference to find the pages and queries that lost non-branded clicks.',
      ),
    )
  const totalClicks =
    (current.branded?.clicks ?? 0) + (current.nonBranded?.clicks ?? 0)
  if (
    totalClicks >= 50 &&
    totals.brandedShareOfClicks.current !== null &&
    totals.brandedShareOfClicks.current >= 0.8
  )
    findings.push(
      finding(
        'brand-dependent-clicks',
        input.site,
        `${pct(totals.brandedShareOfClicks.current)} of classified clicks came from branded queries. The share describes the query mix. Prior awareness remains unknown.`,
        'In Search Console Performance, apply the branded query filter and then the non-branded one for the same dates; check which non-branded queries earn impressions without clicks and whether pages exist for them.',
      ),
    )
  return {
    totals,
    topNonBrandedQueries,
    topNonBrandedPages,
    nonBrandedGrowthPages,
    findings: input.incompletePairs ? [] : findings,
  }
}

export type HourInput = { hour: string; clicks: number; impressions: number }
// Accept whole clock hours only. Date.parse normalizes impossible dates and
// 24:00 into the next day, which could silently replace missing observations.
const HOUR_KEY =
  /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3])(?::00(?::00(?:\.0+)?)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/

/**
 * Hourly profile and latest 24 hours versus the same hours a week earlier.
 * Hour keys are Google's local timestamps (e.g. 2026-12-01T13:00:00-08:00);
 * the clock time is compared as written, ignoring the offset.
 */
export function analyzeHourly(rows: HourInput[], site = '') {
  const candidates = rows
    .map((r) => {
      const m = HOUR_KEY.exec(r.hour)
      if (!m) return null
      const t = Date.parse(`${m[1]}T${m[2]}:00:00Z`)
      if (
        !Number.isFinite(t) ||
        new Date(t).toISOString().slice(0, 10) !== m[1]
      )
        return null
      return { ...r, date: m[1] as string, hh: Number(m[2]), t }
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => a.t - b.t)
  const skipped = rows.length - candidates.length
  // The same clock label can represent two different instants at a daylight
  // saving transition, or a duplicate row. Neither is comparable by clock.
  const seen = new Set<number>()
  const repeated = new Set<number>()
  for (const r of candidates) {
    if (seen.has(r.t)) repeated.add(r.t)
    seen.add(r.t)
  }
  const parsed = candidates.filter((r) => !repeated.has(r.t))
  const profile = Array.from({ length: 24 }, (_, hh) => {
    const list = parsed.filter((r) => r.hh === hh)
    const clicks = list.reduce((s, r) => s + r.clicks, 0)
    const impressions = list.reduce((s, r) => s + r.impressions, 0)
    const days = new Set(list.map((r) => r.date)).size
    return {
      hourOfDay: hh,
      days,
      clicks: round(clicks, 2),
      impressions: round(impressions, 2),
      avgClicks: round(ratio(clicks, days), 2),
      avgImpressions: round(ratio(impressions, days), 2),
    }
  })
  const daily = [...new Set(parsed.map((r) => r.date))].map((date) => {
    const list = parsed.filter((r) => r.date === date)
    return {
      date,
      hours: list.length,
      clicks: round(
        list.reduce((s, r) => s + r.clicks, 0),
        2,
      ),
      impressions: round(
        list.reduce((s, r) => s + r.impressions, 0),
        2,
      ),
    }
  })
  const H = 3_600_000
  // A repeated endpoint must leave a gap rather than move the comparison.
  const last = candidates.at(-1)
  const first = candidates[0]
  const label = (t: number) => new Date(t).toISOString().slice(0, 13)
  const missing = (to: number) =>
    Array.from({ length: 24 }, (_, i) => to - (23 - i) * H)
      .filter((t) => !seen.has(t) || repeated.has(t))
      .map(label)
  const span = (from: number, to: number) => {
    const list = parsed.filter((r) => r.t > from && r.t <= to)
    return {
      from: `${label(from + H)}:00`,
      to: `${label(to)}:00`,
      hoursWithData: list.length,
      clicks: round(
        list.reduce((s, r) => s + r.clicks, 0),
        2,
      ),
      impressions: round(
        list.reduce((s, r) => s + r.impressions, 0),
        2,
      ),
    }
  }
  const latest24h = last ? span(last.t - 24 * H, last.t) : null
  const comparable = !!(last && first && first.t <= last.t - (7 * 24 + 23) * H)
  const weekEarlier =
    last && comparable
      ? span(last.t - (7 * 24 + 24) * H, last.t - 7 * 24 * H)
      : null
  const change =
    latest24h &&
    weekEarlier &&
    latest24h.hoursWithData === 24 &&
    weekEarlier.hoursWithData === 24
      ? {
          clicks: round(latest24h.clicks - weekEarlier.clicks, 2),
          impressions: round(
            latest24h.impressions - weekEarlier.impressions,
            2,
          ),
          clicksPct: pctChange(weekEarlier.clicks, latest24h.clicks),
          impressionsPct: pctChange(
            weekEarlier.impressions,
            latest24h.impressions,
          ),
        }
      : null
  const findings: Finding[] = []
  if (latest24h && weekEarlier && change) {
    const clickDrop =
      weekEarlier.clicks >= 20 &&
      change.clicksPct !== null &&
      change.clicksPct <= -30
    const impressionDrop =
      weekEarlier.impressions >= 200 &&
      change.impressionsPct !== null &&
      change.impressionsPct <= -30
    if (clickDrop || impressionDrop)
      findings.push(
        finding(
          'fresh-traffic-drop',
          site,
          `The latest 24 hours (to ${latest24h.to}) had ${latest24h.clicks} clicks and ${latest24h.impressions} impressions versus ${weekEarlier.clicks} clicks and ${weekEarlier.impressions} impressions in the same hours a week earlier (clicks ${change.clicksPct ?? 'n/a'}%, impressions ${change.impressionsPct ?? 'n/a'}%). Hourly data is preliminary.`,
          'In Search Console Performance, set Date to the last 24 hours and compare with the same day last week; check whether the drop sits on one page or is sitewide, look for a deploy, robots.txt or server change in that period, and re-run after the data settles.',
        ),
      )
  }
  return {
    latestHour: last?.hour ?? null,
    repeatedHours: [...repeated].map(label),
    missingHours: {
      latest24h: last ? missing(last.t) : null,
      weekEarlier: last && comparable ? missing(last.t - 7 * 24 * H) : null,
    },
    latest24h,
    weekEarlier,
    change,
    profile,
    daily,
    skipped,
    findings,
  }
}
