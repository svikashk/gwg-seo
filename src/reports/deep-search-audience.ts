import { z } from 'zod'
import type { Report } from '../model.js'
import { type Audience, classifyQuery } from './deep-search-classify.js'
import type { ReportDefinition, RunContext } from './shared.js'

export type AudienceMode = 'all' | 'human' | 'agent'
export const audienceInput = z
  .enum(['all', 'human', 'agent'])
  .optional()
  .describe(
    'Compare wording only. The default all keeps every query. Human includes uncertain wording. Agent selects agent-like wording. Clicks never determine membership.',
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
  breakdown: {
    startDate: string
    endDate: string
    dimensions: string[]
    keptRows: number
    excludedRows: number
    keptClicks: number
    keptImpressions: number
    capped: boolean
    incomplete: boolean
  }[]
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
// A click change must not assign the same query to a different audience.
// Use the default wording score on every window and every dimension.
export function filterByAudience<T extends FilterRow>(
  rows: T[],
  state: AudienceState,
  scope: Pick<
    AudienceState['breakdown'][number],
    'startDate' | 'endDate' | 'dimensions' | 'capped' | 'incomplete'
  >,
) {
  const verdict = new Map<string, Audience>()
  const before = {
    clicks: state.keptClicks,
    impressions: state.keptImpressions,
  }
  const kept: T[] = []
  state.reads++
  for (const r of rows) {
    const q = r.query ?? ''
    const audience = verdict.get(q) ?? classifyQuery(q).audience
    verdict.set(q, audience)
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
  state.breakdown.push({
    ...scope,
    keptRows: kept.length,
    excludedRows: rows.length - kept.length,
    keptClicks: round(state.keptClicks - before.clicks),
    keptImpressions: round(state.keptImpressions - before.impressions),
  })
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
    description: `${definition.description} Optional audience filter uses query wording alone.`,
    schema,
    run: async (input, ctx) => {
      const { audience, ...rest } = input as { audience?: AudienceMode }
      const run = async (context: RunContext) => {
        const out = await definition.run(rest, context)
        if (out.data && typeof out.data === 'object') {
          const data = out.data as Record<string, unknown>
          data.searchType ??=
            (rest as { searchType?: string }).searchType ?? 'web'
        }
        return out
      }
      if (!audience || audience === 'all') return run(ctx)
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
        breakdown: [],
      }
      const result: Report = await run({
        ...ctx,
        [AUDIENCE]: state,
      } as WithAudience)
      if (result.data && typeof result.data === 'object')
        (result.data as Record<string, unknown>).audienceFilter = {
          mode: audience,
          basis: 'query-wording-v1',
          byRead: state.breakdown.sort(
            (a, b) =>
              a.startDate.localeCompare(b.startDate) ||
              a.endDate.localeCompare(b.endDate) ||
              a.dimensions.join(',').localeCompare(b.dimensions.join(',')),
          ),
          searchConsoleReads: state.reads,
          keptRows: state.keptRows,
          excludedRows: state.excludedRows,
          keptClicks: round(state.keptClicks),
          excludedClicks: round(state.excludedClicks),
          keptImpressions: round(state.keptImpressions),
          excludedImpressions: round(state.excludedImpressions),
          note: 'Counts sum successful reads, which can cover the same visits multiple times. Use byRead for one window and dimension set. Filters use wording only so clicks cannot change membership.',
        }
      const reasons = [
        audience === 'human'
          ? `Audience filter: agent-like query patterns were excluded (${state.excludedRows} rows, ${round(state.excludedImpressions)} impressions). Uncertain queries were kept. Wording alone cannot identify a visitor. Compare the wordingOnly estimate in search.agent-queries.`
          : `Audience filter: only agent-like query patterns were kept (${state.excludedRows} rows, ${round(state.excludedImpressions)} impressions excluded). Wording alone cannot identify a visitor. Compare the wordingOnly estimate in search.agent-queries.`,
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
