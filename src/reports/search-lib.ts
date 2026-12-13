import { type SearchFilter, searchConsole } from '../google.js'
import { coverageGaps, type Finding } from '../model.js'
import { audienceState, filterByAudience } from './deep-search-audience.js'
import { type RunContext, ratio, round } from './shared.js'

export type Dimension = 'query' | 'page' | 'date' | 'country' | 'device'
export type Row = {
  query?: string
  page?: string
  date?: string
  country?: string
  device?: string
  clicks: number
  impressions: number
  ctr: number
  position: number
}
export type Window = { startDate: string; endDate: string; days?: number }
export type Metrics = {
  clicks: number
  impressions: number
  ctr: number
  position: number
}

/** Fetch Search Console rows as flat objects keyed by dimension name. */
export async function fetchRows(
  ctx: RunContext,
  options: {
    site: string
    window: Window
    dimensions: Dimension[]
    maxRows?: number
    filters?: SearchFilter[]
    searchType?: 'web' | 'image' | 'video' | 'news'
  },
) {
  const audience = audienceState(ctx)
  const needsQuery = !!audience && !options.dimensions.includes('query')
  const dimensions: Dimension[] = needsQuery
    ? [...options.dimensions, 'query']
    : options.dimensions
  if (audience && needsQuery) audience.addedQueryDimension = true
  const result = await searchConsole(
    {
      site: options.site,
      startDate: options.window.startDate,
      endDate: options.window.endDate,
      dimensions,
      maxRows: needsQuery
        ? Math.min(10000, (options.maxRows ?? 5000) * 2)
        : (options.maxRows ?? 5000),
      filters: options.filters,
      searchType: options.searchType,
    },
    ctx.google,
  )
  let rows: Row[] = result.data.rows.map((r) => {
    const row: Row = {
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: r.ctr,
      position: r.position,
    }
    dimensions.forEach((d, i) => {
      row[d] = r.keys[i] ?? ''
    })
    return row
  })
  const notes = result.coverage.notes ?? []
  const gaps = coverageGaps(result.coverage).map((reason) =>
    reason.startsWith('Row limit reached')
      ? reason +
        ' ' +
        dimensions.join(' x ') +
        ' from ' +
        options.window.startDate +
        ' to ' +
        options.window.endDate +
        '. Rows cut by the cap can bias CTR and low-click analyses.'
      : reason,
  )
  if (audience) {
    rows = filterByAudience(rows, audience, {
      startDate: options.window.startDate,
      endDate: options.window.endDate,
      dimensions,
      capped: gaps.some((g) => g.startsWith('Row limit reached')),
      incomplete: gaps.length > 0,
    })
    if (needsQuery) {
      if (gaps.length && rows.length) {
        gaps.push(
          'Incomplete query rows could distort grouped totals. The filtered aggregates for this read were withheld. Shorten the period or increase maxRows.',
        )
        rows = []
      } else rows = regroup(rows, options.dimensions)
    }
  }
  if (!rows.length)
    gaps.push(
      'No ' +
        dimensions.join(' x ') +
        ' rows for ' +
        options.window.startDate +
        ' to ' +
        options.window.endDate +
        '.',
    )
  // Keep the combined array for legacy consumers outside the search suite.
  return { rows, gaps, notes, reasons: [...gaps, ...notes] }
}

/** Re-aggregate rows to the given dimensions (impression-weighted position). */
function regroup(rows: Row[], dimensions: Dimension[]): Row[] {
  const groups = new Map<string, { row: Row; weighted: number }>()
  for (const r of rows) {
    const key = JSON.stringify(dimensions.map((d) => r[d] ?? ''))
    let g = groups.get(key)
    if (!g) {
      const row: Row = { clicks: 0, impressions: 0, ctr: 0, position: 0 }
      for (const d of dimensions) row[d] = r[d] ?? ''
      g = { row, weighted: 0 }
      groups.set(key, g)
    }
    g.row.clicks += r.clicks
    g.row.impressions += r.impressions
    g.weighted += r.position * r.impressions
  }
  return [...groups.values()]
    .map(({ row, weighted }) => ({
      ...row,
      ctr: row.impressions ? row.clicks / row.impressions : 0,
      position: row.impressions ? weighted / row.impressions : 0,
    }))
    .sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions)
}

/** Sum clicks and impressions; position is impression-weighted. */
export function totals(rows: Row[]): Metrics {
  let clicks = 0,
    impressions = 0,
    weighted = 0
  for (const r of rows) {
    clicks += r.clicks
    impressions += r.impressions
    weighted += r.position * r.impressions
  }
  return {
    clicks: round(clicks, 2),
    impressions: round(impressions, 2),
    ctr: round(ratio(clicks, impressions), 4),
    position: round(ratio(weighted, impressions), 2),
  }
}

export function group<T>(rows: T[], key: (row: T) => string | undefined) {
  const map = new Map<string, T[]>()
  for (const row of rows) {
    const k = key(row)
    if (k === undefined) continue
    const list = map.get(k)
    if (list) list.push(row)
    else map.set(k, [row])
  }
  return map
}

