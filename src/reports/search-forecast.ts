import { z } from 'zod'
import { failure, GwgError, report, webUrl } from '../model.js'
import { fetchRows, median, type Row } from './search-lib.js'
import { addDays, define, isoDay, round, site } from './shared.js'

/** Fit a robust weekly pattern to fully observed seven-day blocks. */
function estimate(weeks: number[][]) {
  return Array.from({ length: 7 }, (_, d) =>
    median(weeks.map((week) => week[d] as number)),
  )
}
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

function model(rows: Row[], start: string, weeks: number, horizon: number) {
  const byDate = new Map(rows.map((r) => [r.date, r.clicks]))
  if (
    byDate.size !== rows.length ||
    rows.some(
      (r) =>
        !r.date ||
        r.date < start ||
        r.date > addDays(start, 7 * weeks - 1) ||
        !z.iso.date().safeParse(r.date).success,
    )
  )
    throw new GwgError(
      'GOOGLE_RESPONSE',
      'Expected one row per observed date in the requested window.',
    )
  const complete: number[][] = []
  const incompleteWeeks: string[] = []
  const missing: string[] = []
  for (let w = 0; w < weeks; w++) {
    const dates = Array.from({ length: 7 }, (_, i) => addDays(start, w * 7 + i))
    const absent = dates.filter((date) => !byDate.has(date))
    if (absent.length) {
      incompleteWeeks.push(dates[0] as string)
      missing.push(...absent)
    } else complete.push(dates.map((date) => byDate.get(date) as number))
  }
  const coverage = { completeWeeks: complete.length, incompleteWeeks, missing }
  const last = complete.at(-1)
  if (
    !last ||
    complete.length < 4 ||
    incompleteWeeks.includes(addDays(start, 7 * (weeks - 1)))
  )
    return { ...coverage, forecast: null, holdout: null }
  const predicted = estimate(complete.slice(0, -1))
  const pattern = estimate(complete)
  const totals = complete.map(sum)
  const observed = sum(last)
  return {
    ...coverage,
    holdout: {
      startDate: addDays(start, 7 * (weeks - 1)),
      actualClicks: observed,
      predictedClicks: sum(predicted),
      absoluteError: Math.abs(observed - sum(predicted)),
      dailyMeanAbsoluteError: round(
        sum(predicted.map((x, i) => Math.abs(x - (last[i] as number)))) / 7,
      ),
    },
    forecast: {
      clicks: sum(pattern) * horizon,
      observedWeeklyRange: {
        low: Math.min(...totals),
        high: Math.max(...totals),
      },
      repeatingWeek: pattern.map((clicks, i) => ({
        firstDate: addDays(start, weeks * 7 + i),
        clicks,
      })),
    },
  }
}

export const forecast = define({
  id: 'search.forecast',
  category: 'search',
  requires: ['google-search-console'],
  description:
    'Project weekly clicks for specific pages or queries from observed weekday medians. Includes a last-week holdout, missing dates and assumptions.',
  schema: z.strictObject({
    site,
    pages: z.array(z.url().max(4096)).min(1).max(20).optional(),
    queries: z
      .array(z.string().trim().min(1).max(500))
      .min(1)
      .max(20)
      .optional(),
    searchType: z.enum(['web', 'image', 'video', 'news']).optional(),
    endDate: z.iso.date().optional(),
    historyWeeks: z.number().int().min(4).max(16).optional(),
    horizonWeeks: z.number().int().min(1).max(13).optional(),
  }),
  run: async (input, ctx) => {
    if (!!input.queries === !!input.pages)
      throw new GwgError('INVALID_INPUT', 'Provide either queries or pages.')
    const latest = addDays(isoDay(ctx.now ?? new Date()), -3)
    const endDate = input.endDate ?? latest
    if (endDate > latest)
      throw new GwgError(
        'INVALID_DATE',
        'Choose an end date at least three days ago to reduce reporting lag.',
      )
    const weeks = input.historyWeeks ?? 8
    const horizon = input.horizonWeeks ?? 4
    const startDate = addDays(endDate, 1 - weeks * 7)
    const dimension = input.pages ? 'page' : 'query'
    const targets = [...new Set(input.pages ?? input.queries)]
    if (input.pages) for (const target of targets) webUrl(target)
    const reasons = [
      'For each weekday, repeat its median clicks from complete seven-day blocks. At least four complete weeks including the last are required. Missing dates remain unknown.',
      'The holdout uses all earlier complete weeks to predict the last week. The observed weekly range describes history only. The projection assumes stable visibility, demand and CTR with no trend or annual adjustment.',
      'Individual filters can omit anonymized activity. Pages and queries may overlap. Do not sum these scenarios as a site forecast.',
    ]
    const results = []
    const failures = []
    for (const target of targets) {
      try {
        const read = await fetchRows(ctx, {
          site: input.site,
          searchType: input.searchType,
          window: { startDate, endDate },
          dimensions: ['date'],
          filters: [{ dimension, operator: 'equals', expression: target }],
          maxRows: 120,
        })
        const result = model(read.rows, startDate, weeks, horizon)
        reasons.push(...read.reasons)
        results.push({ target, ...result })
      } catch (error) {
        failures.push({ target, code: failure(error).code })
      }
    }
    if (failures.length)
      reasons.push(
        'Some series failed. Inspect failures and check Google authorization and quota before retrying.',
      )
    const projected = results.filter((x) => x.forecast).length
    if (projected < results.length)
      reasons.push(
        'Some series lack enough complete recent history. Inspect missing dates before using a forecast.',
      )
    const output = report(
      'search.forecast',
      {
        site: input.site,
        dimension,
        searchType: input.searchType ?? 'web',
        history: { startDate, endDate, weeks },
        projection: {
          startDate: addDays(endDate, 1),
          endDate: addDays(endDate, horizon * 7),
          weeks: horizon,
        },
        projected,
        results,
        failures,
      },
      reasons,
    )
    if (!projected) output.coverage.status = 'unavailable'
    return output
  },
})
