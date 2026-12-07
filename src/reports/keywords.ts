import { z } from 'zod'
import { searchConsole } from '../google.js'
import { type Finding, GwgError, report } from '../model.js'
import {
  dataForSeo,
  items,
  type KeywordRow,
  keywordRow,
  num,
  obj,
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
  a === null && b === null ? null : round((a ?? 0) + (b ?? 0), 4)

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
  return { rows, cost }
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
  const all = items(result, 300)
  const organic = all
    .filter((i) => i.type === 'organic')
    .map((i) => ({
      position: num(i.rank_group),
      absolutePosition: num(i.rank_absolute),
      domain: str(i.domain, 253).toLowerCase(),
      url: str(i.url),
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
    id: 'keywords.research',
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
      requirePaid(input.allowPaid)
      const limit = input.limit ?? 200
      const { rows, cost } = await ideas(input.seeds, input, limit, context)
      const reasons = [ESTIMATE]
      if (rows.length >= limit)
        reasons.push(`Row limit ${limit} reached; more ideas may exist.`)
      return report(
        'keywords.research',
        {
          seeds: dedupe(input.seeds),
          ...paidMeta(cost, input),
          keywords: rows.sort(byVolume),
        },
        reasons,
      )
    },
  }),
  define({
    id: 'keywords.metrics',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Google Ads search volume, CPC, and competition for up to 1000 keywords via DataForSEO. Paid; requires allowPaid: true.',
    schema: z.strictObject({
      keywords: z.array(seoKeyword).min(1).max(1000),
      ...market,
    }),
    run: async (input, context) => {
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
      const reasons = [
        'Google Ads volumes are rounded monthly averages and group close variants.',
        ESTIMATE,
      ]
      if (missing.length)
        reasons.push(
          `${missing.length} keywords returned no data (not the same as zero searches).`,
        )
      return report(
        'keywords.metrics',
        { ...paidMeta(cost, input), keywords: rows, missing },
        reasons,
      )
    },
  }),
  define({
    id: 'keywords.opportunities',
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
      const { rows, cost } = await ideas(input.seeds, input, limit, context)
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
        'keywords.opportunities',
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
    id: 'keywords.ranked',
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
        'keywords.ranked',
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
    id: 'keywords.competitor-gap',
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
      let cost: number | null = null
      for (const competitor of competitors) {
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
        cost = sumCost(cost, res.cost)
        for (const item of items(res.result, limit)) {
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
        'keywords.competitor-gap',
        {
          domain: target,
          competitors,
          ...paidMeta(cost, input),
          keywords: rows,
        },
        [
          ESTIMATE,
          `Each competitor query returned at most ${limit} keywords; the gap list is a sample, not exhaustive.`,
          "Not ranking means absent from DataForSEO's tracked results for the target domain.",
        ],
      )
    },
  }),
  define({
    id: 'keywords.domain-overview',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Estimated organic and paid visibility for a domain plus its top organic competitors (DataForSEO Labs). Two paid requests; requires allowPaid: true.',
    schema: z.strictObject({
      domain,
      competitorLimit: limitField(100, 20),
      ...market,
    }),
    run: async (input, context) => {
      requirePaid(input.allowPaid)
      const target = normalizeDomain(input.domain)
      const overview = await dataForSeo(
        'dataforseo_labs/google/domain_rank_overview/live',
        { target, ...marketFields(input) },
        context,
      )
      const limit = input.competitorLimit ?? 20
      const rivals = await dataForSeo(
        'dataforseo_labs/google/competitors_domain/live',
        {
          target,
          ...marketFields(input),
          limit: limit + 1,
          exclude_top_domains: true,
        },
        context,
      )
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
        .filter((c) => c.domain && c.domain !== target)
        .sort(
          (a, b) =>
            (b.sharedKeywords ?? 0) - (a.sharedKeywords ?? 0) ||
            a.domain.localeCompare(b.domain),
        )
        .slice(0, limit)
      const result = report(
        'keywords.domain-overview',
        {
          domain: target,
          ...paidMeta(sumCost(overview.cost, rivals.cost), input),
          organic: shape(obj(metrics.organic)),
          paid: shape(obj(metrics.paid)),
          competitors,
        },
        [
          ESTIMATE,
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
      requirePaid(input.allowPaid)
      const serp = await liveSerp(input.keyword, input, context)
      return report(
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
    },
  }),
  define({
    id: 'keywords.serp-competitors',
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
        'keywords.serp-competitors',
        { keywords, ...paidMeta(cost, input), domains },
        [
          ESTIMATE,
          'Based on DataForSEO SERP data for the given keywords only.',
        ],
      )
    },
  }),
  define({
    id: 'keywords.rank-check',
    category: 'keywords',
    requires: ['dataforseo', 'snapshots'],
    description:
      'Live Google organic position of a domain for a saved keyword list or explicit keywords (one paid SERP request per keyword, max 100). Requires allowPaid: true.',
    schema: z.strictObject({
      domain,
      list: listName.optional().describe('Saved list from keywords.saved'),
      keywords: z.array(seoKeyword).min(1).max(100).optional(),
      depth: z.number().int().min(10).max(100).optional(),
      ...market,
    }),
    run: async (input, context) => {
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
      const depth = input.depth ?? 100
      let cost: number | null = null
      const rows = []
      const failures: { keyword: string; code: string }[] = []
      for (const kw of keywords) {
        try {
          const serp = await liveSerp(kw, { ...input, depth }, context)
          cost = sumCost(cost, serp.cost)
          const hit = serp.organic.find((o) => matchesDomain(o.domain, target))
          rows.push({
            keyword: kw,
            position: hit?.position ?? null,
            absolutePosition: hit?.absolutePosition ?? null,
            url: hit?.url ?? null,
            topResult: serp.organic[0]?.domain ?? null,
            features: serp.features,
          })
        } catch (error) {
          if (error instanceof GwgError && error.code === 'DATAFORSEO_TASK')
            failures.push({ keyword: kw, code: error.code })
          else throw error
        }
      }
      if (failures.length)
        reasons.push(`${failures.length} keywords could not be checked.`)
      const findings: Finding[] = rows
        .filter((r) => r.position === null)
        .map((r) => ({
          code: 'not-in-top-results',
          severity: 'review' as const,
          url: `https://${target}/`,
          observation: `${target} was not found in the top ${depth} organic results for "${r.keyword}".`,
          verify:
            'Search the keyword in the same market (incognito) and check Search Console impressions before acting.',
        }))
      const ranked = rows.filter((r) => r.position !== null)
      return report(
        'keywords.rank-check',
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
