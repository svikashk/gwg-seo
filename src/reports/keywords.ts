import { z } from 'zod'
import { searchConsole } from '../google.js'
import { type Finding, GwgError, report, webUrl } from '../model.js'
import {
  costPreview,
  dryRun,
  googleAdsCall,
  labsCall,
  serpCall,
} from '../providers/cost.js'
import {
  batchReasons,
  dataForSeo,
  items,
  type KeywordRow,
  keywordRow,
  num,
  obj,
  paidBatch,
  requirePaid,
  str,
} from '../providers/dataforseo.js'
import { bingOverview } from './keywords-bing.js'
import {
  dedupe,
  keyword,
  listName,
  readList,
  requireStore,
  savedReport,
} from './keywords-saved.js'
import {
  define,
  type ReportDefinition,
  type RunContext,
  resolveWindow,
  round,
  window,
} from './shared.js'
import { rankingExport, suppliedRankings } from './supplied-exports.js'

const ESTIMATE =
  'DataForSEO figures (search volume, CPC, difficulty, traffic) are third-party estimates, not measured traffic. Treat them as relative signals.'

const market = {
  locationCode: z
    .number()
    .int()
    .min(1)
    .max(99_999_999)
    .optional()
    .describe('DataForSEO location code (default 2840 = United States)'),
  languageCode: z
    .string()
    .regex(/^[a-z]{2}(-[a-z]{2,4})?$/i)
    .optional()
    .describe('Language code (default en)'),
  allowPaid: z
    .boolean()
    .optional()
    .describe('Must be true: confirms a paid DataForSEO request'),
  dryRun,
}
type Market = { locationCode?: number; languageCode?: string }
const marketFields = (input: Market) => ({
  location_code: input.locationCode ?? 2840,
  language_code: (input.languageCode ?? 'en').toLowerCase(),
})
const seoKeyword = keyword.max(80)
const domain = z
  .string()
  .min(3)
  .max(253)
  .describe('Domain such as example.com (scheme and www are removed)')
export function normalizeDomain(value: string) {
  let host = value.trim().toLowerCase()
  if (/^https?:\/\//.test(host)) {
    try {
      host = new URL(host).hostname
    } catch {
      host = ''
    }
  }
  host = host.replace(/^www\./, '').replace(/\/.*$/, '')
  if (!/^(?=.{3,253}$)([a-z0-9-]{1,63}\.)+[a-z0-9-]{2,63}$/.test(host))
    throw new GwgError(
      'INVALID_DOMAIN',
      'Provide a domain such as example.com.',
    )
  return host
}
const limitField = (max: number, fallback: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(max)
    .optional()
    .describe(`Maximum rows (default ${fallback})`)

const byVolume = (a: KeywordRow, b: KeywordRow) =>
  (b.searchVolume ?? -1) - (a.searchVolume ?? -1) ||
  a.keyword.localeCompare(b.keyword)

const sumCost = (a: number | null, b: number | null) =>
  a === null && b === null ? null : round((a ?? 0) + (b ?? 0), 6)

function paidMeta(cost: number | null, input: Market) {
  return { provider: 'DataForSEO', costUsd: cost, ...marketFields(input) }
}

async function ideas(
  seeds: string[],
  input: Market,
  limit: number,
  context: RunContext,
) {
  const { result, cost } = await dataForSeo(
    'dataforseo_labs/google/keyword_ideas/live',
    { keywords: dedupe(seeds).slice(0, 20), ...marketFields(input), limit },
    context,
  )
  const rows = items(result, limit)
    .map(keywordRow)
    .filter((r) => r.keyword)
  return { rows, cost, totalCount: num(result[0]?.total_count) }
}

/** Score = searchVolume × (100 − difficulty) / 100; unknown difficulty counts as 50. */
export function opportunityScore(row: KeywordRow) {
  const difficulty = row.difficulty ?? 50
  return round(((row.searchVolume ?? 0) * (100 - difficulty)) / 100, 1)
}

function rankedRow(item: Record<string, unknown>) {
  const kd = obj(item.keyword_data)
  const serp = obj(obj(item.ranked_serp_element).serp_item)
  return {
    ...keywordRow(kd),
    position: num(serp.rank_group),
    absolutePosition: num(serp.rank_absolute),
    url: str(serp.url),
    estimatedTraffic: num(serp.etv),
  }
}

// Validate the whole sample before using absence as evidence. Dropping a
// malformed organic result could falsely evict a competitor from its baseline.
export function serpItems(result: Record<string, unknown>[], max: number) {
  const raw = result[0]?.items
  const invalid = () =>
    new GwgError(
      'DATAFORSEO_RESPONSE',
      'Incomplete or invalid SERP item list. Check the provider task before retrying.',
    )
  if (!Array.isArray(raw) || raw.length > max) throw invalid()
  const all = items(result, max)
  if (all.length !== raw.length) throw invalid()
  for (const item of all) {
    if (!str(item.type).trim()) throw invalid()
    if (item.type !== 'organic') continue
    const rank = num(item.rank_group)
    if (
      !rank ||
      !Number.isInteger(rank) ||
      rank < 1 ||
      typeof item.url !== 'string'
    )
      throw invalid()
    try {
      webUrl(item.url)
    } catch {
      throw invalid()
    }
  }
  return all
}

async function liveSerp(
  kw: string,
  input: Market & { depth?: number },
  context: RunContext,
) {
  const { result, cost } = await dataForSeo(
    'serp/google/organic/live/advanced',
    { keyword: kw, ...marketFields(input), depth: input.depth ?? 100 },
    context,
  )
  const first = result[0] ?? {}
  const all = serpItems(result, 300)
  const organic = all
    .filter((i) => i.type === 'organic')
    .map((i) => ({
      position: num(i.rank_group),
      absolutePosition: num(i.rank_absolute),
      domain: new URL(String(i.url)).hostname.toLowerCase(),
      url: str(i.url, 4096),
      title: str(i.title, 300),
      description: str(i.description, 500),
    }))
    .sort((a, b) => (a.absolutePosition ?? 999) - (b.absolutePosition ?? 999))
  const types = Array.isArray(first.item_types)
    ? first.item_types
    : all.map((i) => i.type)
  const features = [
    ...new Set(
      types
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.slice(0, 60)),
    ),
  ].sort()
  return {
    organic,
    features,
    resultsCount: num(first.se_results_count),
    cost,
  }
}
const matchesDomain = (host: string, target: string) =>
  host.replace(/^www\./, '') === target || host.endsWith(`.${target}`)

