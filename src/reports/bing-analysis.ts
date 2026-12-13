import { GwgError } from '../model.js'
import { bingDate } from '../providers/bing.js'
import { addDays, pctChange, ratio, round } from './shared.js'

/**
 * Pure shaping for Bing Webmaster responses. No IO here, so a server or a
 * browser can reuse it on rows it fetched itself.
 */

export const BING_RESPONSE = 'BING_WEBMASTER_RESPONSE'

export function malformed(method: string, detail: string): GwgError {
  return new GwgError(
    BING_RESPONSE,
    `Bing ${method} returned an unexpected shape: ${detail}.`,
  )
}

/** A list of objects, or a clear error naming the method. null means empty. */
export function bingRows(
  value: unknown,
  method: string,
): Record<string, unknown>[] {
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) throw malformed(method, 'expected a list')
  return value.map((row, i) => {
    if (!row || typeof row !== 'object' || Array.isArray(row))
      throw malformed(method, `row ${i + 1} is not an object`)
    return row as Record<string, unknown>
  })
}

/** A single object, or null when Bing returned nothing. */
export function bingObject(
  value: unknown,
  method: string,
): Record<string, unknown> | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value))
    throw malformed(method, 'expected an object')
  return value as Record<string, unknown>
}

/** Optional finite number; anything else present is malformed. */
export function optionalNumber(
  row: Record<string, unknown>,
  field: string,
  method: string,
): number | null {
  const value = row[field]
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw malformed(method, `${field} is not a number`)
  return value
}

/**
 * Bing date as YYYY-MM-DD, or null when absent or a placeholder. Bing uses
 * .NET DateTime.MinValue (year 0001) for "never".
 */
export function bingDay(value: unknown): string | null {
  const day = bingDate(value)
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= '1995-01-01' ? day : null
}

export type BingKeywordWeek = {
  date: string
  impressions: number | null
  broadImpressions: number | null
}
export type BingRelatedKeyword = {
  keyword: string
  impressions: number | null
  broadImpressions: number | null
}
export type BingKeywordSummary = {
  keyword: string
  weeks: number
  latestWeek: BingKeywordWeek | null
  last12Weeks: BingKeywordWeek[]
  trend12Weeks: {
    firstHalfImpressions: number
    secondHalfImpressions: number
    changePct: number | null
  } | null
  related: BingRelatedKeyword[]
  relatedTotal: number
}

// A provider may return broad match alone. Keep omissions distinct from
// measured zeroes in both the public history and related-keyword results.
function keywordCounts(row: Record<string, unknown>, method: string) {
  const impressions = optionalNumber(row, 'Impressions', method)
  const broadImpressions = optionalNumber(row, 'BroadImpressions', method)
  if (impressions === null && broadImpressions === null)
    throw malformed(method, 'a row has no impressions')
  for (const value of [impressions, broadImpressions])
    if (value !== null && (!Number.isSafeInteger(value) || value < 0))
      throw malformed(method, 'expected nonnegative whole impression counts')
  return { impressions, broadImpressions }
}

function byImpressions(a: BingRelatedKeyword, b: BingRelatedKeyword) {
  return (
    (b.impressions ?? -1) - (a.impressions ?? -1) ||
    (b.broadImpressions ?? -1) - (a.broadImpressions ?? -1) ||
    a.keyword.localeCompare(b.keyword)
  )
}

/**
 * Shape raw GetKeywordStats and GetRelatedKeywords rows per keyword. Trend
 * compares equal halves of four to twelve consecutive weeks with observed
 * exact counts. For odd lengths the middle observation stays out of both halves.
 */
export function summarizeBingKeywords(
  statsByKeyword: Record<string, unknown>,
  relatedByKeyword: Record<string, unknown> = {},
  options: { limit?: number } = {},
): BingKeywordSummary[] {
  const limit = options.limit ?? 20
  const keywords = [
    ...new Set([
      ...Object.keys(statsByKeyword),
      ...Object.keys(relatedByKeyword),
    ]),
  ]
  return keywords.map((keyword) => ({
    keyword,
    ...keywordHistory(
      Object.hasOwn(statsByKeyword, keyword) ? statsByKeyword[keyword] : null,
    ),
    ...relatedKeywords(
      keyword,
      Object.hasOwn(relatedByKeyword, keyword)
        ? relatedByKeyword[keyword]
        : null,
      limit,
    ),
  }))
}