export function aggregate(rows: Row[], key: (row: Row) => string | undefined) {
  return [...group(rows, key)]
    .map(([k, list]) => ({ key: k, ...totals(list) }))
    .sort(
      (a, b) =>
        b.clicks - a.clicks ||
        b.impressions - a.impressions ||
        cmp(a.key, b.key),
    )
}

export function cmp(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function median(values: number[]) {
  if (!values.length) return 0
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2
}

/**
 * The site's own CTR curve: median CTR per rounded average position, from rows
 * with enough impressions to be meaningful. Positions with fewer than
 * minSamples rows are omitted rather than guessed.
 */
export function ctrCurve(rows: Row[], minImpressions = 10, minSamples = 3) {
  const byPosition = new Map<number, number[]>()
  for (const r of rows) {
    if (r.impressions < minImpressions || r.position < 1) continue
    const p = Math.round(r.position)
    if (p > 30) continue
    const list = byPosition.get(p) ?? []
    list.push(r.ctr)
    byPosition.set(p, list)
  }
  const curve = new Map<number, { ctr: number; samples: number }>()
  for (const [p, list] of byPosition)
    if (list.length >= minSamples)
      curve.set(p, { ctr: median(list), samples: list.length })
  return curve
}

export function curveTable(
  curve: Map<number, { ctr: number; samples: number }>,
) {
  return [...curve]
    .sort((a, b) => a[0] - b[0])
    .map(([position, v]) => ({
      position,
      medianCtr: round(v.ctr, 4),
      samples: v.samples,
    }))
}

export function change(before: Metrics, after: Metrics) {
  return {
    clicks: round(after.clicks - before.clicks, 2),
    impressions: round(after.impressions - before.impressions, 2),
    ctr: round(after.ctr - before.ctr, 4),
    position: round(after.position - before.position, 2),
    clicksPct: before.clicks
      ? round(((after.clicks - before.clicks) / before.clicks) * 100, 1)
      : null,
    impressionsPct: before.impressions
      ? round(
          ((after.impressions - before.impressions) / before.impressions) * 100,
          1,
        )
      : null,
  }
}

/** Compare two keyed aggregates; returns rows with before/after/delta. */
export function compare(
  before: Row[],
  after: Row[],
  key: (row: Row) => string | undefined,
) {
  const b = new Map(aggregate(before, key).map((x) => [x.key, x]))
  const a = new Map(aggregate(after, key).map((x) => [x.key, x]))
  // GSC can omit low-volume and anonymized rows in either window.
  // A missing key carries no observation for clicks or position.
  return [...b]
    .flatMap(([k, x]) => {
      const y = a.get(k)
      if (!y) return []
      const strip = ({ key: _k, ...m }: Metrics & { key: string }) => m
      return [
        { key: k, before: strip(x), after: strip(y), change: change(x, y) },
      ]
    })
    .sort(
      (p, q) =>
        Math.abs(q.change.clicks) - Math.abs(p.change.clicks) ||
        Math.abs(q.change.impressions) - Math.abs(p.change.impressions) ||
        cmp(p.key, q.key),
    )
}

/** First path directory of a URL, e.g. /blog/ for /blog/post-1. */
export function firstDir(page: string | undefined) {
  if (!page) return undefined
  try {
    const parts = new URL(page).pathname.split('/').filter(Boolean)
    return parts.length > 1 ? `/${parts[0]}/` : '/'
  } catch {
    return '(invalid url)'
  }
}

export type Segment = { name: string; pattern: string }
export function segmenter(segments: Segment[] | undefined) {
  if (!segments?.length) return (page: string | undefined) => firstDir(page)
  const compiled = segments.map((s) => ({
    name: s.name,
    re: new RegExp(s.pattern),
  }))
  return (page: string | undefined) => {
    if (!page) return undefined
    for (const s of compiled) if (s.re.test(page)) return s.name
    return '(other)'
  }
}

const STOP = new Set(
  'a an and are as at be by can do does for from how i in is it my of on or the to vs what when where which who why with you your'.split(
    ' ',
  ),
)
export function stem(token: string) {
  if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3)
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`
  if (token.length > 4 && token.endsWith('es') && /(s|x|ch|sh)es$/.test(token))
    return token.slice(0, -2)
  if (token.length > 4 && token.endsWith('ed')) return token.slice(0, -2)
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss'))
    return token.slice(0, -1)
  return token
}
export function tokens(query: string) {
  return [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((t) => t.length > 1 && !STOP.has(t))
        .map(stem),
    ),
  ]
}

export function finding(
  code: string,
  url: string,
  observation: string,
  verify: string,
  severity: Finding['severity'] = 'review',
): Finding {
  return { code, severity, url, observation, verify }
}

export const pct = (n: number) => `${round(n * 100, 1)}%`

export function safeRegex(pattern: string) {
  try {
    return new RegExp(pattern, 'i')
  } catch {
    return undefined
  }
}
