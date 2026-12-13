import { z } from 'zod'
import {
  type AnalyticsFilter,
  type AnalyticsRow,
  type AnalyticsSearchType,
  BRANDED_CLASSIFICATION_START,
  googleErrorStatus,
  searchAnalytics,
} from '../google.js'
import { type Finding, GwgError, report } from '../model.js'
import {
  analyzeBrandedSplit,
  analyzeHourly,
  brandTermsRegex,
  byKey,
  delta,
  type KeyedMetrics,
  sumMetrics,
} from './search-gsc-analysis.js'
import { finding } from './search-lib.js'
import {
  addDays,
  daysBetween,
  define,
  previousWindow,
  type RunContext,
  ratio,
  resolveWindow,
  round,
  site,
  window,
} from './shared.js'

/*
 * Search Console breakdowns the plain query/page reports cannot give:
 * branded vs non-branded demand, traffic per search surface, rich result
 * (search appearance) types, and fresh hourly data.
 */

const limit = z.number().int().min(1).max(1000).optional()
const rowCap = z
  .number()
  .int()
  .min(1)
  .max(10000)
  .optional()
  .describe('Search Console rows to read per request (default 5000)')

const keyed = (rows: AnalyticsRow[], index = 0): KeyedMetrics[] =>
  rows.map((r) => ({
    key: r.keys[index] ?? '',
    clicks: r.clicks,
    impressions: r.impressions,
    position: r.position,
  }))

const surfaceDay = z.iso.date()
const SURFACES: AnalyticsSearchType[] = [
  'web',
  'image',
  'video',
  'news',
  'discover',
  'googleNews',
  'webMultimodal',
]
const NO_QUERY: AnalyticsSearchType[] = ['discover', 'googleNews']
const SURFACE_LABEL: Record<AnalyticsSearchType, string> = {
  web: 'Search results, type Web',
  image: 'Search results, type Image',
  video: 'Search results, type Video',
  news: 'Search results, type News',
  discover: 'Discover',
  googleNews: 'Google News',
  webMultimodal: 'Search results (multimodal)',
}

// Keep independent successful reads on provider interruptions. Never put a
// transport message, request URL or response body in an exported failure.
function surfaceFailure(
  error: unknown,
  surface: AnalyticsSearchType,
  read: 'daily' | 'pages',
) {
  const status = googleErrorStatus(error)
  const rejected = status === 400 && surface !== 'web'
  const transient =
    status === 408 || status === 429 || (status !== undefined && status >= 500)
  const invalid =
    error instanceof GwgError &&
    ['GOOGLE_LIMIT', 'GOOGLE_RESPONSE'].includes(error.code)
  const connection =
    error instanceof TypeError ||
    (error instanceof Error &&
      ['TimeoutError', 'AbortError'].includes(error.name))
  if (!rejected && !transient && !invalid && !connection) throw error
  const code = status ? `HTTP ${status}` : invalid ? error.code : 'CONNECTION'
  const recovery = rejected
    ? 'Check the request dates and search type support.'
    : invalid
      ? 'Check the response and try a narrower window.'
      : 'Check connectivity and quota. Retry this surface after the service recovers.'
  return { surface, read, code, recovery }
}

function dateCoverage(
  start: string,
  days: number,
  observed: Map<string, AnalyticsRow | null>,
) {
  const missing = Array.from({ length: days }, (_, i) =>
    addDays(start, i),
  ).filter((d) => !observed.get(d))
  return { missingCount: missing.length, firstMissing: missing.slice(0, 7) }
}

