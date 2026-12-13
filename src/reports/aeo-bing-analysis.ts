import { type Finding, GwgError } from '../model.js'
import { finding, pct } from './search-lib.js'
import { addDays, pctChange, ratio, round } from './shared.js'

/*
 * Pure analysis of a Bing Webmaster Tools AI Performance export (citations of
 * pages in Microsoft AI experiences). The input is a CSV a site owner
 * downloads. No network, file or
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
export function parseCsv(
  input: string,
  maxRows = MAX_ROWS,
  strict = false,
): string[][] {
  const body = input.replace(/^﻿/, '')
  const firstLine = body.slice(0, body.search(/\r?\n|$/))
  const counts = [',', ';', '\t'].map(
    (d) => [d, firstLine.split(d).length] as const,
  )
  const delimiter = counts.sort((a, b) => b[1] - a[1])[0]?.[0] ?? ','
  const rows: string[][] = []
  let row: string[] = [],
    field = '',
    quoted = false,
    closed = false
  const invalid = () =>
    new GwgError(
      'CSV_FORMAT',
      'Fix misplaced or unfinished quotes in the CSV. Quote the entire field and double each internal quote.',
    )
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (quoted) {
      if (c === '"') {
        if (body[i + 1] === '"') {
          field += '"'
          i++
        } else {
          quoted = false
          closed = true
        }
      } else field += c
    } else if (c === '"' && field === '' && (!strict || !closed)) quoted = true
    else if (c === delimiter) {
      if (strict && row.length >= 127)
        throw new GwgError(
          'CSV_FORMAT',
          'Use at most 128 columns in the citation export.',
        )
      closed = false
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && body[i + 1] === '\n') i++
      row.push(field)
      field = ''
      closed = false
      if ((strict && row.length > 1) || row.some((v) => v.trim()))
        rows.push(row)
      row = []
      if (rows.length > maxRows) break
    } else {
      if (strict && (c === '"' || (closed && c !== ' '))) throw invalid()
      field += c
    }
    if (strict && field.length > 16384)
      throw new GwgError(
        'CSV_FORMAT',
        'Keep each CSV field within 16,384 characters.',
      )
  }
  if (strict && quoted) throw invalid()
  row.push(field)
  if (
    ((strict && row.length > 1) || row.some((v) => v.trim())) &&
    rows.length <= maxRows
  )
    rows.push(row)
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
    const matches = names.flatMap((h, idx) =>
      !used.has(idx) && test(h) ? [idx] : [],
    )
    if (matches.length > 1)
      throw new GwgError(
        'CSV_HEADERS',
        'Several columns match the same field. Keep one page, one citation count, one date and one grounding query column at most. Analyze different reporting surfaces separately.',
      )
    const i = matches[0] ?? -1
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
  const v = value.trim()
  if (
    !/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:\.0+)?$/.test(
      v,
    )
  )
    return Number.NaN
  return Number(v.replace(/[\s,]/g, ''))
}

/** ISO dates, ISO date-times and US month/day/year; returns YYYY-MM-DD or ''. */
export function toDay(value: string) {
  const v = value.trim()
  let m =
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:[zZ]|[+-](?:(?:0\d|1[0-3]):?[0-5]\d|14:?00))?)?$/.exec(
      v,
    )
  if (m) return iso(Number(m[1]), Number(m[2]), Number(m[3]))
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v)
  if (m) return iso(Number(m[3]), Number(m[1]), Number(m[2]))
  return ''
}
function iso(y: number, mo: number, d: number) {
  const date = new Date(Date.UTC(y, mo - 1, d))
  return y >= 1000 && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d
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
  if (csvText.length > 10_000_000)
    throw new GwgError(
      'IMPORT_LIMIT',
      'Keep the citation export under ten million characters.',
    )
  const limit = opts.limit ?? 25
  const concentration = opts.concentration ?? 0.5
  const decline = opts.decline ?? 0.3
  const reasons = [
    'This analysis uses only the submitted Bing AI Performance export. Confirm the property, date filters, reporting surfaces and export limits before comparing.',
    'A citation count cannot establish clicks, visits, conversions or the source of an individual answer. A combined export cannot isolate Copilot.',
  ]
  const findings: Finding[] = []
  const evidence = {
    accepted: 0,
    skipped: 0,
    undated: 0,
    duplicates: 0,
    conflicts: 0,
    excluded: 0,
    examples: [] as { record: number; reason: string; first?: number }[],
  }
  const example = (record: number, reason: string, first?: number) => {
    if (evidence.examples.length < 10)
      evidence.examples.push({ record, reason, ...(first ? { first } : {}) })
  }
  const unavailable = () => ({
    status: 'unavailable' as const,
    data: null,
    rowEvidence: evidence,
    reasons,
    findings,
  })
  const rows = parseCsv(csvText, MAX_ROWS + 1, true)
  const truncated = rows.length > MAX_ROWS + 1
  const header = rows[0]
  if (!header) return unavailable()
  const cols = bingColumns(header)
  if (cols.page < 0)
    throw new GwgError(
      'CSV_HEADERS',
      'No page or URL column found. Expected a header such as "Page", "URL" or "Cited URL".',
    )
  if (cols.citations < 0)
    reasons.push(
      'No citations column was found. Counts and shares describe rows only. Citation totals, trend and findings are unavailable.',
    )
  if (truncated) reasons.push(`Read the first ${MAX_ROWS} rows of the export.`)
  if (header.some((h) => h.length > 256))
    throw new GwgError(
      'CSV_HEADERS',
      'Use short column labels of up to 256 characters each.',
    )
  const byPage = new Map<string, number>()
  const byDate = new Map<string, number>()
  const byQuery = new Map<string, number>()

  const basis = cols.citations >= 0
  const daily =
    cols.date >= 0 && !/^(week|period)$/.test(norm(header[cols.date] ?? ''))
  const seen = new Map<string, number>()
  const disputed = new Set<number>()
  const entries: {
    page: string
    n: number
    query: string
    day: string
    record: number
  }[] = []
  for (const [i, r] of rows.slice(1, MAX_ROWS + 1).entries()) {
    const record = i + 1
    const page = (r[cols.page] ?? '').trim()
    const n = basis ? toNumber(r[cols.citations] ?? '') : 1
    const query = (r[cols.query] ?? '').trim()
    const day = daily ? toDay(r[cols.date] ?? '') : ''
    let reason = ''
    if (r.length !== header.length) reason = 'column count'
    else if (
      !page ||
      page.length > 2048 ||
      /[\p{Cc}]/u.test(page) ||
      /^(?:grand )?total(?:s)?$/i.test(page)
    )
      reason = 'invalid page or summary row'
    else if (!Number.isSafeInteger(n) || n < 0)
      reason = 'invalid citation count'
    else if (query.length > 500) reason = 'query exceeds 500 characters'
    if (reason) {
      evidence.skipped++
      example(record, reason)
      continue
    }
    if (basis && day) {
      // A dated export has no occurrence identifier. A second observation
      // at identical grain may be a repeated or conflicting extract.
      const key = JSON.stringify([page, day, query])
      const first = seen.get(key)
      if (first !== undefined) {
        const prev = entries[first]
        if (prev) {
          disputed.add(first)
          const conflict = prev.n !== n
          if (conflict) evidence.conflicts++
          else evidence.duplicates++
          example(
            record,
            conflict ? 'conflicting count' : 'repeated count',
            prev.record,
          )
          continue
        }
      }
      seen.set(key, entries.length)
    }
    entries.push({ page, n, query, day, record })
  }
  let total = 0
  for (const [i, { page, n, query, day, record }] of entries.entries()) {
    if (disputed.has(i)) continue
    if (!Number.isSafeInteger(total + n))
      throw new GwgError(
        'CSV_NUMBER',
        'The combined count is too large for exact addition. Use a smaller export.',
      )
    evidence.accepted++
    total += n
    add(byPage, page, n)
    if (daily) {
      if (day) add(byDate, day, n)
      else {
        evidence.undated++
        example(record, 'unrecognized date')
      }
    }
    if (query) add(byQuery, query, n)
  }
  const excluded = disputed.size + evidence.duplicates + evidence.conflicts
  evidence.excluded = excluded
  const { skipped, undated } = evidence
  if (skipped)
    reasons.push(
      `${skipped} rows had invalid fields or counts. Use a page per row, whole nonnegative counts and matching column widths.`,
    )
  if (undated)
    reasons.push(
      `${undated} rows had an unrecognized date. Their counts remain in the page totals but leave the daily series. Check ISO or US month/day/year dates.`,
    )
  if (excluded)
    reasons.push(
      `Excluded ${excluded} records with repeated page, date and grounding query combinations. Check for overlapping exports or separate dimensions before summing. Repeated counts: ${evidence.duplicates}. Conflicts: ${evidence.conflicts}.`,
    )
  if (!byPage.size) return unavailable()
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
    excluded ||
    undated ||
    truncated ||
    cols.citations < 0 ||
    !lastDay ||
    missingDays.length
  )
  if (cols.date < 0)
    reasons.push('No date column, so no daily series or trend.')
  else if (!daily)
    reasons.push(
      'Week and Period can describe grouped intervals. Use a daily Date column before comparing weeks.',
    )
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
  const weekly = new Map<
    string,
    { prior: Map<string, number>; last: Map<string, number> }
  >()
  if (trend && lastDay) {
    const from = addDays(lastDay, -13)
    const boundary = addDays(lastDay, -6)
    for (const { page, day, n } of entries) {
      if (day < from) continue
      const days = weekly.get(page) ?? {
        prior: new Map<string, number>(),
        last: new Map<string, number>(),
      }
      add(day < boundary ? days.prior : days.last, day, n)
      weekly.set(page, days)
    }
  }
  const week = (days: Map<string, number>) =>
    days.size === 7 ? [...days.values()].reduce((a, b) => a + b, 0) : null
  const comparisons = [...weekly]
    .map(([page, { prior, last }]) => {
      const prior7 = week(prior),
        last7 = week(last)
      return {
        page,
        priorDays: prior.size,
        lastDays: last.size,
        prior7,
        last7,
        change: last7 === null || prior7 === null ? null : last7 - prior7,
        changePct:
          last7 === null || prior7 === null ? null : pctChange(prior7, last7),
      }
    })
    .sort(
      (a, b) =>
        (a.change ?? Infinity) - (b.change ?? Infinity) ||
        a.page.localeCompare(b.page),
    )
  const comparable = comparisons.filter((p) => p.change !== null).length
  const pageWeeks = trend
    ? {
        comparable,
        incomplete: comparisons.length - comparable,
        rows: comparisons.slice(0, limit),
      }
    : null
  if (pageWeeks?.incomplete)
    reasons.push(
      `Only ${comparable} of ${comparisons.length} pages in the final 14 days have a count on every date. A missing page on a reported date has an unknown count. Check the original export before assigning a decline to that page.`,
    )
  const share = (n: number) => (total ? round(ratio(n, total), 4) : null)
  const [topPage, topCount] = pages[0] ?? ['', 0]
  if (
    cols.citations >= 0 &&
    !truncated &&
    !skipped &&
    !excluded &&
    !undated &&
    pages.length > 1 &&
    topCount > total * concentration
  )
    findings.push(
      finding(
        'citations-concentrated',
        topPage,
        `This page holds ${pct(ratio(topCount, total))} of ${total} Bing AI citations.`,
        'In Bing Webmaster Tools, open AI Performance and filter to this page to see which grounding queries cite it; check whether related pages answer adjacent questions as directly.',
      ),
    )
  if (
    trend &&
    trend.prior7 > 0 &&
    (trend.prior7 - trend.last7) / trend.prior7 >= decline &&
    trend.last7 < trend.prior7
  )
    findings.push(
      finding(
        'citations-declining',
        (comparisons[0]?.change ?? 0) < 0 ? (comparisons[0]?.page ?? '') : '',
        `Citations in the 7 days to ${trend.lastDay} were ${trend.last7}, down from ${trend.prior7} the week before (${trend.changePct}%).`,
        (comparisons[0]?.change ?? 0) < 0
          ? 'Check the largest observed page decline among complete pairs. Confirm the export scope and review page changes separately.'
          : 'No complete page pair showed a decline. Verify the date coverage for each URL before selecting a page.',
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
      rowEvidence: evidence,
      rowCount: evidence.accepted,
      totalCitations: basis ? total : null,
      citedPages: basis ? pages.filter(([, n]) => n > 0).length : null,
      pageWeeks,
      pages: pages.length,
      firstDay: firstDay ?? null,
      lastDay: lastDay ?? null,
      top5Share: share(top5),
      byPage: pages.slice(0, limit).map(([page, citations]) => ({
        page,
        ...(basis ? { citations } : { citations: null, rows: citations }),
        share: share(citations),
      })),
      byDate: series.map(([date, citations]) => ({
        date,
        ...(basis ? { citations } : { citations: null, rows: citations }),
      })),
      byQuery:
        cols.query >= 0
          ? ranked(byQuery)
              .slice(0, limit)
              .map(([query, citations]) => ({
                query,
                ...(basis
                  ? { citations }
                  : { citations: null, rows: citations }),
              }))
          : null,
      trend,
      pagesCitedOnce: basis
        ? { count: once.length, sample: once.slice(0, limit) }
        : null,
    },
    reasons,
    findings,
  }
}
