import { z } from 'zod'
import { type Report, report } from '../model.js'

/**
 * Static provider price table used for dry-run cost previews. Prices were read
 * from the providers' official pricing pages on PRICES_CHECKED. Actual charges
 * come back in each paid response (DataForSEO `cost`, Ahrefs unit headers) and
 * are what a real run reports.
 */
export const PRICES_CHECKED = '2026-12-13'

export const PRICE_TABLE = {
  dataforseoLabs: {
    perTaskUsd: 0.012,
    perItemUsd: 0.00012,
    url: 'https://dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api',
    note: 'Used for standard Labs endpoints in this toolkit. Historical bulk estimates use their own rate.',
  },
  dataforseoLabsHistoricalBulk: {
    perTaskUsd: 0.12,
    perItemUsd: 0.0012,
    url: 'https://dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api',
    note: 'historical_bulk_traffic_estimation: per task plus per domain.',
  },
  dataforseoGoogleAds: {
    perTaskUsd: 0.09,
    url: 'https://dataforseo.com/pricing/keywords-data/google-ads',
    note: 'Live mode, up to 1000 keywords per task (standard queue is $0.06).',
  },
  dataforseoSerpOrganic: {
    liveUsdPerPage: 0.002,
    priorityUsdPerPage: 0.0012,
    standardUsdPerPage: 0.0006,
    asyncAiOverviewUsd: 0.002,
    paaClickUsd: 0.00015,
    url: 'https://dataforseo.com/pricing/serp/google-organic-serp-api',
    note: 'Per SERP page of 10 results; depth rounds up to the next 10. This package uses live mode.',
  },
  dataforseoSerpMaps: {
    liveUsdPerPage: 0.002,
    standardUsdPerPage: 0.0006,
    url: 'https://dataforseo.com/pricing/serp/google-maps-serp-api',
    note: 'Per SERP of up to 100 listings, live mode.',
  },
  dataforseoBacklinks: {
    perTaskUsd: 0.024,
    perRowUsd: 0.000036,
    url: 'https://dataforseo.com/pricing/backlinks/backlinks',
    note: 'All /backlinks/* endpoints, live only.',
  },
  dataforseoContentAnalysis: {
    perTaskUsd: 0.024,
    perRowUsd: 0.000036,
    url: 'https://dataforseo.com/pricing/content-analysis-api/content-analysis',
    note: 'content_analysis/search/live.',
  },
  dataforseoBusinessInfo: {
    liveUsdPerProfile: 0.0054,
    url: 'https://dataforseo.com/pricing/business-data/business-data-api',
    note: 'Google Business Info, live mode (standard queue is $0.0015).',
  },
  ahrefsUnits: {
    baseUnits: 50,
    defaultFieldUnits: 1,
    url: 'https://docs.ahrefs.com/api/docs/limits-consumption.md',
    note: 'Units = max(50, per-row cost x rows); a field costs 1 unit by default, some metrics 5 or 10. Unit price depends on your Ahrefs plan, so no USD figure is estimated.',
  },
} as const

export type PlannedCall = {
  provider: 'DataForSEO' | 'Ahrefs'
  endpoint: string
  requests: number
  /** Upper bound of rows or items billed per request, when billing is per row. */
  maxRowsPerRequest: number | null
  /** Upper-bound estimate in USD (DataForSEO only). */
  estimatedUsd: number | null
  /** Upper-bound estimate in API units (Ahrefs only). */
  estimatedUnits: number | null
  basis: string
  pricingUrl: string
}

const usd = (n: number) => Math.round(n * 1_000_000) / 1_000_000

export function labsCall(
  endpoint: string,
  requests: number,
  maxItems: number,
): PlannedCall {
  const p = PRICE_TABLE.dataforseoLabs
  return {
    provider: 'DataForSEO',
    endpoint,
    requests,
    maxRowsPerRequest: maxItems,
    estimatedUsd: usd(requests * (p.perTaskUsd + maxItems * p.perItemUsd)),
    estimatedUnits: null,
    basis: `$${p.perTaskUsd} per task + $${p.perItemUsd} per item, at most ${maxItems} items per task`,
    pricingUrl: p.url,
  }
}

