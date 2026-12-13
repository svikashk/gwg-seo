import { type Finding, GwgError } from '../model.js'
import { finding, pct } from './search-lib.js'
import { addDays, pctChange, ratio, round } from './shared.js'

/*
 * Pure analysis of a Bing Webmaster Tools AI Performance export (citations of
 * your pages in Copilot and Bing AI answers). Bing offers no API for this
 * report, so the input is the CSV a site owner downloads. No network, file or
 * credential access: the same function runs in the CLI, MCP and the browser.
 */

export type BingCitationsOptions = {
  /** Rows to keep in the page and query tables (default 25). */
  limit?: number
  /** Top-page share that counts as concentrated (default 0.5). */
  concentration?: number
  /** Week-over-week drop, as a fraction, that counts as declining (default 0.3). */
  decline?: number
}

const MAX_ROWS = 200_000

/** Minimal RFC 4180 CSV reader: quoted fields, doubled quotes, CRLF, BOM. */
export function parseCsv(input: string, maxRows = MAX_ROWS): string[][] {
  const body = input.replace(/^﻿/, '')
  const firstLine = body.slice(0, body.search(/\r?\n|$/))
  const counts = [',', ';', '\t'].map(
    (d) => [d, firstLine.split(d).length] as const,
  )
  const delimiter = counts.sort((a, b) => b[1] - a[1])[0]?.[0] ?? ','
  const rows: string[][] = []
  let row: string[] = [],
    field = '',
    quoted = false
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (quoted) {
      if (c === '"') {
        if (body[i + 1] === '"') {
          field += '"'
          i++
        } else quoted = false
      } else field += c
    } else if (c === '"' && field === '') quoted = true
    else if (c === delimiter) {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && body[i + 1] === '\n') i++
      row.push(field)
      field = ''
      if (row.some((v) => v.trim())) rows.push(row)
      row = []
      if (rows.length > maxRows) break
    } else field += c
  }
  row.push(field)
  if (row.some((v) => v.trim()) && rows.length <= maxRows) rows.push(row)
  return rows
}

const norm = (h: string) =>
  h
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

/** Locate page, citations, date and query columns by tolerant header names. */
export function bingColumns(headers: string[]) {
  const names = headers.map(norm)
  const used = new Set<number>()
  const pick = (test: (h: string) => boolean) => {
    const i = names.findIndex((h, idx) => !used.has(idx) && test(h))
    if (i >= 0) used.add(i)
    return i
  }
  const date = pick((h) => /^(date|day|citation date|week|period)$/.test(h))
  // Match dimensions and metrics independently. "Query count" is neither
  // a grounding phrase nor a citation count, regardless of column order.
  const metric =
    /\b(counts?|totals?|volume|number|distinct|average|share|rate|clicks?|impressions?|citations?)\b/
  const query = pick(
    (h) => /\b(query|queries|prompts?|grounding)\b/.test(h) && !metric.test(h),
  )
  const namedCitations = pick((h) =>
    /^(?:(?:total|all|bing|ai|copilot|number of|page|url) )*(?:citations?(?: count| total)?|times cited|cited)$/.test(
      h,
    ),
  )
  const citations =
    namedCitations >= 0 ? namedCitations : pick((h) => h === 'count')
  const page = pick(
    (h) => /\b(urls?|pages?|address|link)\b/.test(h) && !metric.test(h),
  )
  return { page, citations, date, query }
}

function toNumber(value: string) {
  const v = value.replace(/[\s,]/g, '')
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : Number.NaN
}

/** ISO dates, ISO date-times and US month/day/year; returns YYYY-MM-DD or ''. */
export function toDay(value: string) {
  const v = value.trim()
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(v)
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]))
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(v)
  if (m) return iso(Number(m[3]), Number(m[1]), Number(m[2]))
  return ''
}
function iso(y: number, mo: number, d: number) {
  const date = new Date(Date.UTC(y, mo - 1, d))
  return date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
    ? date.toISOString().slice(0, 10)
    : ''
}

const add = (m: Map<string, number>, key: string, n: number) =>
  m.set(key, (m.get(key) ?? 0) + n)
const ranked = (m: Map<string, number>) =>
  [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))

