import { z } from 'zod'
import {
  dateRange,
  GENERATIVE_AI_START,
  searchConsole,
  searchConsoleAi,
} from '../google.js'
import { failure, GwgError, report } from '../model.js'
import {
  aiSeries,
  analyzeAiFeatures,
  validateAiPages,
} from './search-ai-analysis.js'
import {
  addDays,
  daysBetween,
  define,
  isoDay,
  previousWindow,
  resolveWindow,
  site,
  window,
} from './shared.js'

/*
 * AI features traffic: clicks and impressions Google attributes to its
 * generative AI features in Search (AI Overviews and AI Mode, combined), from
 * the Search Analytics API's `scope: "generativeAi"`, compared with the
 * property's overall Search traffic for the same pages.
 */

export const reports = [
  define({
    id: 'search.ai-features',
    category: 'ai',
    requires: ['google-search-console'],
    description:
      'Clicks, impressions and CTR from Google AI Overviews and AI Mode (combined) per page, from Search Console’s generative AI data: which pages earn AI clicks, which are shown in AI answers but rarely clicked, and which are declining, with each page’s AI share of its Search impressions. Data starts May 18, 2026; Google gives no query breakdown or position for AI features.',
    schema: z.strictObject({
      site,
      ...window,
      maxRows: z
        .number()
        .int()
        .min(1)
        .max(10000)
        .optional()
        .describe('Maximum page rows per scope and window (default 5000)'),
      minImpressions: z
        .number()
        .int()
        .min(1)
        .max(1_000_000_000)
        .optional()
        .describe(
          'AI impressions a page needs before it is judged (default 50)',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .describe(
          'Maximum items per ranked table (default 25), subject to the output safety limit.',
        ),
    }),
    run: async (input, ctx) => {
      const reasons = [
        'AI Overviews and AI Mode are reported together for Web Search. Google provides no query-level breakdown and no average position for AI features.',
        'Search Console records clicks and impressions in Pacific Time. Measure sessions, events and assistant referral traffic separately in GA4.',
        'Totals sum observed page rows. Search Console may omit rows. Daily property aggregation can differ from page sums. Overall Web already includes these AI features.',
        `Generative AI data is available from ${GENERATIVE_AI_START}.`,
      ]
      // Validate before deriving defaults or trimming, so an invalid date
      // cannot be silently normalized into another reporting window.
      for (const day of [input.startDate, input.endDate])
        if (day !== undefined) dateRange(day, day)
      const w = resolveWindow(input, ctx)
      const today = isoDay(ctx.now ?? new Date())
      if (w.endDate > today || w.endDate < GENERATIVE_AI_START)
        throw new GwgError(
          'INVALID_DATE',
          `Choose an end date from ${GENERATIVE_AI_START} through ${today}.`,
        )
      if (w.startDate < GENERATIVE_AI_START) {
        reasons.push(
          `The window was trimmed to start on ${GENERATIVE_AI_START}, the first date Google serves AI feature data.`,
        )
        w.startDate = GENERATIVE_AI_START
        w.days = daysBetween(w.startDate, w.endDate)
      }
      const p = previousWindow(w)
      const recent = w.endDate > addDays(today, -3)
      const hasPrevious = p.startDate >= GENERATIVE_AI_START && !recent
      if (recent)
        reasons.push(
          'Recent dates may not be final. Period changes are withheld. End the report at least three days ago for a comparison.',
        )
      else if (!hasPrevious)
        reasons.push(
          'The previous equal window starts before AI feature data exists, so declines are not compared.',
        )
      const scope = { site: input.site, searchType: 'web' as const }
      const current = { startDate: w.startDate, endDate: w.endDate }
      const previous = hasPrevious
        ? { startDate: p.startDate, endDate: p.endDate }
        : null
      const maxRows = input.maxRows ?? 5000
      const base = { ...scope, maxRows }
      const g = ctx.google
      const aiNow = await searchConsoleAi(
        { ...base, ...current, dimensions: ['page'] },
        g,
      )
      const failedSources: string[] = []
      const optional = async <T>(label: string, call: () => Promise<T>) => {
        try {
          return await call()
        } catch (error) {
          reasons.push(
            `${label} unavailable (${failure(error).code}). Retry before comparing this series.`,
          )
          failedSources.push(label)
          return null
        }
      }
      const [aiBefore, daily, overall] = aiNow.rows.length
        ? await Promise.all([
            previous
              ? optional('Previous AI pages', () =>
                  searchConsoleAi(
                    { ...base, ...previous, dimensions: ['page'] },
                    g,
                  ),
                )
              : null,
            optional('Daily AI series', () =>
              searchConsoleAi(
                { ...base, ...current, dimensions: ['date'], maxRows: 500 },
                g,
              ),
            ),
            optional('Overall Web pages', () =>
              searchConsole({ ...base, ...current, dimensions: ['page'] }, g),
            ),
          ])
        : [null, null, null]
      const toPages = (
        rows: { keys: string[]; clicks: number; impressions: number }[],
      ) =>
        rows.map((x) => ({
          page: x.keys[0] ?? '',
          clicks: x.clicks,
          impressions: x.impressions,
        }))
      const options = {
        ai: toPages(aiNow.rows),
        periods: {
          current: { ...current, ...scope },
          previous: previous ? { ...previous, ...scope } : null,
          overall: overall ? { ...current, ...scope } : null,
        },
        previousAi: aiBefore ? toPages(aiBefore.rows) : null,
        overall: overall ? toPages(overall.data.rows) : null,
        daily: daily
          ? daily.rows.map((d) => ({
              date: d.keys[0] ?? '',
              clicks: d.clicks,
              impressions: d.impressions,
            }))
          : null,
        capped: {
          ai: aiNow.truncated,
          previousAi: aiBefore?.truncated,
          overall: overall?.data.atRowLimit === true,
        },
        minImpressions: input.minImpressions,
        limit: input.limit,
      }
      if (overall?.data.excludedRows) {
        options.overall = null
        failedSources.push('Overall Web pages')
        reasons.push(
          'Overall Web comparison omitted because blank or repeated keys made the supplied page rows ambiguous.',
        )
      }
      // A malformed optional series must not erase a valid primary result.
      // Validate each in isolation before it can affect comparisons.
      if (options.daily) {
        try {
          aiSeries(options.daily, current)
        } catch {
          options.daily = null
          failedSources.push('Daily AI series')
          reasons.push(
            'Invalid or duplicate daily AI dates or metrics were returned. The daily series was omitted.',
          )
        }
      }
      for (const key of ['previousAi', 'overall'] as const) {
        const data = options[key]
        if (!data) continue
        try {
          validateAiPages(data)
        } catch {
          options[key] = null
          const label =
            key === 'previousAi' ? 'Previous AI pages' : 'Overall Web pages'
          failedSources.push(label)
          reasons.push(
            `${label} omitted because Google returned invalid page rows.`,
          )
        }
      }
      const a = analyzeAiFeatures(options)
      reasons.push(...a.warnings)
      if (aiBefore?.truncated)
        reasons.push(
          'Previous AI page row limit reached. Comparison coverage may differ between windows.',
        )
      if (aiNow.truncated || overall?.data.atRowLimit === true)
        reasons.push('Row limit reached. Pages beyond it are not included.')
      if (a.medianIsZero)
        reasons.push(
          'The median AI CTR is zero, so no page is flagged as under-clicked.',
        )
      if (a.medianPageAiCtr === null)
        reasons.push(
          'No page met the impression floor. The median AI CTR is unavailable.',
        )
      const { findings, medianIsZero: _z, warnings: _w, ...result } = a
      const r = report(
        'search.ai-features',
        {
          site: input.site,
          window: w,
          previousWindow: previous,
          ...result,
          failedSources,
          requests:
            aiNow.requests +
            (aiBefore?.requests ?? 0) +
            (daily?.requests ?? 0) +
            (overall?.data.requests ?? 0),
        },
        reasons,
        findings,
      )
      if (failedSources.length)
        r.coverage.reasons.push(
          'Request counts cover completed responses only. Failed requests may also consume quota.',
        )
      if (!aiNow.rows.length) {
        r.coverage.status = 'unavailable'
        r.coverage.reasons.push(
          'Google returned no AI feature rows. Check eligibility, dates and property coverage. An empty result does not establish zero exposure.',
        )
      }
      // Bound serialization even at limit=1000 with long, escaped page URLs.
      // Preserve totals and list sizes, and trim only presentation.
      if (Buffer.byteLength(JSON.stringify(r, null, 2)) > 1_980_000) {
        r.coverage.reasons.push(
          'Ranked tables or findings shortened for the 2 MB output limit. Request a smaller batch.',
        )
        while (Buffer.byteLength(JSON.stringify(r, null, 2)) > 1_980_000) {
          const lists = [
            r.data.topPages,
            r.data.shownNotClicked,
            r.data.declining,
            r.findings,
          ].sort((a, b) => b.length - a.length)
          const longest = lists[0]
          if (!longest?.length)
            throw new GwgError(
              'OUTPUT_LIMIT',
              'Shorten the requested reporting period.',
            )
          longest.length = Math.floor(longest.length / 2)
        }
      }
      return r
    },
  }),
]
