import { z } from 'zod'
import {
  GENERATIVE_AI_START,
  searchConsole,
  searchConsoleAi,
} from '../google.js'
import { type Finding, report } from '../model.js'
import { finding, median, pct } from './search-lib.js'
import {
  define,
  pctChange,
  previousWindow,
  ratio,
  resolveWindow,
  round,
  site,
  window,
} from './shared.js'

/*
 * AI features traffic: clicks and impressions Google attributes to its
 * generative AI features in Search (AI Overviews and AI Mode, combined), from
 * the Search Analytics API's `scope: "generativeAi"`, compared with the
 * property's overall Search traffic for the same pages.
 */

type PageAi = { clicks: number; impressions: number; ctr: number }

const byPage = (
  rows: { keys: string[]; clicks: number; impressions: number }[],
) => {
  const m = new Map<string, { clicks: number; impressions: number }>()
  for (const r of rows) {
    const key = r.keys[0] ?? ''
    const cur = m.get(key) ?? { clicks: 0, impressions: 0 }
    cur.clicks += r.clicks
    cur.impressions += r.impressions
    m.set(key, cur)
  }
  return m
}
const metrics = (
  v: { clicks: number; impressions: number } | undefined,
): PageAi => ({
  clicks: v?.clicks ?? 0,
  impressions: v?.impressions ?? 0,
  ctr: round(ratio(v?.clicks ?? 0, v?.impressions ?? 0), 4),
})
const sum = (m: Map<string, { clicks: number; impressions: number }>) => {
  let clicks = 0
  let impressions = 0
  for (const v of m.values()) {
    clicks += v.clicks
    impressions += v.impressions
  }
  return { clicks, impressions, ctr: round(ratio(clicks, impressions), 4) }
}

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
      const min = input.minImpressions ?? 50
      const limit = input.limit ?? 25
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
      if (aiNow.truncated || overall.data.rows.length === maxRows)
        reasons.push('Row limit reached; pages beyond it are not included.')

      const now = byPage(aiNow.rows)
      const before = aiBefore ? byPage(aiBefore.rows) : new Map()
      const all = byPage(overall.data.rows)
      const aiTotal = sum(now)
      const aiPrevious = aiBefore ? sum(before) : null
      const overallTotal = sum(all)

      const pages = [...now.entries()].map(([page, v]) => {
        const ai = metrics(v)
        const o = all.get(page)
        const prev = aiBefore ? metrics(before.get(page)) : null
        return {
          page,
          ai,
          overall: { clicks: o?.clicks ?? 0, impressions: o?.impressions ?? 0 },
          aiShareOfImpressions: o?.impressions
            ? round(ratio(ai.impressions, o.impressions), 4)
            : null,
          previousAi: prev,
          aiClicksChangePct: prev ? pctChange(prev.clicks, ai.clicks) : null,
          aiImpressionsChangePct: prev
            ? pctChange(prev.impressions, ai.impressions)
            : null,
        }
      })

      const judged = pages.filter((r) => r.ai.impressions >= min)
      const medianCtr = median(judged.map((r) => r.ai.ctr))
      const shownNotClicked = medianCtr
        ? judged
            .filter((r) => r.ai.ctr < medianCtr * 0.5)
            .map((r) => ({
              ...r,
              missedClicks: Math.round(
                r.ai.impressions * medianCtr - r.ai.clicks,
              ),
            }))
            .sort((a, b) => b.missedClicks - a.missedClicks)
            .slice(0, limit)
        : []
      if (judged.length && !medianCtr)
        reasons.push(
          'The median AI CTR is zero, so no page is flagged as under-clicked.',
        )

      const declining = aiBefore
        ? [...before.entries()]
            .filter(([, v]) => v.impressions >= min)
            .map(([page, v]) => {
              const cur = metrics(now.get(page))
              const prev = metrics(v)
              return {
                page,
                ai: cur,
                previousAi: prev,
                clicksLost: prev.clicks - cur.clicks,
                impressionsLost: prev.impressions - cur.impressions,
                aiClicksChangePct: pctChange(prev.clicks, cur.clicks),
                aiImpressionsChangePct: pctChange(
                  prev.impressions,
                  cur.impressions,
                ),
              }
            })
            .filter(
              (r) =>
                (r.clicksLost >= 5 && (r.aiClicksChangePct ?? 0) <= -30) ||
                (r.aiImpressionsChangePct ?? 0) <= -30,
            )
            .sort(
              (a, b) =>
                b.impressionsLost - a.impressionsLost ||
                b.clicksLost - a.clicksLost,
            )
            .slice(0, limit)
        : []

      const findings: Finding[] = [
        ...shownNotClicked
          .slice(0, 15)
          .map((r) =>
            finding(
              'ai-shown-not-clicked',
              r.page,
              `Shown in AI features ${r.ai.impressions} times with ${pct(r.ai.ctr)} CTR, under half the site's median AI CTR (${pct(medianCtr)}).`,
              'Search the topic in Google, read the AI answer, and check whether the page states the answer, the proof and a reason to click in its first paragraph.',
            ),
          ),
        ...declining
          .slice(0, 15)
          .map((r) =>
            finding(
              'ai-traffic-declining',
              r.page,
              `AI impressions ${r.previousAi.impressions} to ${r.ai.impressions} and AI clicks ${r.previousAi.clicks} to ${r.ai.clicks} versus the previous window.`,
              'Compare the page’s overall Search clicks for the same windows to tell an AI-feature change from a ranking change, then check what changed on the page.',
            ),
          ),
      ]

      const r = report(
        'search.ai-features',
        {
          site: input.site,
          window: { startDate: w.startDate, endDate: w.endDate, days: w.days },
          previousWindow: hasPrevious
            ? { startDate: p.startDate, endDate: p.endDate }
            : null,
          totals: {
            ai: aiTotal,
            previousAi: aiPrevious,
            aiClicksChangePct: aiPrevious
              ? pctChange(aiPrevious.clicks, aiTotal.clicks)
              : null,
            aiImpressionsChangePct: aiPrevious
              ? pctChange(aiPrevious.impressions, aiTotal.impressions)
              : null,
            overall: overallTotal,
            aiShareOfImpressions: overallTotal.impressions
              ? round(ratio(aiTotal.impressions, overallTotal.impressions), 4)
              : null,
            aiShareOfClicks: overallTotal.clicks
              ? round(ratio(aiTotal.clicks, overallTotal.clicks), 4)
              : null,
          },
          medianPageAiCtr: round(medianCtr, 4),
          minImpressions: min,
          topPages: [...pages]
            .sort(
              (a, b) =>
                b.ai.clicks - a.ai.clicks ||
                b.ai.impressions - a.ai.impressions,
            )
            .slice(0, limit),
          shownNotClicked,
          declining,
          daily: daily.rows
            .map((d) => ({
              date: d.keys[0] ?? '',
              clicks: d.clicks,
              impressions: d.impressions,
              ctr: round(d.ctr, 4),
            }))
            .sort((a, b) => a.date.localeCompare(b.date)),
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