export function analyzeBingCitations(
  csvText: string,
  opts: BingCitationsOptions = {},
) {
  const limit = opts.limit ?? 25
  const concentration = opts.concentration ?? 0.5
  const decline = opts.decline ?? 0.3
  const reasons = [
    'Source: a Bing Webmaster Tools AI Performance CSV export. Bing has no API for this report, so numbers are only as current as the export.',
    'Citations count how often Copilot and Bing AI answers cited your pages; they are not clicks or visits.',
  ]
  const findings: Finding[] = []
  const rows = parseCsv(csvText, MAX_ROWS + 1)
  const truncated = rows.length > MAX_ROWS + 1
  const header = rows[0]
  if (!header)
    return { status: 'unavailable' as const, data: null, reasons, findings }
  const cols = bingColumns(header)
  if (cols.page < 0)
    throw new GwgError(
      'CSV_HEADERS',
      'No page or URL column found. Expected a header such as "Page", "URL" or "Cited URL".',
    )
  if (cols.citations < 0)
    reasons.push(
      'No citations column was found. Counts and shares describe rows only. Citation counts, trend and findings are unverified.',
    )
  if (truncated) reasons.push(`Read the first ${MAX_ROWS} rows of the export.`)
  const byPage = new Map<string, number>()
  const byDate = new Map<string, number>()
  const byQuery = new Map<string, number>()
  let total = 0,
    skipped = 0,
    undated = 0
  for (const r of rows.slice(1, MAX_ROWS + 1)) {
    const page = (r[cols.page] ?? '').trim().slice(0, 2048)
    const n = cols.citations < 0 ? 1 : toNumber(r[cols.citations] ?? '')
    if (!page || !Number.isFinite(n) || n < 0) {
      skipped++
      continue
    }
    total += n
    add(byPage, page, n)
    if (cols.date >= 0) {
      const day = toDay(r[cols.date] ?? '')
      if (day) add(byDate, day, n)
      else undated++
    }
    if (cols.query >= 0) {
      const q = (r[cols.query] ?? '').trim().slice(0, 500)
      if (q) add(byQuery, q, n)
    }
  }
  if (skipped)
    reasons.push(
      `${skipped} rows had no page or an invalid citation count and were skipped.`,
    )
  if (undated)
    reasons.push(
      `${undated} rows had an unrecognized date and are not in the daily series.`,
    )
  if (!byPage.size)
    return { status: 'unavailable' as const, data: null, reasons, findings }
  const pages = ranked(byPage)
  const top5 = pages.slice(0, 5).reduce((s, [, n]) => s + n, 0)
  const once = pages.filter(([, n]) => n === 1).map(([p]) => p)
  const series = [...byDate].sort((a, b) => a[0].localeCompare(b[0]))
  let trend: {
    last7: number
    prior7: number
    changePct: number | null
    lastDay: string
  } | null = null
  const lastDay = series.at(-1)?.[0]
  const firstDay = series[0]?.[0]
  const missingDays = lastDay
    ? Array.from({ length: 14 }, (_, i) => addDays(lastDay, i - 13)).filter(
        (d) => !byDate.has(d),
      )
    : []
  const incomplete = !!(
    skipped ||
    undated ||
    truncated ||
    cols.citations < 0 ||
    !lastDay ||
    missingDays.length
  )
  if (cols.date < 0)
    reasons.push('No date column, so no daily series or trend.')
  else if (!lastDay || !firstDay || firstDay > addDays(lastDay, -13))
    reasons.push(
      'The export covers fewer than 14 days, so no week-over-week trend.',
    )
  else if (missingDays.length)
    reasons.push(
      'Weekly comparison withheld. Missing dates are unknown, not zero: ' +
        missingDays.join(', ') +
        '.',
    )
  else if (incomplete)
    reasons.push(
      'Weekly comparison withheld because counts, rows or dates were incomplete.',
    )
  else {
    const sum = (from: string, to: string) =>
      series
        .filter(([d]) => d >= from && d <= to)
        .reduce((s, [, n]) => s + n, 0)
    const last7 = sum(addDays(lastDay, -6), lastDay)
    const prior7 = sum(addDays(lastDay, -13), addDays(lastDay, -7))
    trend = { last7, prior7, changePct: pctChange(prior7, last7), lastDay }
  }
  const share = (n: number) => round(ratio(n, total), 4)
  const [topPage, topCount] = pages[0] ?? ['', 0]
  if (
    cols.citations >= 0 &&
    !truncated &&
    !skipped &&
    pages.length > 1 &&
    topCount > total * concentration
  )
    findings.push(
      finding(
        'citations-concentrated',
        topPage,
        `This page holds ${pct(share(topCount))} of ${total} Bing AI citations.`,
        'In Bing Webmaster Tools, open AI Performance and filter to this page to see which grounding queries cite it; check whether related pages answer adjacent questions as directly.',
      ),
    )
  if (trend && trend.prior7 > 0 && trend.last7 <= trend.prior7 * (1 - decline))
    findings.push(
      finding(
        'citations-declining',
        topPage,
        `Citations in the 7 days to ${trend.lastDay} were ${trend.last7}, down from ${trend.prior7} the week before (${trend.changePct}%).`,
        'Compare the two weeks by page in Bing Webmaster Tools AI Performance; check recent edits, indexing status and robots rules for the pages that lost the most.',
      ),
    )
  return {
    status: 'ok' as const,
    data: {
      countBasis:
        cols.citations < 0 ? ('rows' as const) : ('citations' as const),
      missingDays,
      incomplete,
      columns: {
        page: header[cols.page] ?? '',
        citations: cols.citations >= 0 ? (header[cols.citations] ?? '') : '',
        date: cols.date >= 0 ? (header[cols.date] ?? '') : '',
        query: cols.query >= 0 ? (header[cols.query] ?? '') : '',
      },
      totalCitations: total,
      pages: pages.length,
      firstDay: firstDay ?? null,
      lastDay: lastDay ?? null,
      top5Share: share(top5),
      byPage: pages.slice(0, limit).map(([page, citations]) => ({
        page,
        citations,
        share: share(citations),
      })),
      byDate: series.map(([date, citations]) => ({ date, citations })),
      byQuery:
        cols.query >= 0
          ? ranked(byQuery)
              .slice(0, limit)
              .map(([query, citations]) => ({ query, citations }))
          : null,
      trend,
      pagesCitedOnce: { count: once.length, sample: once.slice(0, limit) },
    },
    reasons,
    findings,
  }
}
