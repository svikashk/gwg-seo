import {
  CWV_METRICS,
  type CwvStatus,
  cwvRegression,
  cwvStatus,
} from './crux-rules.js'
import { template } from './path-template.js'

type Unread = 'unavailable' | 'failed' | 'unattempted'
type UrlRow = { url: string; template: string }
type Point = { end: string; p75: number | null }
type Period = { start: string; end: string }
type Metric = { name: string; series: Point[] }
export type CruxSamplePage = UrlRow &
  (
    | { state: 'observed'; periods: Period[]; metrics: Metric[] }
    | { state: Unread; reason: string }
  )
type ReviewRow = UrlRow & {
  status: CwvStatus | 'insufficient' | Unread
  lcp: number | null
  inp: number | null
  cls: number | null
  comparable: string[]
  regressed: string[]
}
const day = 86400000
function check(ok: unknown): asserts ok {
  if (!ok)
    throw new Error(
      'Expected a full site.cwv-history measured sample with matching pages, devices, dates and numeric p75 values. Export JSON again without editing its rows.',
    )
}
function record(v: unknown): asserts v is Record<string, unknown> {
  check(v && typeof v === 'object' && !Array.isArray(v))
}
function date(v: unknown): asserts v is string {
  check(
    typeof v === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(v) &&
      Number.isFinite(Date.parse(v)) &&
      new Date(v).toISOString().slice(0, 10) === v,
  )
}
export function validPeriods(periods: Period[]) {
  return (
    periods.length > 0 &&
    periods.length <= 40 &&
    periods.every((p, i) => {
      const prev = periods[i - 1]
      return (
        Date.parse(p.end) - Date.parse(p.start) === 27 * day &&
        (!prev ||
          (prev.end < p.end &&
            (Date.parse(p.end) - Date.parse(prev.end)) % (7 * day) === 0))
      )
    })
  )
}

function validatePage(
  page: unknown,
  selected: UrlRow,
  device: string,
): asserts page is CruxSamplePage {
  record(page)
  check(page.url === selected.url && page.template === selected.template)
  if ('formFactor' in page) check(page.formFactor === device)
  if ('target' in page) {
    record(page.target)
    check(page.target.url === page.url && !('origin' in page.target))
  }
  if (page.state !== 'observed') {
    check(
      ['unavailable', 'failed', 'unattempted'].includes(String(page.state)) &&
        typeof page.state === 'string' &&
        page.periods === undefined &&
        page.metrics === undefined,
    )
    return
  }
  check(Array.isArray(page.periods) && page.periods.length <= 40)
  for (const p of page.periods) {
    record(p)
    date(p.start)
    date(p.end)
  }
  check(validPeriods(page.periods))
  check(
    Array.isArray(page.metrics) && page.metrics.length <= CWV_METRICS.length,
  )
  const names = new Set()
  let measured = false
  for (const m of page.metrics) {
    record(m)
    const def = CWV_METRICS.find((d) => d.name === m.name)
    check(
      def && !names.has(m.name) && (!('metric' in m) || m.metric === def.key),
    )
    names.add(m.name)
    check(Array.isArray(m.series) && m.series.length === page.periods.length)
    for (const [i, p] of m.series.entries()) {
      record(p)
      check(p.end === page.periods[i].end)
      check(
        p.p75 === null ||
          (typeof p.p75 === 'number' && Number.isFinite(p.p75) && p.p75 >= 0),
      )
      if (p.p75 !== null) measured = true
    }
  }
  check(measured)
}

function review(page: CruxSamplePage, end: string | null): ReviewRow {
  const row: ReviewRow = {
    url: page.url,
    template: page.template,
    status: page.state === 'observed' ? 'insufficient' : page.state,
    lcp: null,
    inp: null,
    cls: null,
    comparable: [],
    regressed: [],
  }
  if (page.state !== 'observed' || !end || page.periods.at(-1)?.end !== end)
    return row
  const bands: CwvStatus[] = []
  for (const def of CWV_METRICS.slice(0, 3)) {
    const series = page.metrics.find((m) => m.name === def.name)?.series
    const now = series?.at(-1)?.p75
    if (now == null) continue
    const key = def.name.toLowerCase() as 'lcp' | 'inp' | 'cls'
    row[key] = now
    bands.push(cwvStatus(now, def))
    const before = series?.at(-5)
    if (
      before?.p75 != null &&
      Date.parse(end) - Date.parse(before.end) === 28 * day
    ) {
      row.comparable.push(def.name)
      if (cwvRegression(before.p75, now, def)) row.regressed.push(def.name)
    }
  }
  if (bands.length === 3)
    row.status = bands.includes('poor')
      ? 'poor'
      : bands.includes('needs-improvement')
        ? 'needs-improvement'
        : 'good'
  return row
}