export function labsHistoricalBulkCall(
  endpoint: string,
  domains: number,
): PlannedCall {
  const p = PRICE_TABLE.dataforseoLabsHistoricalBulk
  return {
    provider: 'DataForSEO',
    endpoint,
    requests: 1,
    maxRowsPerRequest: domains,
    estimatedUsd: usd(p.perTaskUsd + domains * p.perItemUsd),
    estimatedUnits: null,
    basis: `$${p.perTaskUsd} per task + $${p.perItemUsd} per domain`,
    pricingUrl: p.url,
  }
}

export function googleAdsCall(endpoint: string, keywords: number): PlannedCall {
  const p = PRICE_TABLE.dataforseoGoogleAds
  const requests = Math.max(1, Math.ceil(keywords / 1000))
  return {
    provider: 'DataForSEO',
    endpoint,
    requests,
    maxRowsPerRequest: null,
    estimatedUsd: usd(requests * p.perTaskUsd),
    estimatedUnits: null,
    basis: `$${p.perTaskUsd} per live task (up to 1000 keywords)`,
    pricingUrl: p.url,
  }
}

// Flag punctuation conservatively. This can overestimate ordinary phrases.
const operatorQuery = (s: string) =>
  /[^\p{L}\p{N}\s]|\b(?:OR|AND|NOT|AROUND)\b/u.test(s)
export function serpCall(
  endpoint: string,
  keywords: number | string[],
  depth: number,
  extras: { asyncAiOverview?: boolean; paaClicks?: number } = {},
): PlannedCall {
  const requests = typeof keywords === 'number' ? keywords : keywords.length
  const operators =
    typeof keywords === 'number'
      ? requests
      : keywords.filter(operatorQuery).length
  const p = PRICE_TABLE.dataforseoSerpOrganic
  const pages = Math.max(1, Math.ceil(depth / 10))
  const each =
    pages * p.liveUsdPerPage +
    (extras.asyncAiOverview ? p.asyncAiOverviewUsd : 0) +
    (extras.paaClicks ?? 0) * p.paaClickUsd
  const parts = [`${pages} page(s) x $${p.liveUsdPerPage} live`]
  if (operators)
    parts.push(
      `(5x base for ${operators} possible operator queries, including unknown saved terms)`,
    )
  if (extras.asyncAiOverview)
    parts.push(`+ $${p.asyncAiOverviewUsd} async AI Overview`)
  if (extras.paaClicks)
    parts.push(`+ ${extras.paaClicks} PAA click(s) x $${p.paaClickUsd}`)
  return {
    provider: 'DataForSEO',
    endpoint,
    requests,
    maxRowsPerRequest: null,
    estimatedUsd: usd(
      requests * each + operators * 4 * pages * p.liveUsdPerPage,
    ),
    estimatedUnits: null,
    basis: `${parts.join(' ')} per keyword (standard queue would be $${p.standardUsdPerPage} per page)`,
    pricingUrl: p.url,
  }
}

export function mapsCall(
  endpoint: string,
  requests: number,
  depth: number,
  keyword: string,
): PlannedCall {
  const multiplier = operatorQuery(keyword) ? 5 : 1
  const p = PRICE_TABLE.dataforseoSerpMaps
  const pages = Math.max(1, Math.ceil(depth / 100))
  return {
    provider: 'DataForSEO',
    endpoint,
    requests,
    maxRowsPerRequest: depth,
    estimatedUsd: usd(requests * pages * p.liveUsdPerPage * multiplier),
    estimatedUnits: null,
    basis: `${pages} SERP(s) of up to 100 listings x $${p.liveUsdPerPage} live per grid point × ${multiplier} for possible operators`,
    pricingUrl: p.url,
  }
}