async function brandedRun(
  input: {
    site: string
    startDate?: string
    endDate?: string
    brandTerms?: string[]
    limit?: number
    maxRows?: number
  },
  ctx: RunContext,
) {
  const reasons = [
    `Google's branded classification covers data from ${BRANDED_CLASSIFICATION_START} onward.`,
  ]
  const w = resolveWindow(input, ctx)
  if (w.endDate < BRANDED_CLASSIFICATION_START)
    throw new GwgError(
      'INVALID_DATE',
      `Choose dates on or after ${BRANDED_CLASSIFICATION_START} or use search.segment-trends with queryGroups.`,
    )
  if (w.startDate < BRANDED_CLASSIFICATION_START) {
    reasons.push(
      `The window was trimmed to start on ${BRANDED_CLASSIFICATION_START}, the first date Google classifies queries as branded or non-branded.`,
    )
    w.startDate = BRANDED_CLASSIFICATION_START
    if (w.endDate < w.startDate) w.endDate = w.startDate
    w.days = daysBetween(w.startDate, w.endDate)
  }
  const p = previousWindow(w)
  const hasPrevious = p.startDate >= BRANDED_CLASSIFICATION_START
  if (!hasPrevious)
    reasons.push(
      'The previous equal window starts before branded classification exists, so changes are not compared.',
    )
  const g = ctx.google
  const maxRows = input.maxRows ?? 5000
  const windows = {
    window: { startDate: w.startDate, endDate: w.endDate, days: w.days },
    previousWindow: hasPrevious
      ? { startDate: p.startDate, endDate: p.endDate }
      : null,
  }
  const q = (
    win: { startDate: string; endDate: string },
    dimensions: ('query' | 'page' | 'brandedClassification')[],
    filters?: AnalyticsFilter[],
    rows = maxRows,
  ) =>
    searchAnalytics(
      {
        site: input.site,
        startDate: win.startDate,
        endDate: win.endDate,
        dimensions,
        filters,
        maxRows: rows,
      },
      g,
    )
  let requests = 0
  const [clsNow, clsBefore] = await Promise.all([
    q(w, ['brandedClassification'], undefined, 10),
    hasPrevious
      ? q(p, ['brandedClassification'], undefined, 10)
      : Promise.resolve(null),
  ])
  requests += clsNow.requests + (clsBefore?.requests ?? 0)
  const classOf = (rows: AnalyticsRow[]) => {
    const pick = (v: string) => {
      const selected = rows.filter((r) => r.keys[0] === v)
      return selected.length ? sumMetrics(selected) : null
    }
    return { branded: pick('BRANDED'), nonBranded: pick('NON_BRANDED') }
  }
  const native = clsNow.rows.some((r) =>
    ['BRANDED', 'NON_BRANDED'].includes(r.keys[0] ?? ''),
  )
  const matcher = brandTermsRegex(input.brandTerms ?? [])
  let truncated = false
  let droppedKeys = false
  let analysisInput: Parameters<typeof analyzeBrandedSplit>[0]
  let method: 'google-classification' | 'brand-terms'
  if (native) {
    method = 'google-classification'
    reasons.push(
      "Classified with Search Console's own brandedClassification dimension. Query and page tables come from separate reads and can exclude anonymous or capped rows.",
    )
    const nb: AnalyticsFilter[] = [
      {
        dimension: 'brandedClassification',
        operator: 'equals',
        expression: 'NON_BRANDED',
      },
    ]
    const [qNow, qBefore, pNow, pBefore, aNow, aBefore] = await Promise.all([
      q(w, ['query'], nb),
      hasPrevious ? q(p, ['query'], nb) : Promise.resolve(null),
      q(w, ['page'], nb),
      hasPrevious ? q(p, ['page'], nb) : Promise.resolve(null),
      q(w, ['page']),
      hasPrevious ? q(p, ['page']) : Promise.resolve(null),
    ])
    for (const r of [qNow, qBefore, pNow, pBefore, aNow, aBefore])
      if (r) {
        requests += r.requests
        truncated ||= r.truncated
      }
    analysisInput = {
      site: input.site,
      current: classOf(clsNow.rows),
      previous: clsBefore ? classOf(clsBefore.rows) : null,
      nonBrandedQueries: {
        current: keyed(qNow.rows),
        previous: qBefore ? keyed(qBefore.rows) : null,
      },
      nonBrandedPages: {
        current: keyed(pNow.rows),
        previous: pBefore ? keyed(pBefore.rows) : null,
      },
      allPages: {
        current: keyed(aNow.rows),
        previous: aBefore ? keyed(aBefore.rows) : null,
      },
      limit: input.limit,
    }
  } else if (matcher) {
    method = 'brand-terms'
    reasons.push(
      'Google returned no branded classification rows, so queries were classified with your brandTerms instead. Totals count returned query and page pairs. Anonymous queries are omitted and page-level counting can differ from property totals.',
    )
    const [now, before] = await Promise.all([
      q(w, ['query', 'page']),
      hasPrevious ? q(p, ['query', 'page']) : Promise.resolve(null),
    ])
    requests += now.requests + (before?.requests ?? 0)
    truncated = now.truncated || !!before?.truncated
    const split = (rows: AnalyticsRow[]) => {
      const observed = rows.filter(
        (r) => r.keys[0]?.trim() && r.keys[1]?.trim(),
      )
      droppedKeys ||= observed.length !== rows.length
      const branded = observed.filter((r) => matcher.test(r.keys[0] ?? ''))
      const non = observed.filter((r) => !matcher.test(r.keys[0] ?? ''))
      return {
        totals: {
          branded: branded.length ? sumMetrics(branded) : null,
          nonBranded: non.length ? sumMetrics(non) : null,
        },
        nbQueries: keyed(non, 0),
        nbPages: keyed(non, 1),
        allPages: keyed(observed, 1),
      }
    }
    const a = split(now.rows)
    const b = before ? split(before.rows) : null
    analysisInput = {
      site: input.site,
      current: a.totals,
      previous: b?.totals ?? null,
      nonBrandedQueries: {
        current: a.nbQueries,
        previous: b?.nbQueries ?? null,
      },
      nonBrandedPages: { current: a.nbPages, previous: b?.nbPages ?? null },
      allPages: { current: a.allPages, previous: b?.allPages ?? null },
      limit: input.limit,
    }
  } else {
    const r = report(
      'search.branded-split',
      {
        site: input.site,
        method: null,
        ...windows,
        totals: null,
        topNonBrandedQueries: [],
        topNonBrandedPages: [],
        nonBrandedGrowthPages: [],
        requests,
      },
      reasons,
    )
    r.coverage.status = 'unavailable'
    r.coverage.reasons.push(
      'Google returned no branded classification rows for this property and window, and no brandTerms were given to classify queries. Pass brandTerms (your brand and product names) to classify queries yourself.',
    )
    return r
  }
  if (truncated)
    reasons.push('Row limit reached; queries and pages beyond it are left out.')
  for (const period of ['current', 'previous'] as const) {
    const pair = analysisInput[period]
    if (pair && (!pair.branded || !pair.nonBranded))
      reasons.push(
        `Missing classification rows in the ${period} window. The absent group and its change and share remain unknown.`,
      )
  }
  if (droppedKeys)
    reasons.push('Blank query or page keys were excluded from fallback counts.')
  const sampleOnly = method === 'brand-terms' && (truncated || droppedKeys)
  if (sampleOnly)
    reasons.push(
      'Incomplete query pairs can change the brand mix. I withheld changes and growth recommendations. Increase maxRows or narrow the period.',
    )
  const { findings, ...result } = analyzeBrandedSplit({
    ...analysisInput,
    incompletePairs: sampleOnly,
  })
  const splitReport = report(
    'search.branded-split',
    {
      site: input.site,
      method,
      totalsBasis:
        method === 'brand-terms' ? 'query-page-pairs' : 'native-classification',
      sampleOnly,
      ...windows,
      ...result,
      requests,
    },
    reasons,
    findings,
  )
  if (!analysisInput.current.branded && !analysisInput.current.nonBranded)
    splitReport.coverage.status = 'unavailable'
  return splitReport
}