/** Recompute URL-level counts from the time series. Ignore any prior scores,
 * summaries and aggregate fields in an imported file. This verifies structure,
 * not the authenticity of the observations or the origin of a supplied file. */
export function reviewCruxExport(report: unknown) {
  record(report)
  check(report.id === 'site.cwv-history')
  const data = report.data
  record(data)
  const { sample, pages, formFactor } = data
  check(
    typeof formFactor === 'string' &&
      ['PHONE', 'DESKTOP', 'TABLET', 'ALL_FORM_FACTORS'].includes(formFactor),
  )
  record(sample)
  check(
    sample.mode === 'measure' &&
      Array.isArray(sample.selected) &&
      Array.isArray(pages) &&
      pages.length >= 1 &&
      pages.length <= 25 &&
      pages.length === sample.selected.length,
  )
  if (sample.limits !== undefined) {
    record(sample.limits)
    check(sample.limits.formFactor === formFactor)
  }
  let origin = ''
  const seen = new Set<string>()
  const valid: CruxSamplePage[] = []
  let end: string | null = null
  for (const [i, s] of sample.selected.entries()) {
    record(s)
    check(typeof s.url === 'string' && s.url.length <= 2048 && !seen.has(s.url))
    const u = new URL(s.url)
    origin ||= u.origin
    check(
      u.origin === origin &&
        u.href === s.url &&
        ['http:', 'https:'].includes(u.protocol) &&
        !u.username &&
        !u.password &&
        !/[?#]/.test(s.url) &&
        s.template === template(s.url),
    )
    seen.add(s.url)
    const page: unknown = pages[i]
    validatePage(
      page,
      { url: s.url, template: s.template as string },
      formFactor,
    )
    valid.push(page)
    if (page.state === 'observed') {
      const last = page.periods.at(-1)?.end
      if (last && (!end || last > end)) end = last
    }
  }
  const rows = valid.map((page) => review(page, end))
  const groups = [...new Set(rows.map((r) => r.template))].map((template) => {
    const members = rows.filter((r) => r.template === template)
    const count = (status: ReviewRow['status']) =>
      members.filter((r) => r.status === status).length
    const good = count('good'),
      needsImprovement = count('needs-improvement'),
      poor = count('poor')
    return {
      template,
      selected: members.length,
      assessed: good + needsImprovement + poor,
      good,
      needsImprovement,
      poor,
      insufficient: count('insufficient'),
      unavailable: count('unavailable'),
      failed: count('failed'),
      unattempted: count('unattempted'),
      regressed: members.filter((r) => r.regressed.length).length,
    }
  })
  // Rank diagnostics by the number of observed pages affected. This is a
  // starting point for profiling, not a prediction of traffic or revenue.
  const checks = groups
    .flatMap((g) =>
      CWV_METRICS.slice(0, 3).flatMap((def) => {
        const key = def.name.toLowerCase() as 'lcp' | 'inp' | 'cls'
        const measured = rows.filter(
          (r) => r.template === g.template && r[key] !== null,
        )
        const affected = measured.filter((r) => (r[key] ?? 0) > def.good)
        const example = affected.sort(
          (a, b) => (b[key] ?? 0) - (a[key] ?? 0),
        )[0]
        if (!example) return []
        const action =
          def.name === 'LCP'
            ? 'Identify the largest element in a trace and compare its request and render timing with another page in this group.'
            : def.name === 'CLS'
              ? 'Record layout shifts during loading and inspect which elements changed size before reserving space.'
              : 'Record a slow interaction and check whether input delay, handler work or painting accounts for the wait.'
        return [
          {
            template: g.template,
            metric: def.name,
            observed: measured.length,
            affected: affected.length,
            poor: affected.filter((r) => (r[key] ?? 0) > def.poor).length,
            exampleUrl: example.url,
            exampleP75: example[key],
            unit: def.unit,
            action,
          },
        ]
      }),
    )
    .sort((a, b) => b.affected - a.affected || b.poor - a.poor)
  return { formFactor, end, groups, rows, checks }
}