const dataForSeoReports: ReportDefinition[] = [
  define({
    id: 'keywords.ideas',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Keyword ideas for seed terms from DataForSEO Labs with estimated volume, CPC, competition, difficulty, and search intent. Paid; requires allowPaid: true.',
    schema: z.strictObject({
      seeds: z.array(seoKeyword).min(1).max(20),
      limit: limitField(1000, 200),
      ...market,
    }),
    run: async (input, context) => {
      if (input.dryRun)
        return costPreview('keywords.ideas', [
          labsCall(
            'dataforseo_labs/google/keyword_ideas/live',
            1,
            input.limit ?? 200,
          ),
        ])
      requirePaid(input.allowPaid)
      const limit = input.limit ?? 200
      const { rows, cost, totalCount } = await ideas(
        input.seeds,
        input,
        limit,
        context,
      )
      const reasons: string[] = []
      if (!rows.length) reasons.push('No keyword ideas were returned.')
      if (totalCount !== null && totalCount > rows.length)
        reasons.push(`Showing ${rows.length} of ${totalCount} ideas.`)
      else if (totalCount === null && rows.length >= limit)
        reasons.push(`Row limit ${limit} reached; more ideas may exist.`)
      const result = report(
        'keywords.ideas',
        {
          seeds: dedupe(input.seeds),
          totalCount,
          ...paidMeta(cost, input),
          keywords: rows.sort(byVolume),
        },
        reasons,
        [],
        [ESTIMATE],
      )
      if (!rows.length) result.coverage.status = 'unavailable'
      return result
    },
  }),
  define({
    id: 'keywords.volume',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Google Ads search volume, CPC, and competition for up to 1000 keywords via DataForSEO. Paid; requires allowPaid: true.',
    schema: z.strictObject({
      keywords: z.array(seoKeyword).min(1).max(1000),
      ...market,
    }),
    run: async (input, context) => {
      if (input.dryRun)
        return costPreview('keywords.volume', [
          googleAdsCall(
            'keywords_data/google_ads/search_volume/live',
            dedupe(input.keywords).length,
          ),
        ])
      requirePaid(input.allowPaid)
      const keywords = dedupe(input.keywords)
      const { result, cost } = await dataForSeo(
        'keywords_data/google_ads/search_volume/live',
        { keywords, ...marketFields(input) },
        context,
      )
      const rows = result
        .slice(0, 1000)
        .map((r) => ({
          keyword: str(r.keyword, 200),
          searchVolume: num(r.search_volume),
          cpc: num(r.cpc),
          competition: str(r.competition, 20),
          competitionIndex: num(r.competition_index),
          monthlySearches: (Array.isArray(r.monthly_searches)
            ? r.monthly_searches
            : []
          )
            .slice(0, 24)
            .map((m) => {
              const o = obj(m)
              return {
                year: num(o.year),
                month: num(o.month),
                searchVolume: num(o.search_volume),
              }
            }),
        }))
        .filter((r) => r.keyword)
        .sort(
          (a, b) =>
            (b.searchVolume ?? -1) - (a.searchVolume ?? -1) ||
            a.keyword.localeCompare(b.keyword),
        )
      const returned = new Set(rows.map((r) => r.keyword.toLowerCase()))
      const missing = keywords.filter((k) => !returned.has(k.toLowerCase()))
      const reasons: string[] = []
      const notes = [
        'Google Ads volumes are rounded monthly averages and group close variants.',
        ESTIMATE,
      ]
      if (rows.some((row) => row.searchVolume === null))
        reasons.push(
          'The provider omitted monthly search volume for some returned keywords.',
        )
      if (missing.length)
        reasons.push(
          `${missing.length} keywords returned no data (not the same as zero searches).`,
        )
      return report(
        'keywords.volume',
        { ...paidMeta(cost, input), keywords: rows, missing },
        reasons,
        [],
        notes,
      )
    },
  }),
  define({
    id: 'keywords.new-targets',
    category: 'keywords',
    requires: ['dataforseo', 'google-search-console'],
    description:
      'Keyword ideas the site does not yet receive Search Console impressions for, scored as volume × (100 − difficulty) / 100. Paid; requires allowPaid: true. site is optional.',
    schema: z.strictObject({
      seeds: z.array(seoKeyword).min(1).max(20),
      site: z
        .string()
        .min(1)
        .max(4096)
        .optional()
        .describe(
          'Search Console property used to exclude queries the site already appears for',
        ),
      ...window,
      limit: limitField(1000, 300),
      minVolume: z.number().int().min(0).max(100_000_000).optional(),
      maxDifficulty: z.number().min(0).max(100).optional(),
      ...market,
    }),
    run: async (input, context) => {
      if (input.dryRun)
        return costPreview(
          'keywords.new-targets',
          [
            labsCall(
              'dataforseo_labs/google/keyword_ideas/live',
              1,
              input.limit ?? 300,
            ),
          ],
          input.site ? ['Search Console reads are free.'] : [],
        )
      requirePaid(input.allowPaid)
      const limit = input.limit ?? 300
      const reasons = [ESTIMATE]
      let existing = new Set<string>(),
        searchWindow: { startDate: string; endDate: string } | null = null
      if (input.site) {
        const w = resolveWindow(input, context, 90)
        searchWindow = { startDate: w.startDate, endDate: w.endDate }
        const gsc = await searchConsole(
          {
            site: input.site,
            ...searchWindow,
            dimensions: ['query'],
            maxRows: 10000,
          },
          context.google,
        )
        if (gsc.data.rows.length >= 10000)
          reasons.push(
            'Exclusions use at most 10,000 Search Console query rows. Some existing queries may remain.',
          )
        existing = new Set(
          gsc.data.rows.map((r) => (r.keys[0] ?? '').toLowerCase().trim()),
        )
        reasons.push(
          'Exclusion uses exact Search Console query matches; anonymized and close-variant queries are not excluded.',
          ...gsc.coverage.reasons,
        )
      } else
        reasons.push(
          'No site provided, so queries the site already ranks for were not excluded.',
        )
      const { rows, cost, totalCount } = await ideas(
        input.seeds,
        input,
        limit,
        context,
      )
      if (totalCount !== null && totalCount > rows.length)
        reasons.push(`Filtered ${rows.length} of ${totalCount} provider ideas.`)
      const known = (r: KeywordRow) =>
        existing.has(r.keyword.toLowerCase().trim())
      const minVolume = input.minVolume ?? 10
      const opportunities = rows
        .filter((r) => !known(r))
        .filter((r) => (r.searchVolume ?? 0) >= minVolume)
        .filter(
          (r) =>
            input.maxDifficulty === undefined ||
            r.difficulty === null ||
            r.difficulty <= input.maxDifficulty,
        )
        .map((r) => ({
          ...r,
          score: opportunityScore(r),
          difficultyKnown: r.difficulty !== null,
        }))
        .sort((a, b) => b.score - a.score || a.keyword.localeCompare(b.keyword))
      return report(
        'keywords.new-targets',
        {
          seeds: dedupe(input.seeds),
          site: input.site ?? null,
          searchWindow,
          ...paidMeta(cost, input),
          scoring: {
            formula: 'score = searchVolume × (100 − difficulty) / 100',
            unknownDifficulty: 50,
            minVolume,
            maxDifficulty: input.maxDifficulty ?? null,
          },
          ideasReturned: rows.length,
          excludedExisting: rows.filter(known).length,
          opportunities,
        },
        reasons,
      )
    },
  }),
  define({
    id: 'keywords.domain-rankings',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Keywords a domain ranks for in Google organic results (DataForSEO Labs), with position, URL, and estimated traffic. Paid; requires allowPaid: true.',
    schema: z.strictObject({
      domain,
      limit: limitField(1000, 200),
      ...market,
    }),
    run: async (input, context) => {
      if (input.dryRun)
        return costPreview('keywords.domain-rankings', [
          labsCall(
            'dataforseo_labs/google/ranked_keywords/live',
            1,
            input.limit ?? 200,
          ),
        ])
      requirePaid(input.allowPaid)
      const target = normalizeDomain(input.domain)
      const limit = input.limit ?? 200
      const { result, cost } = await dataForSeo(
        'dataforseo_labs/google/ranked_keywords/live',
        {
          target,
          ...marketFields(input),
          limit,
          order_by: ['ranked_serp_element.serp_item.etv,desc'],
        },
        context,
      )
      const rows = items(result, limit)
        .map(rankedRow)
        .filter((r) => r.keyword)
        .sort(
          (a, b) =>
            (b.estimatedTraffic ?? 0) - (a.estimatedTraffic ?? 0) ||
            (a.position ?? 999) - (b.position ?? 999) ||
            a.keyword.localeCompare(b.keyword),
        )
      const total = num(result[0]?.total_count)
      const reasons = [
        ESTIMATE,
        'Positions come from DataForSEO crawls and can lag live results.',
      ]
      if (total !== null && total > rows.length)
        reasons.push(`Returned ${rows.length} of ${total} ranked keywords.`)
      return report(
        'keywords.domain-rankings',
        {
          domain: target,
          ...paidMeta(cost, input),
          totalCount: total,
          keywords: rows,
        },
        reasons,
      )
    },
  }),
  define({
    id: 'keywords.competitor-only',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Keywords one or more competitors rank for where the target domain does not rank (DataForSEO Labs domain intersection). One paid request per competitor; requires allowPaid: true.',
    schema: z.strictObject({
      domain,
      competitors: z.array(domain).min(1).max(5),
      limit: limitField(1000, 200),
      ...market,
    }),
    run: async (input, context) => {
      if (input.dryRun)
        return costPreview('keywords.competitor-only', [
          labsCall(
            'dataforseo_labs/google/domain_intersection/live',
            new Set(input.competitors.map((c) => c.toLowerCase())).size,
            input.limit ?? 200,
          ),
        ])
      requirePaid(input.allowPaid)
      const target = normalizeDomain(input.domain)
      const competitors = [
        ...new Set(input.competitors.map(normalizeDomain)),
      ].filter((c) => c !== target)
      if (!competitors.length)
        throw new GwgError(
          'INVALID_INPUT',
          'Provide at least one competitor different from the domain.',
        )
      const limit = input.limit ?? 200
      const gap = new Map<
        string,
        KeywordRow & {
          competitors: {
            domain: string
            position: number | null
            url: string
          }[]
        }
      >()
      const batch = await paidBatch(competitors, async (competitor) => {
        const res = await dataForSeo(
          'dataforseo_labs/google/domain_intersection/live',
          {
            target1: competitor,
            target2: target,
            intersections: false,
            ...marketFields(input),
            limit,
          },
          context,
        )
        return {
          value: {
            items: items(res.result, limit),
            totalCount: num(res.result[0]?.total_count),
          },
          cost: res.cost,
        }
      })
      for (const { item: competitor, value } of batch.done) {
        for (const item of value.items) {
          const kd = keywordRow(obj(item.keyword_data))
          if (!kd.keyword) continue
          const serp = obj(item.first_domain_serp_element)
          const key = kd.keyword.toLowerCase()
          const entry = gap.get(key) ?? { ...kd, competitors: [] }
          entry.competitors.push({
            domain: competitor,
            position: num(serp.rank_group),
            url: str(serp.url),
          })
          gap.set(key, entry)
        }
      }
      const rows = [...gap.values()]
        .map((r) => ({
          ...r,
          competitors: r.competitors.sort((a, b) =>
            a.domain.localeCompare(b.domain),
          ),
          competitorCount: r.competitors.length,
        }))
        .sort(
          (a, b) =>
            b.competitorCount - a.competitorCount ||
            (b.searchVolume ?? -1) - (a.searchVolume ?? -1) ||
            a.keyword.localeCompare(b.keyword),
        )
      return report(
        'keywords.competitor-only',
        {
          domain: target,
          competitors,
          samples: batch.done.map(({ item: domain, value }) => ({
            domain,
            totalCount: value.totalCount,
            returned: value.items.length,
          })),
          failures: batch.failures,
          skipped: batch.skipped,
          ...paidMeta(batch.cost, input),
          keywords: rows,
        },
        [
          ESTIMATE,
          ...batchReasons(batch, 'competitor requests'),
          `Each competitor query returned at most ${limit} keywords; the gap list is a sample, not exhaustive.`,
          "Not ranking means absent from DataForSEO's tracked results for the target domain.",
        ],
      )
    },
  }),
  define({
    id: 'keywords.domain-summary',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Compare exported keyword positions and model monthly organic clicks offline, or preview a paid DataForSEO domain and competitor overview.',
    schema: z.strictObject({
      supplied: rankingExport.optional(),
      domain,
      competitorLimit: limitField(100, 20),
      ...market,
    }),
    run: async (input, context) => {
      if (input.supplied)
        return suppliedRankings(
          normalizeDomain(input.domain),
          input.supplied,
          input,
          input.competitorLimit ?? 20,
          context,
        )
      if (input.dryRun)
        return costPreview('keywords.domain-summary', [
          labsCall('dataforseo_labs/google/domain_rank_overview/live', 1, 1),
          labsCall(
            'dataforseo_labs/google/competitors_domain/live',
            1,
            (input.competitorLimit ?? 20) + 1,
          ),
        ])
      requirePaid(input.allowPaid)
      const target = normalizeDomain(input.domain)
      const overview = await dataForSeo(
        'dataforseo_labs/google/domain_rank_overview/live',
        { target, ...marketFields(input) },
        context,
      )
      const limit = input.competitorLimit ?? 20
      const failures: { item: string; code: string }[] = []
      const rivals = await dataForSeo(
        'dataforseo_labs/google/competitors_domain/live',
        {
          target,
          ...marketFields(input),
          limit: limit + 1,
          exclude_top_domains: true,
        },
        context,
      ).catch((error) => {
        failures.push({
          item: 'competitors',
          code: error instanceof GwgError ? error.code : 'FAILED',
        })
        return { result: [], cost: null }
      })
      const metrics = obj(items(overview.result, 1)[0]?.metrics)
      const shape = (m: Record<string, unknown>) => ({
        keywords: num(m.count),
        estimatedTraffic: num(m.etv),
        estimatedTrafficCost: num(m.estimated_paid_traffic_cost),
        pos1: num(m.pos_1),
        pos2to3: num(m.pos_2_3),
        pos4to10: num(m.pos_4_10),
        pos11to20: num(m.pos_11_20),
        newKeywords: num(m.is_new),
        lostKeywords: num(m.is_lost),
      })
      const competitors = items(rivals.result, limit + 1)
        .map((i) => {
          const organic = obj(obj(i.full_domain_metrics).organic)
          return {
            domain: str(i.domain, 253).toLowerCase(),
            averagePosition: num(i.avg_position),
            sharedKeywords: num(i.intersections),
            estimatedTraffic: num(organic.etv),
            keywords: num(organic.count),
          }
        })
        .filter((c) => c.domain && !matchesDomain(c.domain, target))
        .sort(
          (a, b) =>
            (b.sharedKeywords ?? 0) - (a.sharedKeywords ?? 0) ||
            a.domain.localeCompare(b.domain),
        )
        .slice(0, limit)
      const result = report(
        'keywords.domain-summary',
        {
          domain: target,
          failures,
          ...paidMeta(sumCost(overview.cost, rivals.cost), input),
          organic: shape(obj(metrics.organic)),
          paid: shape(obj(metrics.paid)),
          competitors,
        },
        [
          ESTIMATE,
          ...batchReasons(
            { failures, skipped: [], stoppedBy: null },
            'competitor requests',
          ),
          'Competitors are domains sharing ranking keywords, not necessarily business competitors.',
        ],
      )
      if (!Object.keys(metrics).length) {
        result.coverage.status = 'partial'
        result.coverage.reasons.push(
          'DataForSEO had no rank overview for this domain in this market.',
        )
      }
      return result
    },
  }),
  define({
    id: 'keywords.serp',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Live Google organic results for one keyword (DataForSEO SERP API) with SERP features present. Paid; requires allowPaid: true.',
    schema: z.strictObject({
      keyword: seoKeyword,
      depth: z
        .number()
        .int()
        .min(10)
        .max(100)
        .optional()
        .describe('Results to fetch (default 100)'),
      ...market,
    }),
    run: async (input, context) => {
      if (input.dryRun)
        return costPreview('keywords.serp', [
          serpCall(
            'serp/google/organic/live/advanced',
            [input.keyword],
            input.depth ?? 100,
          ),
        ])
      requirePaid(input.allowPaid)
      const serp = await liveSerp(input.keyword, input, context)
      const result = report(
        'keywords.serp',
        {
          keyword: input.keyword,
          ...paidMeta(serp.cost, input),
          resultsCount: serp.resultsCount,
          features: serp.features,
          organic: serp.organic,
        },
        [
          'One live SERP snapshot for one location and language; results vary by user, device, time, and personalization.',
        ],
      )
      if (!serp.organic.length) {
        result.coverage.reasons.push(
          'No organic rows were returned. Domain visibility is unknown.',
        )
        if (!serp.features.length) result.coverage.status = 'unavailable'
      }
      return result
    },
  }),
  define({
    id: 'keywords.serp-domains',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Domains that most often rank across a keyword set (DataForSEO Labs SERP competitors), with average position and estimated traffic. Paid; requires allowPaid: true.',
    schema: z.strictObject({
      keywords: z.array(seoKeyword).min(1).max(200),
      limit: limitField(500, 50),
      ...market,
    }),
    run: async (input, context) => {
      if (input.dryRun)
        return costPreview('keywords.serp-domains', [
          labsCall(
            'dataforseo_labs/google/serp_competitors/live',
            1,
            input.limit ?? 50,
          ),
        ])
      requirePaid(input.allowPaid)
      const keywords = dedupe(input.keywords)
      const limit = input.limit ?? 50
      const { result, cost } = await dataForSeo(
        'dataforseo_labs/google/serp_competitors/live',
        { keywords, ...marketFields(input), limit },
        context,
      )
      const domains = items(result, limit)
        .map((i) => ({
          domain: str(i.domain, 253).toLowerCase(),
          keywordsRanked: num(i.keywords_count),
          matchingQueries: Object.entries(obj(i.keywords_positions))
            .filter(([q]) =>
              keywords.some((k) => k.toLowerCase() === q.toLowerCase()),
            )
            .slice(0, 10)
            .map(([query, positions]) => ({
              query,
              positions: Array.isArray(positions)
                ? positions.filter((p) => num(p) !== null).slice(0, 10)
                : [],
            })),
          averagePosition: num(i.avg_position),
          medianPosition: num(i.median_position),
          visibility: num(i.visibility),
          estimatedTraffic: num(i.etv),
        }))
        .filter((d) => d.domain)
        .sort(
          (a, b) =>
            (b.keywordsRanked ?? 0) - (a.keywordsRanked ?? 0) ||
            (a.averagePosition ?? 999) - (b.averagePosition ?? 999) ||
            a.domain.localeCompare(b.domain),
        )
      return report(
        'keywords.serp-domains',
        {
          keywords,
          ...paidMeta(cost, input),
          domains,
          totalCount: num(result[0]?.total_count),
        },
        [
          ESTIMATE,
          ...((num(result[0]?.total_count) ?? 0) > domains.length
            ? [
                `Showing ${domains.length} of ${num(result[0]?.total_count)} domains.`,
              ]
            : []),
          'Query evidence is limited to 10 matching queries per domain. Based on DataForSEO SERP data for the given keywords only.',
        ],
      )
    },
  }),
  define({
    id: 'keywords.live-rank',
    category: 'keywords',
    requires: ['dataforseo', 'snapshots'],
    description:
      'Live Google organic position of a domain for a saved keyword list or explicit keywords (one paid SERP request per keyword, max 100). Requires allowPaid: true.',
    schema: z.strictObject({
      domain,
      list: listName.optional().describe('Saved list from keywords.lists'),
      keywords: z.array(seoKeyword).min(1).max(100).optional(),
      depth: z.number().int().min(10).max(100).optional(),
      ...market,
    }),
    run: async (input, context) => {
      if (input.dryRun)
        return costPreview(
          'keywords.live-rank',
          [
            serpCall(
              'serp/google/organic/live/advanced',
              input.keywords ? dedupe(input.keywords).slice(0, 100) : 100,
              input.depth ?? 100,
            ),
          ],
          input.keywords
            ? []
            : [
                'Saved list size is not read in a dry run; the estimate assumes the 100-keyword cap.',
              ],
        )
      requirePaid(input.allowPaid)
      const target = normalizeDomain(input.domain)
      let keywords: string[]
      const reasons = [
        'Live positions for one location and language at one moment; rankings fluctuate and are personalized.',
      ]
      if (input.keywords) keywords = dedupe(input.keywords)
      else if (input.list)
        keywords = dedupe(
          (await readList(requireStore(context), input.list)).keywords,
        )
      else throw new GwgError('INVALID_INPUT', 'Provide list or keywords.')
      if (keywords.length > 100) {
        reasons.push(`Checked the first 100 of ${keywords.length} keywords.`)
        keywords = keywords.slice(0, 100)
      }
      if (
        !keywords.length ||
        keywords.some((k) => !seoKeyword.safeParse(k).success)
      )
        throw new GwgError(
          'INVALID_INPUT',
          'Check the saved list before ranking. Supply at least one keyword and keep each selected phrase within 80 characters.',
        )
      const depth = input.depth ?? 100
      const batch = await paidBatch(keywords, async (kw) => {
        const serp = await liveSerp(kw, { ...input, depth }, context)
        const hit = serp.organic.find((o) => matchesDomain(o.domain, target))
        return {
          cost: serp.cost,
          value: {
            keyword: kw,
            position: hit?.position ?? null,
            absolutePosition: hit?.absolutePosition ?? null,
            url: hit?.url ?? null,
            topResult: serp.organic[0]?.domain ?? null,
            features: serp.features,
            organicResults: serp.organic.length,
          },
        }
      })
      const cost = batch.cost
      const rows = batch.done.map((x) => x.value)
      const failures = batch.failures.map(({ item: keyword, code }) => ({
        keyword,
        code,
      }))
      reasons.push(...batchReasons(batch, 'keyword requests'))
      if (rows.some((r) => !r.organicResults))
        reasons.push(
          'Some queries returned no organic results. Their position is unknown.',
        )
      if (failures.length)
        reasons.push(`${failures.length} keywords could not be checked.`)
      const findings: Finding[] = rows
        .filter((r) => r.position === null && r.organicResults > 0)
        .map((r) => ({
          code: 'not-in-top-results',
          severity: 'review' as const,
          url: `https://${target}/`,
          observation: `${target} was absent from ${r.organicResults} returned organic results for "${r.keyword}".`,
          verify:
            'Search the keyword in the same market (incognito) and check Search Console impressions before acting.',
        }))
      const ranked = rows.filter((r) => r.position !== null)
      return report(
        'keywords.live-rank',
        {
          domain: target,
          list: input.keywords ? null : (input.list ?? null),
          depth,
          ...paidMeta(cost, input),
          summary: {
            checked: rows.length,
            ranked: ranked.length,
            top3: ranked.filter((r) => (r.position ?? 99) <= 3).length,
            top10: ranked.filter((r) => (r.position ?? 99) <= 10).length,
          },
          keywords: rows.sort(
            (a, b) =>
              (a.position ?? 999) - (b.position ?? 999) ||
              a.keyword.localeCompare(b.keyword),
          ),
          failures,
          skipped: batch.skipped,
        },
        reasons,
        findings,
      )
    },
  }),
]

export const reports: ReportDefinition[] = [
  bingOverview,
  savedReport,
  ...dataForSeoReports,
]
