import { z } from 'zod'
import type { Report } from '../model.js'
import { type Classification, classifyQuery } from './deep-search-classify.js'
import type { ReportDefinition, RunContext } from './shared.js'

export type AudienceMode = 'all' | 'human' | 'agent'
export const audienceInput = z
  .enum(['all', 'human', 'agent'])
  .optional()
  .describe(
    'all (default); human = drop queries classified as AI-agent; agent = keep only AI-agent queries',
  )

/** Per-run filter state, carried on the context under a symbol key. */
export type AudienceState = {
  mode: Exclude<AudienceMode, 'all'>
  reads: number
  keptRows: number
  excludedRows: number
  keptClicks: number
  excludedClicks: number
  keptImpressions: number
  excludedImpressions: number
  addedQueryDimension: boolean
}
export const AUDIENCE = Symbol.for('gwg-seo.audience')
type WithAudience = RunContext & { [AUDIENCE]?: AudienceState }

export function audienceState(ctx: RunContext): AudienceState | undefined {
  return (ctx as WithAudience)[AUDIENCE]
}

type FilterRow = {
  query?: string
  clicks: number
  impressions: number
}
/**
 * Classify each distinct query once (using its metrics summed across the rows
 * read) and keep the rows that match the requested audience. "human" keeps
 * human and uncertain queries; "agent" keeps only confident agent queries.
 */
export function filterByAudience<T extends FilterRow>(
  rows: T[],
  state: AudienceState,
) {
  const sums = new Map<string, { clicks: number; impressions: number }>()
  for (const r of rows) {
    const q = r.query ?? ''
    const s = sums.get(q) ?? { clicks: 0, impressions: 0 }
    s.clicks += r.clicks
    s.impressions += r.impressions
    sums.set(q, s)
  }
  const verdict = new Map<string, Classification>()
  for (const [q, m] of sums) verdict.set(q, classifyQuery(q, m))
  const kept: T[] = []
  state.reads++
  for (const r of rows) {
    const audience = verdict.get(r.query ?? '')?.audience ?? 'uncertain'
    const keep =
      state.mode === 'agent' ? audience === 'agent' : audience !== 'agent'
    if (keep) {
      kept.push(r)
      state.keptRows++
      state.keptClicks += r.clicks
      state.keptImpressions += r.impressions
    } else {
      state.excludedRows++
      state.excludedClicks += r.clicks
      state.excludedImpressions += r.impressions
    }
  }
  return kept
}

const round = (n: number) => Math.round(n * 100) / 100

/**
 * Add an optional `audience` input to a Search Console report. When set to
 * human or agent, every Search Console read made by the report is filtered
 * through the query classifier, and the result records what was excluded.
 */
export function withAudienceInput(
  definition: ReportDefinition,
): ReportDefinition {
  const schema = (definition.schema as unknown as z.ZodObject).extend({
    audience: audienceInput,
  })
  return {
    ...definition,
    description: `${definition.description} Optional audience filter separates human from AI-agent queries.`,
    schema,
    run: async (input, ctx) => {
      const { audience, ...rest } = input as { audience?: AudienceMode }
      if (!audience || audience === 'all') return definition.run(rest, ctx)
      const state: AudienceState = {
        mode: audience,
        reads: 0,
        keptRows: 0,
        excludedRows: 0,
        keptClicks: 0,
        excludedClicks: 0,
        keptImpressions: 0,
        excludedImpressions: 0,
        addedQueryDimension: false,
      }
      const result: Report = await definition.run(rest, {
        ...ctx,
        [AUDIENCE]: state,
      } as WithAudience)
      if (result.data && typeof result.data === 'object')
        (result.data as Record<string, unknown>).audienceFilter = {
          mode: audience,
          searchConsoleReads: state.reads,
          keptRows: state.keptRows,
          excludedRows: state.excludedRows,
          keptClicks: round(state.keptClicks),
          excludedClicks: round(state.excludedClicks),
          keptImpressions: round(state.keptImpressions),
          excludedImpressions: round(state.excludedImpressions),
          note: 'Counts sum every Search Console read in this report (for example current and previous windows).',
        }
      const reasons = [
        audience === 'human'
          ? `Audience filter: queries classified as AI-agent were excluded (${state.excludedRows} rows, ${round(state.excludedImpressions)} impressions). Uncertain queries were kept. Classification is a heuristic; see search.agent-queries for the signals.`
          : `Audience filter: only queries classified as AI-agent were kept (${state.excludedRows} rows, ${round(state.excludedImpressions)} impressions excluded). Classification is a heuristic; see search.agent-queries for the signals.`,
      ]
      if (state.addedQueryDimension)
        reasons.push(
          'Filtering needed the query dimension, so page and date totals exclude anonymized queries and can be lower than unfiltered totals.',
        )
      result.coverage.reasons = [
        ...new Set([...result.coverage.reasons, ...reasons]),
      ]
      if (result.coverage.status === 'complete')
        result.coverage.status = 'partial'
      return result
    },
  }
}
