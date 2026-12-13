import { z } from 'zod'
import { GwgError, report } from '../model.js'
import {
  analyzeLinkRows,
  analyzeRankingRows,
  parseObservationRows,
} from './export-analysis.js'
import { compareGapExports } from './gap-analysis.js'
import { isoDay, type RunContext } from './shared.js'

const scope = {
  source: z.string().trim().min(1).max(120),
  observedOn: z.iso.date(),
}
const csv = z.string().min(1).max(2_000_000)
export const linkExport = z.strictObject({
  ...scope,
  csv: csv.describe(
    'Offline CSV or TSV with source,target,anchor,rel and optional target_status. For dated referring host ratings add rating_host,rating_date and either ahrefs_dr or semrush_as. One metric and date per file. Up to 10,000 observations.',
  ),
})
export const rankingExport = z.strictObject({
  ...scope,
  market: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe('One search engine, location, language and device.'),
  csv: csv.describe(
    'Offline CSV or TSV with keyword,url,position. Optional monthly_volume,ctr_low_pct,ctr_high_pct per row. Up to 10,000 observations.',
  ),
})
type Settings = {
  allowPaid?: boolean
  dryRun?: boolean
  provider?: string
  locationCode?: number
  languageCode?: string
}
function supplied<T>(
  settings: Settings,
  observedOn: string,
  ctx: RunContext,
  calculate: () => T,
) {
  if (
    settings.allowPaid ||
    settings.dryRun ||
    settings.provider !== undefined ||
    settings.locationCode !== undefined ||
    settings.languageCode !== undefined
  )
    throw new GwgError(
      'INVALID_INPUT',
      'For offline analysis, omit dryRun, provider and live market codes. Leave allowPaid false.',
    )
  if (observedOn > isoDay(ctx.now ?? new Date()))
    throw new GwgError(
      'INVALID_INPUT',
      'Use an observation date through today (UTC).',
    )
  try {
    return calculate()
  } catch (e) {
    throw new GwgError(
      'INVALID_INPUT',
      e instanceof Error ? e.message : 'Check the CSV export.',
    )
  }
}
// Limit serialized rows separately so verbose URLs cannot consume the entire report.
function bounded<T>(rows: T[], limit: number, bytes: number) {
  const out = []
  for (const row of rows.slice(0, limit)) {
    bytes -= Buffer.byteLength(JSON.stringify(row, null, 2))
    if (bytes < 0) break
    out.push(row)
  }
  return out
}
const sourceNote =
  'Only supplied records were analyzed. The source, date and completeness are unverified. Hostnames exclude www and keep other subdomains separate. No URL was fetched.'
