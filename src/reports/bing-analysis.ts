import { GwgError } from '../model.js'
import { bingDate } from '../providers/bing.js'
import { pctChange, ratio, round } from './shared.js'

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
  impressions: number
  broadImpressions: number
}
export type BingRelatedKeyword = {
  keyword: string
  impressions: number
  broadImpressions: number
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

/**
 * Shape raw GetKeywordStats and GetRelatedKeywords rows per keyword. Trend
 * compares exact-match impressions in the first six of the latest twelve
 * weeks with the last six; it needs at least four weeks of history.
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
  return keywords.map((keyword) => {
    const weeks = bingRows(statsByKeyword[keyword], 'GetKeywordStats')
      .map((row) => {
        const date = bingDay(row.Date)
        if (!date) throw malformed('GetKeywordStats', 'a row has no valid Date')
        const impressions = optionalNumber(
          row,
          'Impressions',
          'GetKeywordStats',
        )
        const broad = optionalNumber(row, 'BroadImpressions', 'GetKeywordStats')
        if (impressions === null && broad === null)
          throw malformed('GetKeywordStats', 'a row has no impressions')
        return {
          date,
          impressions: impressions ?? 0,
          broadImpressions: broad ?? 0,
        }
      })
      .sort((a, b) => a.date.localeCompare(b.date))
    const last12 = weeks.slice(-12)
    let trend: BingKeywordSummary['trend12Weeks'] = null
    if (last12.length >= 4) {
      const half = Math.floor(last12.length / 2)
      const sum = (list: BingKeywordWeek[]) =>
        list.reduce((t, w) => t + w.impressions, 0)
      const first = sum(last12.slice(0, half))
      const second = sum(last12.slice(last12.length - half))
      trend = {
        firstHalfImpressions: first,
        secondHalfImpressions: second,
        changePct: pctChange(first, second),
      }
    }
    const relatedMap = new Map<string, BingRelatedKeyword>()
    for (const row of bingRows(
      relatedByKeyword[keyword],
      'GetRelatedKeywords',
    )) {
      const query = row.Query
      if (typeof query !== 'string' || !query.trim())
        throw malformed('GetRelatedKeywords', 'a row has no Query')
      const impressions =
        optionalNumber(row, 'Impressions', 'GetRelatedKeywords') ?? 0
      const broad =
        optionalNumber(row, 'BroadImpressions', 'GetRelatedKeywords') ?? 0
      const key = query.trim().toLowerCase().slice(0, 200)
      if (key === keyword.toLowerCase()) continue
      const prev = relatedMap.get(key)
      if (!prev || impressions > prev.impressions)
        relatedMap.set(key, {
          keyword: key,
          impressions,
          broadImpressions: broad,
        })
    }
    const related = [...relatedMap.values()].sort(
      (a, b) =>
        b.impressions - a.impressions ||
        b.broadImpressions - a.broadImpressions ||
        a.keyword.localeCompare(b.keyword),
    )
    return {
      keyword,
      weeks: weeks.length,
      latestWeek: weeks.at(-1) ?? null,
      last12Weeks: last12,
      trend12Weeks: trend,
      related: related.slice(0, limit),
      relatedTotal: related.length,
    }
  })
}

export type BingPageShare = {
  url: string
  clicks: number
  impressions: number
  share: number
  ctr: number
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
      share: round(ratio(m.impressions, impressions), 4),
      ctr: round(ratio(m.clicks, m.impressions), 4),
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