export function keywordHistory(rows: unknown) {
  const weeks = bingRows(rows, 'GetKeywordStats')
    .map((row) => {
      const date = bingDay(row.Date)
      if (
        !date ||
        !Number.isFinite(Date.parse(date)) ||
        addDays(date, 0) !== date
      )
        throw malformed('GetKeywordStats', 'a row has no valid Date')
      return { date, ...keywordCounts(row, 'GetKeywordStats') }
    })
    .sort((a, b) => a.date.localeCompare(b.date))
  const last12 = weeks.slice(-12)
  let trend: BingKeywordSummary['trend12Weeks'] = null
  const exact = last12.flatMap((w) =>
    w.impressions === null ? [] : [w.impressions],
  )
  const consecutive = last12.every((w, i) => {
    const prev = last12[i - 1]
    return !prev || addDays(prev.date, 7) === w.date
  })
  // A duplicate that straddles the cut-off also makes the first bucket ambiguous.
  if (
    exact.length >= 4 &&
    exact.length === last12.length &&
    consecutive &&
    weeks.at(-13)?.date !== last12[0]?.date
  ) {
    const half = Math.floor(exact.length / 2)
    const sum = (list: number[]) => list.reduce((total, n) => total + n, 0)
    const first = sum(exact.slice(0, half))
    const second = sum(exact.slice(-half))
    trend = {
      firstHalfImpressions: first,
      secondHalfImpressions: second,
      changePct: pctChange(first, second),
    }
  }
  return {
    weeks: weeks.length,
    latestWeek: weeks.at(-1) ?? null,
    last12Weeks: last12,
    trend12Weeks: trend,
  }
}

export function relatedKeywords(keyword: string, rows: unknown, limit: number) {
  const relatedMap = new Map<string, BingRelatedKeyword>()
  for (const row of bingRows(rows, 'GetRelatedKeywords')) {
    const query = row.Query
    if (typeof query !== 'string' || !query.trim())
      throw malformed('GetRelatedKeywords', 'a row has no Query')
    const counts = keywordCounts(row, 'GetRelatedKeywords')
    const key = query.trim().toLowerCase().slice(0, 200)
    if (key === keyword.toLowerCase()) continue
    const prev = relatedMap.get(key)
    const candidate = { keyword: key, ...counts }
    if (!prev || byImpressions(candidate, prev) < 0)
      relatedMap.set(key, candidate)
  }
  const related = [...relatedMap.values()].sort(byImpressions)
  return {
    related: related.slice(0, limit),
    relatedTotal: related.length,
  }
}

export type BingPageShare = {
  url: string
  clicks: number
  impressions: number
  share: number | null
  ctr: number | null
  avgImpressionPosition: number | null
}

/** Never weight an undisclosed or sentinel position as rank zero. */
export function bingBucket(
  rows: Record<string, unknown>[],
  key: string,
  method: string,
) {
  let clicks = 0,
    impressions = 0,
    weighted = 0,
    missing = false
  for (const row of rows) {
    const imp = optionalNumber(row, 'Impressions', method)
    const n = optionalNumber(row, 'Clicks', method)
    if (imp === null || n === null || imp < 0 || n < 0)
      throw malformed(method, 'expected nonnegative impressions and clicks')
    clicks += n
    impressions += imp
    const pos = optionalNumber(row, 'AvgImpressionPosition', method)
    if (imp && (pos === null || pos <= 0)) missing = true
    else if (pos !== null) weighted += pos * imp
  }
  return {
    key,
    clicks,
    impressions,
    avgImpressionPosition:
      !missing && impressions ? round(weighted / impressions, 1) : null,
  }
}

/**
 * Sum GetQueryPageStats weekly rows per page. The method returns QueryStats
 * rows (AvgClickPosition, AvgImpressionPosition, Clicks, Date, Impressions,
 * Query), which has no page field, so the page URL arrives in Query. Page and
 * Url are read only as a fallback; the first value holding an http(s) URL wins.
 */
export function summarizeQueryPages(rows: unknown): {
  clicks: number
  impressions: number
  pages: BingPageShare[]
} {
  const method = 'GetQueryPageStats'
  const map = new Map<string, Record<string, unknown>[]>()
  for (const row of bingRows(rows, method)) {
    const url = [row.Query, row.Page, row.Url].find(
      (v): v is string => typeof v === 'string' && /^https?:\/\//i.test(v),
    )
    if (!url) throw malformed(method, 'a row has no page URL')
    const key = url.slice(0, 2048)
    const group = map.get(key) ?? []
    group.push(row)
    map.set(key, group)
  }
  const entries = [...map].map(([key, group]) => bingBucket(group, key, method))
  const clicks = entries.reduce((t, m) => t + m.clicks, 0)
  const impressions = entries.reduce((t, m) => t + m.impressions, 0)
  const pages = entries
    .map(({ key, ...m }) => ({
      url: key,
      ...m,
      share: impressions ? round(ratio(m.impressions, impressions), 4) : null,
      ctr: m.impressions ? round(ratio(m.clicks, m.impressions), 4) : null,
    }))
    .sort(
      (a, b) =>
        b.impressions - a.impressions ||
        b.clicks - a.clicks ||
        a.url.localeCompare(b.url),
    )
  return { clicks, impressions, pages }
}

/** Hostname without www, or '' for unparseable URLs. */
export function sourceHost(value: string): string {
  try {
    return new URL(value).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}