const local = { provider: 'supplied', costUsd: 0 }
export function suppliedLinks(
  target: string,
  input: z.infer<typeof linkExport>,
  settings: Settings,
  limit: number,
  ctx: RunContext,
) {
  const { csv, ...scope } = input
  const { summary, domains } = supplied(settings, scope.observedOn, ctx, () =>
    analyzeLinkRows(
      target,
      parseObservationRows(csv, ['source', 'target', 'anchor', 'rel']),
      scope.observedOn,
    ),
  )
  const shown = bounded(domains, limit, 1_100_000)
  const gaps = []
  if (shown.length < domains.length)
    gaps.push(
      `Only the first ${shown.length} referring hosts fit the requested limit or output budget. Totals use the entire file.`,
    )
  if (summary.knownOwnStatuses < summary.ownTargets)
    gaps.push(
      'Some destination statuses are unknown. Only supplied 404 and 410 responses flag a recovery check.',
    )
  if (summary.ratings?.missingHosts)
    gaps.push(
      `${summary.ratings.missingHosts} referring ${summary.ratings.missingHosts === 1 ? 'host has' : 'hosts have'} no supplied rating. Each range covers only hosts with an observation.`,
    )
  if (domains.some((d) => d.unknownRel))
    gaps.push('Some link attributes are unknown.')
  return report(
    'links.referring-domains',
    { target, ...local, scope, summary, total: domains.length, domains: shown },
    gaps,
    [],
    [
      sourceNote,
      ...(summary.ratings
        ? [
            'Ratings are unverified user inputs, shown once per host. Own includes shared hosts. Rival-only means no link to you in this file. Compare coverage before ranges. Ratings never determine the action or ordering.',
          ]
        : []),
      'Other destination hosts are treated as rivals. Counts deduplicate identical URL pairs, anchor and rel after normalization. The same target can occur under several hosts.',
      'Repeated anchor text on two or more source pages linking to you suggests a template check. Neither repetition nor a restricted link proves spam or justifies removing links. No vendor rank or spam score is inferred.',
    ],
  )
}
export function suppliedRankings(
  domain: string,
  input: z.infer<typeof rankingExport>,
  settings: Settings,
  limit: number,
  ctx: RunContext,
) {
  const { csv, ...scope } = input
  const { summary, rows, competitors } = supplied(
    settings,
    scope.observedOn,
    ctx,
    () =>
      analyzeRankingRows(
        domain,
        parseObservationRows(csv, ['keyword', 'url', 'position']),
      ),
  )
  const shown = bounded(competitors, limit, 500_000)
  const pairs = bounded(rows, 1000, 780_000)
  const gaps = []
  if (!rows.length)
    gaps.push('Include at least one rival result for comparison.')
  if (shown.length < competitors.length || pairs.length < rows.length)
    gaps.push(
      'Some rows exceeded the requested limit or output budget. Totals use the entire file.',
    )
  if (summary.missingOwner)
    gaps.push(
      'Some rival queries lack your ranking. Missing rows cannot establish absence.',
    )
  if (competitors.some((c) => c.ties))
    gaps.push(
      'Check tied ranks for mixed markets or result types. Tied pairs do not count toward projected clicks.',
    )
  if (
    summary.assumptions &&
    competitors.some((c) => c.pairedEstimates < c.sharedKeywords)
  )
    gaps.push(
      'Some shared queries lack comparable click assumptions. Only complete, untied pairs count toward estimates.',
    )
  const result = report(
    'keywords.domain-summary',
    { domain, ...local, scope, summary, competitors: shown, rows: pairs },
    gaps,
    [],
    [
      sourceNote,
      'Best observed position per keyword and hostname. Position gap is your rank minus the best rival rank. Each rival uses its own shared queries. Do not sum across rivals.',
      'Monthly organic click scenarios multiply monthly_volume by supplied CTR percent divided by 100 for each best rank. Paired totals use matching keywords with both ranges and round once. estimateRecords gives the one-based owner and rival data rows. Unknown scenarios remain null. These are neither sessions nor total domain traffic.',
    ],
  )
  if (!rows.length) result.coverage.status = 'unavailable'
  return result
}

export const gapExport = z.strictObject({
  csv: csv.describe(
    'CSV or TSV, up to 10000 rows. Use dataset,observed_on plus market,keyword,url,position for organic rankings or source,target,anchor,rel for backlinks. Optional link review fields: relevance,reviewed_on,review_note.',
  ),
})
export function suppliedGaps(
  kind: 'keywords' | 'links',
  owner: string,
  competitors: string[],
  input: z.infer<typeof gapExport>,
  settings: Settings,
  limit: number,
  minimum: number,
  ctx: RunContext,
) {
  const through = isoDay(ctx.now ?? new Date())
  const { rows, conflicts, gaps, notes, ...analysis } = supplied(
    settings,
    through,
    ctx,
    () =>
      compareGapExports(kind, owner, competitors, input.csv, minimum, through),
  )
  const shown = bounded(rows, limit, 1_050_000)
  const excluded = bounded(conflicts, 500, 540_000)
  if (shown.length < rows.length || excluded.length < conflicts.length)
    gaps.push(
      'The row limit or output budget truncated the detail. Counts and overlap use the full top lists.',
    )
  return report(
    kind === 'links' ? 'links.gap' : 'keywords.competitor-only',
    {
      ...local,
      ...(kind === 'links'
        ? { target: owner, minCompetitors: minimum }
        : { domain: owner }),
      competitors,
      ...analysis,
      rows: shown,
      conflicts: excluded,
    },
    gaps,
    [],
    notes,
  )
}