export const reports = [
  define({
    id: 'search.branded-split',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Branded versus non-branded Search clicks, impressions, CTR and position for a window versus the previous one, with the top non-branded queries and pages and the pages whose growth comes from non-branded queries. Uses Search Console’s own branded classification (data from February 21, 2026), or your brand terms when Google has none.',
    schema: z.strictObject({
      site,
      ...window,
      brandTerms: z
        .array(z.string().min(1).max(100))
        .max(25)
        .optional()
        .describe(
          'Brand and product names, matched case-insensitively in query text. Used only when Google returns no branded classification.',
        ),
      maxRows: rowCap,
      limit,
    }),
    run: brandedRun,
  }),
  define({
    id: 'search.surfaces',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Clicks and impressions per Google surface (Web, Image, Video and News search results, Discover, Google News) for a window versus the previous one, each surface’s share of clicks, and its top pages. Data from the Search Console Search Analytics API.',
    schema: z.strictObject({
      site,
      ...window,
      surfaces: z
        .array(
          z.enum(SURFACES as [AnalyticsSearchType, ...AnalyticsSearchType[]]),
        )
        .min(1)
        .max(7)
        .optional()
        .describe('Surfaces to read (default all)'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Top pages per surface (default 10)'),
    }),
    run: async (input, ctx) => {
      const reasons = [
        'Surface totals are summed from daily rows, which Search Console aggregates by property.',
        'Discover and Google News have no query dimension and no average position, so their position is null.',
        'Share of clicks uses the daily rows returned for the selected surfaces. Check commonDays for shares on dates observed across all selected surfaces. Both exclude multimodal results because they may overlap with Web.',
      ]
      const w = resolveWindow(input, ctx)
      const p = previousWindow(w)
      const surfaces = [...new Set(input.surfaces ?? SURFACES)]
      const top = input.limit ?? 10
      const g = ctx.google
      let requests = 0
      const results = await Promise.all(
        surfaces.map(async (surface) => {
          let daily: Awaited<ReturnType<typeof searchAnalytics>>
          try {
            daily = await searchAnalytics(
              {
                site: input.site,
                startDate: p.startDate,
                endDate: w.endDate,
                dimensions: ['date'],
                searchType: surface,
                maxRows: 1000,
              },
              g,
            )
          } catch (error) {
            const failure = surfaceFailure(error, surface, 'daily')
            requests++
            return { surface, available: false as const, failure }
          }
          const pages = await searchAnalytics(
            {
              site: input.site,
              ...w,
              dimensions: ['page'],
              searchType: surface,
              maxRows: top,
            },
            g,
          ).catch((error) => ({
            requests: 1,
            rows: [],
            truncated: false,
            failure: surfaceFailure(error, surface, 'pages'),
          }))
          requests += daily.requests + pages.requests
          // Keep unambiguous dates. A duplicate would inflate sums and can
          // conceal a missing date even when the row count looks complete.
          const uniqueDays = new Map<string, AnalyticsRow | null>()
          for (const row of daily.rows) {
            const date = row.keys[0]
            if (
              !date ||
              date < p.startDate ||
              date > w.endDate ||
              !surfaceDay.safeParse(date).success
            )
              continue
            uniqueDays.set(date, uniqueDays.has(date) ? null : row)
          }
          const validDays = [...uniqueDays.values()].filter(
            (row) => row !== null,
          )
          if (validDays.length !== daily.rows.length)
            reasons.push(
              `${surface}: Excluded repeated, invalid or out-of-range dates from the daily totals.`,
            )
          const inWin = (from: string, to: string) =>
            validDays.filter(
              (r) => (r.keys[0] ?? '') >= from && (r.keys[0] ?? '') <= to,
            )
          const currentRows = inWin(w.startDate, w.endDate),
            previousRows = inWin(p.startDate, p.endDate)
          const current = sumMetrics(currentRows)
          const before = sumMetrics(previousRows)
          return {
            surface,
            available: true as const,
            uniqueDays,
            gaps: {
              current: dateCoverage(w.startDate, w.days, uniqueDays),
              previous: dateCoverage(p.startDate, w.days, uniqueDays),
            },
            failure: 'failure' in pages ? pages.failure : null,
            topPagesAtLimit: pages.truncated,
            current,
            previous: before,
            daysObserved: {
              current: currentRows.length,
              previous: previousRows.length,
            },
            change:
              currentRows.length === w.days && previousRows.length === w.days
                ? delta(before, current)
                : null,
            hasQueryData: !NO_QUERY.includes(surface),
            topPages: pages.rows.map((r) => ({
              page: r.keys[0] ?? '',
              clicks: r.clicks,
              impressions: r.impressions,
              ctr: round(r.ctr, 4),
              position: r.position === null ? null : round(r.position, 2),
            })),
          }
        }),
      )
      const denominator = results.reduce(
        (s, r) =>
          r.available && r.surface !== 'webMultimodal'
            ? s + r.current.clicks
            : s,
        0,
      )
      // A partial denominator can give the wrong impression about the mix.
      // Compare the same dates across every requested non-overlapping source.
      const included = results.filter((r) => r.surface !== 'webMultimodal')
      const dates = Array.from({ length: w.days }, (_, i) =>
        addDays(w.startDate, i),
      )
      const matched = included.length
        ? dates.filter((day) =>
            included.every((r) => r.available && r.uniqueDays.get(day)),
          )
        : []
      const clicks = included.map((r) => ({
        surface: r.surface,
        clicks:
          r.available && matched.length
            ? round(
                matched.reduce(
                  (sum, d) => sum + (r.uniqueDays.get(d)?.clicks ?? 0),
                  0,
                ),
                2,
              )
            : null,
      }))
      const matchedClicks = matched.length
        ? round(
            clicks.reduce((n, r) => n + (r.clicks ?? 0), 0),
            2,
          )
        : null
      const commonDays = {
        days: matched.length,
        requestedDays: w.days,
        totalClicks: matchedClicks,
        surfaces: clicks.map((r) => ({
          ...r,
          shareOfClicks:
            r.clicks !== null && matchedClicks
              ? round(r.clicks / matchedClicks, 4)
              : null,
        })),
      }
      if (included.length && matched.length < w.days)
        reasons.push(
          `Only ${matched.length} of ${w.days} current dates are shared across the selected non-overlapping surfaces. totalClicks and shareOfClicks use available observations only. See commonDays for matched coverage.`,
        )
      const failures = results.flatMap((r) => (r.failure ? [r.failure] : []))
      const findings: Finding[] = []
      const out = results.map((r) => {
        if (r.failure) {
          const { code, read, recovery } = r.failure
          const what = read === 'daily' ? 'request' : 'top-page breakdown'
          const message =
            code === 'HTTP 400'
              ? `Google rejected the ${what}`
              : `Could not read the ${what === 'request' ? 'daily totals' : what}`
          reasons.push(
            `${r.surface}: ${message} (${code}). ${recovery}${read === 'pages' ? ' Daily rows are retained.' : ''}`,
          )
        }
        if (!r.available) {
          return {
            surface: r.surface,
            label: SURFACE_LABEL[r.surface],
            available: false,
            current: null,
            previous: null,
            change: null,
            shareOfClicks: null,
            hasQueryData: !NO_QUERY.includes(r.surface),
            topPagesAvailable: false,
            topPagesAtLimit: false,
            topPages: [],
          }
        }
        if (r.daysObserved.current < w.days || r.daysObserved.previous < w.days)
          reasons.push(
            `${r.surface} has missing dates. Totals sum returned rows only and can understate activity.`,
          )
        const c = r.change
        if (
          c &&
          r.previous.clicks >= 20 &&
          c.clicksPct !== null &&
          c.clicksPct <= -30
        )
          findings.push(
            finding(
              'surface-clicks-drop',
              input.site,
              `${SURFACE_LABEL[r.surface]} clicks fell ${Math.abs(c.clicksPct)}% (${r.previous.clicks} to ${r.current.clicks}) versus the previous ${w.days} days.`,
              `In Search Console, open ${r.surface === 'discover' ? 'Performance > Discover' : r.surface === 'googleNews' ? 'Performance > Google News' : `Performance > Search results with Search type set to ${r.surface}`}, compare the two date ranges, and sort pages by click difference to see where the loss sits.`,
            ),
          )
        return {
          surface: r.surface,
          label: SURFACE_LABEL[r.surface],
          available: true,
          current: r.current,
          previous: r.previous,
          change: r.change,
          daysObserved: r.daysObserved,
          gaps: r.gaps,
          topPagesAvailable: !r.failure,
          topPagesAtLimit: r.topPagesAtLimit,
          shareOfClicks:
            r.surface === 'webMultimodal' ||
            !r.daysObserved.current ||
            !denominator
              ? null
              : round(ratio(r.current.clicks, denominator), 4),
          hasQueryData: r.hasQueryData,
          topPages: r.topPages,
        }
      })
      const rep = report(
        'search.surfaces',
        {
          site: input.site,
          window: { startDate: w.startDate, endDate: w.endDate, days: w.days },
          previousWindow: { startDate: p.startDate, endDate: p.endDate },
          totalClicks: round(denominator, 2),
          commonDays,
          failures,
          surfaces: out,
          requests,
        },
        reasons,
        findings,
      )
      if (
        !results.some(
          (r) =>
            r.available && (r.daysObserved.current || r.daysObserved.previous),
        )
      ) {
        rep.coverage.status = 'unavailable'
        rep.coverage.reasons.push(
          'No valid daily observations were available. Check failures, property access and dates.',
        )
      }
      return rep
    },
  }),
  define({
    id: 'search.appearance',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Clicks, impressions and CTR by search appearance (rich result types, video and other result features) for a window versus the previous one, with the top pages for the leading appearances and the appearance types that lost most of their impressions. Data from Search Console.',
    schema: z.strictObject({
      site,
      ...window,
      searchType: z.enum(['web', 'image', 'video', 'news']).optional(),
      topAppearances: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe('Appearances to break down by page (default 5)'),
      pagesPerAppearance: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Top pages per appearance (default 10)'),
      minImpressions: z
        .number()
        .int()
        .min(1)
        .max(1_000_000_000)
        .optional()
        .describe(
          'Previous-window impressions an appearance needs before a loss is flagged (default 100)',
        ),
    }),
    run: async (input, ctx) => {
      const reasons: string[] = []
      const notes = [
        'Google groups by search appearance on its own. Page lists use separate filters for leading appearances in the current window.',
        'Missing appearance types stay unknown. Only matched types can show a measured decline.',
      ]
      const w = resolveWindow(input, ctx)
      const p = previousWindow(w)
      const searchType = input.searchType ?? 'web'
      let requests = 0
      let stopped = false
      const failures: { read: string; code: string; recovery: string }[] = []
      const skipped: string[] = []
      // A 429 must prevent any subsequent calls. Keep each independent
      // observation even if a later request or response fails.
      const read = async (
        win: typeof w | typeof p,
        name: string,
        appearance?: string,
      ) => {
        if (stopped) {
          skipped.push(name)
          return null
        }
        let result: Awaited<ReturnType<typeof searchAnalytics>>
        try {
          requests++
          result = await searchAnalytics(
            {
              site: input.site,
              startDate: win.startDate,
              endDate: win.endDate,
              dimensions: [appearance ? 'page' : 'searchAppearance'],
              searchType,
              filters: appearance
                ? [
                    {
                      dimension: 'searchAppearance',
                      operator: 'equals',
                      expression: appearance,
                    },
                  ]
                : undefined,
              maxRows: appearance ? (input.pagesPerAppearance ?? 10) : 1000,
            },
            ctx.google,
          )
        } catch (error) {
          const status = googleErrorStatus(error)
          const auth = status === 401 || status === 403
          // Preserve the standard actionable auth error on the initial read.
          if (auth && requests === 1) throw error
          const { code, recovery } =
            auth || (status === 400 && appearance)
              ? {
                  code: `HTTP ${status}`,
                  recovery: auth
                    ? 'Check permissions and quota before retrying.'
                    : 'Check the appearance filter before retrying.',
                }
              : surfaceFailure(
                  error,
                  searchType,
                  appearance ? 'pages' : 'daily',
                )
          stopped = auth || status === 429
          failures.push({ read: name, code, recovery })
          reasons.push(`${name} unavailable (${code}). ${recovery}`)
          return null
        }
        const seen = new Map<string, AnalyticsRow | null>()
        for (const row of result.rows) {
          const key = row.keys[0]
          if (!key?.trim()) continue
          seen.set(key, seen.has(key) ? null : row)
        }
        const rows = [...seen.values()].filter(
          (r): r is AnalyticsRow => r !== null,
        )
        if (rows.length !== result.rows.length)
          reasons.push(
            `${name}: blank or repeated keys were excluded, including all copies of a repeated key.`,
          )
        if (result.truncated)
          reasons.push(`${name}: row limit reached. More results may exist.`)
        if (!rows.length) reasons.push(`${name}: no usable rows returned.`)
        return { rows, atLimit: result.truncated }
      }
      const now = await read(w, 'current')
      const before = await read(p, 'previous')
      const cur = byKey(keyed(now?.rows ?? []))
      const prev = byKey(keyed(before?.rows ?? []))
      const appearances = [...new Set([...cur.keys(), ...prev.keys()])]
        .map((appearance) => {
          const c = cur.get(appearance) ?? null
          const b = prev.get(appearance) ?? null
          return {
            appearance,
            current: c,
            previous: b,
            change: c ? delta(b, c) : null,
          }
        })
        .sort(
          (a, b) =>
            (b.current?.clicks ?? 0) - (a.current?.clicks ?? 0) ||
            (b.current?.impressions ?? 0) - (a.current?.impressions ?? 0) ||
            (b.previous?.impressions ?? 0) - (a.previous?.impressions ?? 0) ||
            (a.appearance < b.appearance ? -1 : 1),
        )
      const leading = appearances
        .filter((a) => (a.current?.impressions ?? 0) > 0)
        .slice(0, input.topAppearances ?? 5)
      if (appearances.some((a) => !a.current || !a.previous))
        reasons.push(
          'One or more appearances lack a matched observation. Their changes are unknown.',
        )
      const topPages = []
      for (const a of leading) {
        const list = await read(w, `pages for ${a.appearance}`, a.appearance)
        topPages.push({
          appearance: a.appearance,
          available: list !== null,
          atLimit: list?.atLimit ?? null,
          pages: (list?.rows ?? []).map((r) => ({
            page: r.keys[0] ?? '',
            clicks: r.clicks,
            impressions: r.impressions,
            ctr: round(r.ctr, 4),
            position: r.position === null ? null : round(r.position, 2),
          })),
        })
      }
      if (skipped.length)
        reasons.push(
          `${skipped.length} later reads were skipped after an access or quota error.`,
        )
      const min = input.minImpressions ?? 100
      const lost = appearances.filter(
        (a) =>
          a.previous &&
          a.current &&
          a.previous.impressions >= min &&
          a.current.impressions <= a.previous.impressions * 0.5,
      )
      const findings = lost.map((a) =>
        finding(
          'appearance-lost',
          input.site,
          `${a.appearance} impressions fell from ${a.previous?.impressions} to ${a.current?.impressions} (${a.change?.impressionsPct ?? -100}%) versus the previous ${w.days} days.`,
          `In Search Console Performance, open Search appearance, select ${a.appearance} and compare the two date ranges; then check the matching Enhancements report and run an affected page through the Rich Results Test to see whether the markup or eligibility changed.`,
        ),
      )
      const rep = report(
        'search.appearance',
        {
          site: input.site,
          searchType,
          window: { startDate: w.startDate, endDate: w.endDate, days: w.days },
          previousWindow: { startDate: p.startDate, endDate: p.endDate },
          appearances,
          topPages,
          lost: lost.map((a) => a.appearance),
          unobserved: appearances
            .filter((a) => !a.current)
            .map((a) => a.appearance),
          requests,
          readAvailable: { current: now !== null, previous: before !== null },
          atLimit: {
            current: now?.atLimit ?? null,
            previous: before?.atLimit ?? null,
          },
          failures,
          skipped,
        },
        reasons,
        findings,
        notes,
      )
      if (!appearances.length) rep.coverage.status = 'unavailable'
      return rep
    },
  }),
  define({
    id: 'search.hourly',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Hourly Search clicks and impressions for about the last 10 days: a typical hour-of-day profile, daily totals, and the latest 24 hours versus the same hours a week earlier, to catch fresh drops before daily data settles. Data from Search Console’s preliminary hourly data.',
    schema: z.strictObject({
      site,
      searchType: z
        .enum([
          'web',
          'image',
          'video',
          'news',
          'discover',
          'googleNews',
          'webMultimodal',
        ])
        .optional(),
      days: z
        .number()
        .int()
        .min(8)
        .max(10)
        .optional()
        .describe(
          'Days of hourly data to read (default 10, the most Google keeps)',
        ),
    }),
    run: async (input, ctx) => {
      const reasons = [
        'Hourly data covers only the most recent days and is preliminary; Google can revise it before the daily data is final.',
        'Hours are in the time zone Google reports (Pacific time), compared by clock time as written.',
      ]
      const now = ctx.now ?? new Date()
      const today = new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(now)
      const currentHour = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'America/Los_Angeles',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(now)
      const days = input.days ?? 10
      const startDate = addDays(today, -(days - 1))
      const result = await searchAnalytics(
        {
          site: input.site,
          startDate,
          endDate: today,
          dimensions: ['hour'],
          dataState: 'hourly_all',
          searchType: input.searchType ?? 'web',
          maxRows: days * 24 + 48,
        },
        ctx.google,
      )
      const a = analyzeHourly(
        result.rows
          .filter((r) => {
            const key = r.keys[0] ?? ''
            const date = key.slice(0, 10)
            if (
              /^\d{4}-\d{2}-\d{2}T/.test(key) &&
              (date < startDate || date > today)
            ) {
              reasons.push(
                'A timestamp outside the requested reporting dates was excluded.',
              )
              return false
            }
            const clock = key.slice(0, 13)
            const t = /(?:Z|[+-]..:..)$/.test(key) ? Date.parse(key) : NaN
            if (
              !(
                /^\d{4}-\d{2}-\d{2}T\d{2}$/.test(clock) &&
                clock >= `${today}T${currentHour}`
              ) &&
              !(Number.isFinite(t) && t + 3600000 > now.valueOf())
            )
              return true
            reasons.push('An unfinished reporting hour was excluded.')
            return false
          })
          .map((r) => ({
            hour: r.keys[0] ?? '',
            clicks: r.clicks,
            impressions: r.impressions,
          })),
        input.site,
      )
      if (a.skipped)
        reasons.push(
          `${a.skipped} rows had an unrecognized hour value and were left out.`,
        )
      if (a.repeatedHours.length)
        reasons.push(
          'Repeated Pacific clock labels are ambiguous. Their rows were excluded from totals and averages. Check repeatedHours and missingHours.',
        )
      if (a.latest24h && a.weekEarlier && !a.change)
        reasons.push(
          'Incomplete or repeated hours prevent a reliable comparison.',
        )
      if (a.latest24h && !a.weekEarlier)
        reasons.push(
          'Hourly data does not reach back a full week before the latest 24 hours, so no week-over-week comparison was made.',
        )
      const { findings, skipped: _s, ...data } = a
      const rep = report(
        'search.hourly',
        {
          site: input.site,
          searchType: input.searchType ?? 'web',
          requested: { startDate, endDate: today },
          ...data,
          requests: result.requests,
        },
        reasons,
        findings,
      )
      if (!a.daily.length) {
        rep.coverage.status = 'unavailable'
        rep.coverage.reasons.push(
          'No unambiguous completed hours remained for this window. Review the timestamps and try a later read.',
        )
      }
      return rep
    },
  }),
]
