import { z } from 'zod'
import {
  GENERATIVE_AI_START,
  searchConsole,
  searchConsoleAi,
} from '../google.js'
import { GwgError, report } from '../model.js'
import { analyzeAiFeatures } from './search-ai-analysis.js'
import {
  define,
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
        .describe('Rows to read per request (default 5000)'),
      minImpressions: z
        .number()
        .int()
        .min(1)
        .max(1_000_000_000)
        .optional()
        .describe(
          'AI impressions a page needs before it is judged (default 50)',
        ),
      limit: z.number().int().min(1).max(1000).optional(),
    }),
    run: async (input, ctx) => {
      const reasons = [
        'AI Overviews and AI Mode are reported together; Google does not split them.',
        'Google provides no query-level breakdown and no average position for AI features.',
        `Generative AI data is available from ${GENERATIVE_AI_START}.`,
      ]
      const w = resolveWindow(input, ctx)
      if (w.endDate < GENERATIVE_AI_START)
        throw new GwgError(
          'INVALID_DATE',
          `Choose a window including data on or after ${GENERATIVE_AI_START}.`,
        )
      if (w.startDate < GENERATIVE_AI_START) {
        reasons.push(
          `The window was trimmed to start on ${GENERATIVE_AI_START}, the first date Google serves AI feature data.`,
        )
        w.startDate = GENERATIVE_AI_START
        if (w.endDate < w.startDate) w.endDate = w.startDate
        w.days =
          Math.round(
            (Date.parse(`${w.endDate}T00:00:00Z`) -
              Date.parse(`${w.startDate}T00:00:00Z`)) /
              86_400_000,
          ) + 1
      }
      const p = previousWindow(w)
      const hasPrevious = p.startDate >= GENERATIVE_AI_START
      if (!hasPrevious)
        reasons.push(
          'The previous equal window starts before AI feature data exists, so declines are not compared.',
        )
      const maxRows = input.maxRows ?? 5000
      const g = ctx.google
      const [aiNow, aiBefore, daily, overall] = await Promise.all([
        searchConsoleAi(
          { site: input.site, ...w, dimensions: ['page'], maxRows },
          g,
        ),
        hasPrevious
          ? searchConsoleAi(
              {
                site: input.site,
                startDate: p.startDate,
                endDate: p.endDate,
                dimensions: ['page'],
                maxRows,
              },
              g,
            )
          : Promise.resolve(null),
        searchConsoleAi(
          { site: input.site, ...w, dimensions: ['date'], maxRows: 500 },
          g,
        ),
        searchConsole(
          {
            site: input.site,
            startDate: w.startDate,
            endDate: w.endDate,
            dimensions: ['page'],
            maxRows,
          },
          g,
        ),
      ])
      reasons.push(
        'Totals sum observed page rows and may differ from the daily property series. Declines require observations in both windows.',
      )
      if (aiBefore?.truncated)
        reasons.push(
          'Previous AI page row limit reached. Comparison coverage may differ between windows.',
        )
      if (aiNow.truncated || overall.data.rows.length === maxRows)
        reasons.push('Row limit reached; pages beyond it are not included.')

      const toPages = (
        rows: { keys: string[]; clicks: number; impressions: number }[],
      ) =>
        rows.map((x) => ({
          page: x.keys[0] ?? '',
          clicks: x.clicks,
          impressions: x.impressions,
        }))
      const a = analyzeAiFeatures({
        ai: toPages(aiNow.rows),
        previousAi: aiBefore ? toPages(aiBefore.rows) : null,
        overall: toPages(overall.data.rows),
        daily: daily.rows.map((d) => ({
          date: d.keys[0] ?? '',
          clicks: d.clicks,
          impressions: d.impressions,
        })),
        minImpressions: input.minImpressions,
        limit: input.limit,
      })
      if (aiBefore?.truncated || aiNow.truncated) {
        a.totals.aiClicksChangePct = null
        a.totals.aiImpressionsChangePct = null
      }
      if (aiNow.truncated || overall.data.rows.length === maxRows) {
        a.totals.aiShareOfImpressions = null
        a.totals.aiShareOfClicks = null
      }
      if (a.medianIsZero)
        reasons.push(
          'The median AI CTR is zero, so no page is flagged as under-clicked.',
        )
      const { findings, medianIsZero: _z, ...result } = a
      const r = report(
        'search.ai-features',
        {
          site: input.site,
          window: { startDate: w.startDate, endDate: w.endDate, days: w.days },
          previousWindow: hasPrevious
            ? { startDate: p.startDate, endDate: p.endDate }
            : null,
          ...result,
          requests:
            aiNow.requests +
            (aiBefore?.requests ?? 0) +
            daily.requests +
            overall.data.requests,
        },
        reasons,
        findings,
      )
      if (!aiNow.rows.length) {
        r.coverage.status = 'unavailable'
        r.coverage.reasons.push(
          'Google returned no AI feature rows. It omits rows when a property has no AI Overview or AI Mode impressions in the period; that is not an error.',
        )
      }
      return r
    },
  }),
]