export function backlinksCall(
  endpoint: string,
  requests: number,
  maxRows: number,
): PlannedCall {
  const p = PRICE_TABLE.dataforseoBacklinks
  return {
    provider: 'DataForSEO',
    endpoint,
    requests,
    maxRowsPerRequest: maxRows,
    estimatedUsd: usd(requests * (p.perTaskUsd + maxRows * p.perRowUsd)),
    estimatedUnits: null,
    basis: `$${p.perTaskUsd} per task + $${p.perRowUsd} per row, at most ${maxRows} rows per task`,
    pricingUrl: p.url,
  }
}

export function contentAnalysisCall(
  endpoint: string,
  maxRows: number,
): PlannedCall {
  const p = PRICE_TABLE.dataforseoContentAnalysis
  return {
    provider: 'DataForSEO',
    endpoint,
    requests: 1,
    maxRowsPerRequest: maxRows,
    estimatedUsd: usd(p.perTaskUsd + maxRows * p.perRowUsd),
    estimatedUnits: null,
    basis: `$${p.perTaskUsd} per task + $${p.perRowUsd} per row, at most ${maxRows} rows`,
    pricingUrl: p.url,
  }
}

export function businessInfoCall(
  endpoint: string,
  profiles: number,
): PlannedCall {
  const p = PRICE_TABLE.dataforseoBusinessInfo
  return {
    provider: 'DataForSEO',
    endpoint,
    requests: profiles,
    maxRowsPerRequest: 1,
    estimatedUsd: usd(profiles * p.liveUsdPerProfile),
    estimatedUnits: null,
    basis: `$${p.liveUsdPerProfile} per business profile, live mode`,
    pricingUrl: p.url,
  }
}

/**
 * Ahrefs units: max(50, per-row cost x rows). `fieldUnits` lists the cost of
 * each unique selected, filtered or sorted field; unknown fields count 1.
 */
export function ahrefsCall(
  endpoint: string,
  requests: number,
  maxRows: number,
  fieldUnits: number[],
): PlannedCall {
  const p = PRICE_TABLE.ahrefsUnits
  const perRow = fieldUnits.reduce((a, b) => a + b, 0)
  return {
    provider: 'Ahrefs',
    endpoint,
    requests,
    maxRowsPerRequest: maxRows,
    estimatedUsd: null,
    estimatedUnits: requests * Math.max(p.baseUnits, perRow * maxRows),
    basis: `max(${p.baseUnits}, ${perRow} units per row x ${maxRows} rows) per request`,
    pricingUrl: p.url,
  }
}

export const dryRun = z
  .boolean()
  .optional()
  .describe(
    'Default false. When true, return the planned API calls and an estimated cost without calling the paid provider (no allowPaid or credentials needed).',
  )

export type CostPreview = {
  dryRun: true
  pricesChecked: string
  calls: PlannedCall[]
  estimatedUsdMax: number | null
  estimatedAhrefsUnitsMax: number | null
  notes: string[]
}

/** A report describing what a paid run would call and roughly cost. */
export function costPreview(
  id: string,
  calls: PlannedCall[],
  notes: string[] = [],
): Report<CostPreview> {
  const dollars = calls.filter((c) => c.estimatedUsd !== null)
  const units = calls.filter((c) => c.estimatedUnits !== null)
  const result = report<CostPreview>(
    id,
    {
      dryRun: true,
      pricesChecked: PRICES_CHECKED,
      calls,
      estimatedUsdMax: dollars.length
        ? usd(dollars.reduce((a, c) => a + (c.estimatedUsd ?? 0), 0))
        : null,
      estimatedAhrefsUnitsMax: units.length
        ? units.reduce((a, c) => a + (c.estimatedUnits ?? 0), 0)
        : null,
      notes,
    },
    [
      `Dry run: no provider was called. Estimates use list prices checked on ${PRICES_CHECKED} and assume every request returns its maximum rows; prices can change. This estimate is not a billing cap. Approve explicitly with allowPaid: true only after checking your plan. Missing charges remain unknown.`,
    ],
  )
  return result
}
