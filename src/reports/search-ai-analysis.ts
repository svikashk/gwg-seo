import type { Finding } from '../model.js'
import { finding, median, pct } from './search-lib.js'
import { pctChange, ratio, round } from './shared.js'

/*
 * Pure analysis behind search.ai-features: no network, file or credential
 * access, so the same function runs in the CLI, MCP and the browser tool
 * (which feeds it a Search Console Generative AI report export).
 */

export type PageMetrics = { page: string; clicks: number; impressions: number }
export type DayMetrics = { date: string; clicks: number; impressions: number }
export type AiFeaturesInput = {
  /** AI-feature (generative AI) rows per page for the current period. */
  ai: PageMetrics[]
  /** AI-feature rows per page for the previous period, when available. */
  previousAi?: PageMetrics[] | null
  /** Overall Search rows per page for the current period, for AI share. */
  overall?: PageMetrics[] | null
  daily?: DayMetrics[] | null
  /** AI impressions a page needs before it is judged (default 50). */
  minImpressions?: number
  limit?: number
}

type Sum = { clicks: number; impressions: number }
const AI_MIN_IMPRESSIONS = 50

function byPage(rows: PageMetrics[] | null | undefined) {
  const m = new Map<string, Sum>()
  for (const r of rows ?? []) {
    const cur = m.get(r.page) ?? { clicks: 0, impressions: 0 }
    cur.clicks += r.clicks
    cur.impressions += r.impressions
    m.set(r.page, cur)
  }
  return m
}
const metrics = (v: Sum | undefined) => ({
  clicks: v?.clicks ?? 0,
  impressions: v?.impressions ?? 0,
  ctr: round(ratio(v?.clicks ?? 0, v?.impressions ?? 0), 4),
})
function total(m: Map<string, Sum>) {
  let clicks = 0
  let impressions = 0
  for (const v of m.values()) {
    clicks += v.clicks
    impressions += v.impressions
  }
  return { clicks, impressions, ctr: round(ratio(clicks, impressions), 4) }
}

export function analyzeAiFeatures(input: AiFeaturesInput) {
  const min = input.minImpressions ?? AI_MIN_IMPRESSIONS
  const limit = input.limit ?? 25
  const now = byPage(input.ai)
  const hasPrevious =
    Array.isArray(input.previousAi) && input.previousAi.length > 0
  const before = byPage(input.previousAi)
  const hasOverall = Array.isArray(input.overall) && input.overall.length > 0
  const all = byPage(input.overall)
  const aiTotal = total(now)
  const aiPrevious = hasPrevious ? total(before) : null
  const overallTotal = hasOverall ? total(all) : null

  const pages = [...now.entries()].map(([page, v]) => {
    const ai = metrics(v)
    const o = all.get(page)
    const prev = before.has(page) ? metrics(before.get(page)) : null
    return {
      page,
      ai,
      overall: o ? { clicks: o.clicks, impressions: o.impressions } : null,
      aiShareOfImpressions:
        hasOverall && o?.impressions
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
          missedClicks: Math.round(r.ai.impressions * medianCtr - r.ai.clicks),
        }))
        .sort((a, b) => b.missedClicks - a.missedClicks)
        .slice(0, limit)
    : []

  const declining = hasPrevious
    ? [...before.entries()]
        .filter(([page, v]) => now.has(page) && v.impressions >= min)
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
          `AI impressions ${r.previousAi.impressions} to ${r.ai.impressions} and AI clicks ${r.previousAi.clicks} to ${r.ai.clicks} versus the previous period.`,
          'Compare the page’s overall Search clicks for the same periods to tell an AI-feature change from a ranking change, then check what changed on the page.',
        ),
      ),
  ]

  return {
    unmatched: {
      previousOnly: [...before.keys()].filter((p) => !now.has(p)).length,
      currentOnly: hasPrevious
        ? [...now.keys()].filter((p) => !before.has(p)).length
        : null,
    },
    totals: {
      ai: aiTotal,
      previousAi: aiPrevious,
      aiClicksChangePct:
        aiPrevious && now.size
          ? pctChange(aiPrevious.clicks, aiTotal.clicks)
          : null,
      aiImpressionsChangePct:
        aiPrevious && now.size
          ? pctChange(aiPrevious.impressions, aiTotal.impressions)
          : null,
      overall: overallTotal,
      aiShareOfImpressions: overallTotal?.impressions
        ? round(ratio(aiTotal.impressions, overallTotal.impressions), 4)
        : null,
      aiShareOfClicks: overallTotal?.clicks
        ? round(ratio(aiTotal.clicks, overallTotal.clicks), 4)
        : null,
    },
    medianPageAiCtr: round(medianCtr, 4),
    minImpressions: min,
    topPages: [...pages]
      .sort(
        (a, b) =>
          b.ai.clicks - a.ai.clicks || b.ai.impressions - a.ai.impressions,
      )
      .slice(0, limit),
    shownNotClicked,
    declining,
    daily: [...(input.daily ?? [])]
      .map((d) => ({ ...d, ctr: round(ratio(d.clicks, d.impressions), 4) }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    findings,
    medianIsZero: judged.length > 0 && !medianCtr,
  }
}
