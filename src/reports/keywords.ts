import { z } from 'zod'
import { searchConsole } from '../google.js'
import {
  coverageGaps,
  type Finding,
  GwgError,
  report,
  webUrl,
} from '../model.js'
import {
  costPreview,
  dryRun,
  googleAdsCall,
  labsCall,
  serpCall,
} from '../providers/cost.js'
import {
  batchReasons,
  DataForSeoError,
  dataForSeo,
  failureCost,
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
import {
  gapExport,
  rankingExport,
  suppliedGaps,
  suppliedRankings,
} from './supplied-exports.js'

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

const phrase = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()
function metric(value: unknown, upper = Number.MAX_SAFE_INTEGER) {
  const v = num(value)
  return v !== null && v >= 0 && v <= upper ? v : null
}
function count(value: unknown, upper = Number.MAX_SAFE_INTEGER) {
  const v = metric(value, upper)
  return v !== null && Number.isSafeInteger(v) ? v : null
}
function position(value: unknown) {
  return count(value) || null
}
function keywordMetrics(item: Record<string, unknown>) {
  const r = keywordRow(item)
  return {
    ...r,
    keyword: r.keyword.trim(),
    searchVolume: count(r.searchVolume),
    cpc: metric(r.cpc),
    difficulty: metric(r.difficulty, 100),
    competition: metric(r.competition, 1),
  }
}
function rankEvidence(serp: Record<string, unknown>, target: string) {
  if (serp.type !== undefined && serp.type !== 'organic') return null
  const pos = position(serp.rank_group)
  if (!pos || typeof serp.url !== 'string') return null
  try {
    const url = webUrl(serp.url)
    if (!matchesDomain(new URL(url).hostname.toLowerCase(), target)) return null
    return { url, position: pos }
  } catch {
    return null
  }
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
    .map(keywordMetrics)
    .filter((r) => r.keyword)
  const raw = result[0]?.items
  const malformed =
    Array.isArray(raw) && rows.length < Math.min(raw.length, limit)
  return { rows, cost, malformed, totalCount: count(result[0]?.total_count) }
}

/** Score = searchVolume × (100 − difficulty) / 100; unknown difficulty counts as 50. */
export function opportunityScore(row: KeywordRow) {
  const difficulty = row.difficulty ?? 50
  return round(((row.searchVolume ?? 0) * (100 - difficulty)) / 100, 1)
}

function rankedRow(item: Record<string, unknown>, target: string) {
  const kd = keywordMetrics(obj(item.keyword_data))
  const serp = obj(obj(item.ranked_serp_element).serp_item)
  const rank = rankEvidence(serp, target)
  return kd.keyword && rank
    ? [
        {
          ...kd,
          ...rank,
          absolutePosition: position(serp.rank_absolute),
          estimatedTraffic: metric(serp.etv),
        },
      ]
    : []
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
  let all: Record<string, unknown>[]
  try {
    all = serpItems(result, 300)
  } catch (error) {
    if (error instanceof GwgError)
      throw new DataForSeoError(error.code, error.message, cost)
    throw error
  }
  const organic = all
    .filter((i) => i.type === 'organic')
    .map((i) => ({
      position: num(i.rank_group),
      absolutePosition: position(i.rank_absolute),
      domain: new URL(String(i.url)).hostname.toLowerCase(),
      url: str(i.url, 4096),
      title: str(i.title, 300),
      description: str(i.description, 500),
    }))
    .sort(
      (a, b) =>
        (a.position ?? 999) - (b.position ?? 999) ||
        (a.absolutePosition ?? 999) - (b.absolutePosition ?? 999),
    )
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
    device:
      typeof first.device === 'string'
        ? first.device.trim().toLowerCase().slice(0, 30) || null
        : null,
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
      const { rows, cost, totalCount, malformed } = await ideas(
        input.seeds,
        input,
        limit,
        context,
      )
      const reasons: string[] = []
      if (malformed) reasons.push('Ignored malformed keyword idea rows.')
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
          keyword: str(r.keyword, 200).trim(),
          searchVolume: count(r.search_volume),
          cpc: metric(r.cpc),
          competition: str(r.competition, 20),
          competitionIndex: count(r.competition_index, 100),
          monthlySearches: (Array.isArray(r.monthly_searches)
            ? r.monthly_searches
            : []
          )
            .slice(0, 24)
            .map((m) => {
              const o = obj(m)
              return {
                year: count(o.year, 9999),
                month: count(o.month, 12),
                searchVolume: count(o.search_volume),
              }
            })
            .filter((m) => m.year && m.month),
        }))
        .filter((r) => r.keyword)
        .sort(
          (a, b) =>
            (b.searchVolume ?? -1) - (a.searchVolume ?? -1) ||
            a.keyword.localeCompare(b.keyword),
        )
      const returned = new Set(rows.map((r) => phrase(r.keyword)))
      const requested = new Set(keywords.map(phrase))
      const unmatched = rows
        .filter((r) => !requested.has(phrase(r.keyword)))
        .map((r) => r.keyword)
      const missing = keywords.filter((k) => !returned.has(phrase(k)))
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
          `${missing.length} requested phrases had no exact returned row after case and whitespace normalization. Close variants may be grouped. Missing does not mean zero searches.`,
        )
      if (unmatched.length)
        reasons.push(
          'Some returned phrases differ from the request. Check unmatched before attributing volume to any variant.',
        )
      if (rows.length !== returned.size)
        reasons.push(
          'Repeated keyword rows are not independent estimates. Avoid summing them.',
        )
      const output = report(
        'keywords.volume',
        { ...paidMeta(cost, input), keywords: rows, missing, unmatched },
        reasons,
        [],
        notes,
      )
      if (!rows.length) output.coverage.status = 'unavailable'
      return output
    },
  }),
  define({
    id: 'keywords.new-targets',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Score keyword ideas by volume × (100 − difficulty) / 100. With a site, exclude queries observed in the Search Console sample. Paid, requires allowPaid: true.',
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
      let exclusionSample: {
        status: 'partial' | 'available' | 'unavailable'
        returnedQueries: number
        observedQueries: number
        capped: boolean
      } | null = null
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
        const gaps = coverageGaps(gsc.coverage)
        const capped =
          gsc.data.rows.length >= 10000 ||
          gaps.some((gap) => gap.startsWith('Row limit reached'))
        if (capped)
          reasons.push(
            'Exclusions use at most 10,000 Search Console query rows. Some existing queries may remain.',
          )
        existing = new Set(
          gsc.data.rows
            .filter((r) => r.impressions > 0)
            .map((r) => phrase(r.keys[0] ?? ''))
            .filter(Boolean),
        )
        exclusionSample = {
          status: !existing.size
            ? 'unavailable'
            : gaps.length || capped
              ? 'partial'
              : 'available',
          returnedQueries: gsc.data.rows.length,
          observedQueries: existing.size,
          capped,
        }
        reasons.push(
          'A remaining idea is absent from the exclusion sample. Check for prior traffic and a suitable existing page before writing a new page.',
          'Exclusions match positive-impression queries after case and whitespace normalization. Anonymized and close-variant queries can remain.',
          ...(!existing.size
            ? [
                'No positive-impression Search Console queries were available for exclusion.',
              ]
            : []),
          ...gsc.coverage.reasons,
        )
      } else
        reasons.push(
          'No site provided, so queries the site already ranks for were not excluded.',
        )
      const { rows, cost, totalCount, malformed } = await ideas(
        input.seeds,
        input,
        limit,
        context,
      )
      if (totalCount !== null && totalCount > rows.length)
        reasons.push(`Filtered ${rows.length} of ${totalCount} provider ideas.`)
      else if (totalCount === null && rows.length >= limit)
        reasons.push(`Row limit ${limit} reached. Additional ideas may exist.`)
      if (malformed) reasons.push('Ignored malformed keyword idea rows.')
      if (!rows.length) reasons.push('No usable keyword ideas were returned.')
      const known = (r: KeywordRow) => existing.has(phrase(r.keyword))
      const unknownVolume = rows.filter(
        (r) => !known(r) && r.searchVolume === null,
      ).length
      if (unknownVolume)
        reasons.push(
          `Skipped ${unknownVolume} ideas without usable search volume.`,
        )
      const minVolume = input.minVolume ?? 10
      const eligible = rows.filter(
        (r) =>
          !known(r) && r.searchVolume !== null && r.searchVolume >= minVolume,
      )
      const unknownDifficulty = eligible.filter(
        (r) => r.difficulty === null,
      ).length
      if (unknownDifficulty)
        reasons.push(
          input.maxDifficulty === undefined
            ? `Used difficulty 50 for ${unknownDifficulty} unscored ideas.`
            : `Skipped ${unknownDifficulty} ideas without difficulty under the explicit ceiling.`,
        )
      const opportunities = eligible
        .filter(
          (r) =>
            input.maxDifficulty === undefined ||
            (r.difficulty !== null && r.difficulty <= input.maxDifficulty),
        )
        .map((r) => ({
          ...r,
          score: opportunityScore(r),
          difficultyKnown: r.difficulty !== null,
          priorVisibility:
            !exclusionSample || exclusionSample.status === 'unavailable'
              ? 'unknown'
              : 'not-in-sample',
        }))
        .sort((a, b) => b.score - a.score || a.keyword.localeCompare(b.keyword))
      const output = report(
        'keywords.new-targets',
        {
          seeds: dedupe(input.seeds),
          site: input.site ?? null,
          searchWindow,
          exclusionSample,
          ...paidMeta(cost, input),
          scoring: {
            formula: 'score = searchVolume × (100 − difficulty) / 100',
            unknownDifficulty: 50,
            minVolume,
            maxDifficulty: input.maxDifficulty ?? null,
          },
          totalCount,
          ideasReturned: rows.length,
          unknownVolume,
          unknownDifficulty,
          excludedExisting: rows.filter(known).length,
          opportunities,
        },
        reasons,
      )
      if (!rows.length) output.coverage.status = 'unavailable'
      return output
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
      const target = normalizeDomain(input.domain)
      if (input.dryRun)
        return costPreview('keywords.domain-rankings', [
          labsCall(
            'dataforseo_labs/google/ranked_keywords/live',
            1,
            input.limit ?? 200,
          ),
        ])
      requirePaid(input.allowPaid)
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
      const raw = result[0]?.items
      const rows = items(result, limit)
        .flatMap((item) => rankedRow(item, target))
        .sort(
          (a, b) =>
            (b.estimatedTraffic ?? -1) - (a.estimatedTraffic ?? -1) ||
            (a.position ?? 999) - (b.position ?? 999) ||
            a.keyword.localeCompare(b.keyword),
        )
      const total = count(result[0]?.total_count)
      const reasons: string[] = []
      if (!rows.length)
        reasons.push(
          'No usable organic rankings for this domain and market. The domain may still rank.',
        )
      if (Array.isArray(raw) && rows.length < Math.min(limit, raw.length))
        reasons.push(
          'Omitted non-organic, invalid or out-of-domain ranking records.',
        )
      if (total === null && rows.length >= limit)
        reasons.push(`Row limit ${limit} reached. More rankings may exist.`)
      if (total !== null && total > rows.length)
        reasons.push(`Returned ${rows.length} of ${total} ranked keywords.`)
      const output = report(
        'keywords.domain-rankings',
        {
          domain: target,
          ...paidMeta(cost, input),
          totalCount: total,
          keywords: rows,
        },
        reasons,
        [],
        [
          ESTIMATE,
          'Positions come from DataForSEO crawls and can lag live results.',
        ],
      )
      if (!rows.length) output.coverage.status = 'unavailable'
      return output
    },
  }),
  define({
    id: 'keywords.competitor-only',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Compare dated organic ranking exports offline, or preview paid DataForSEO intersections. Withhold queries with owner evidence.',
    schema: z.strictObject({
      domain,
      supplied: gapExport.optional(),
      competitors: z.array(domain).min(1).max(5),
      limit: limitField(1000, 200),
      ...market,
    }),
    run: async (input, context) => {
      const target = normalizeDomain(input.domain)
      const competitors = [
        ...new Set(input.competitors.map(normalizeDomain)),
      ].filter((c) => c !== target)
      if (!competitors.length)
        throw new GwgError(
          'INVALID_INPUT',
          'Provide at least one competitor different from the domain.',
        )
      if (input.supplied)
        return suppliedGaps(
          'keywords',
          target,
          competitors,
          input.supplied,
          input,
          input.limit ?? 200,
          1,
          context,
        )
      if (input.dryRun)
        return costPreview('keywords.competitor-only', [
          labsCall(
            'dataforseo_labs/google/domain_intersection/live',
            competitors.length,
            input.limit ?? 200,
          ),
        ])
      requirePaid(input.allowPaid)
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
            costUsd: res.cost,
            items: items(res.result, limit),
            totalCount: count(res.result[0]?.total_count),
          },
          cost: res.cost,
        }
      })
      const reasons = batchReasons(batch, 'competitor requests')
      const contradictions = new Set<string>()
      let skippedRows = 0
      for (const { item: competitor, value } of batch.done) {
        if (value.totalCount !== null && value.totalCount > value.items.length)
          reasons.push(
            `${competitor}: returned ${value.items.length} of ${value.totalCount} provider rows.`,
          )
        else if (value.totalCount === null && value.items.length >= limit)
          reasons.push(`${competitor}: reached the ${limit} row limit.`)
        for (const item of value.items) {
          const kd = keywordMetrics(obj(item.keyword_data))
          const key = phrase(kd.keyword)
          if (item.second_domain_serp_element != null) {
            contradictions.add(key)
            continue
          }
          const rank = rankEvidence(
            obj(item.first_domain_serp_element),
            competitor,
          )
          if (!key || !rank) {
            skippedRows++
            continue
          }
          const entry = gap.get(key) ?? { ...kd, competitors: [] }
          const duplicate = entry.competitors.find(
            (c) => c.domain === competitor,
          )
          if (duplicate) {
            if ((duplicate.position ?? Infinity) > rank.position)
              Object.assign(duplicate, rank)
          } else entry.competitors.push({ domain: competitor, ...rank })
          gap.set(key, entry)
        }
      }
      for (const key of contradictions) gap.delete(key)
      if (contradictions.size)
        reasons.push(
          'Excluded phrases with conflicting target ranking evidence.',
        )
      if (skippedRows)
        reasons.push(
          'Ignored incomplete, non-organic or out-of-domain rival records.',
        )
      const costComplete = batch.costComplete
      if (!gap.size)
        reasons.push(
          'No supported gaps in these samples. Ranking coverage remains unknown outside the sample.',
        )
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
      const output = report(
        'keywords.competitor-only',
        {
          domain: target,
          competitors,
          samples: batch.done.map(({ item: domain, value }) => ({
            domain,
            totalCount: value.totalCount,
            returned: value.items.length,
            costUsd: value.costUsd,
          })),
          failures: batch.failures,
          skipped: batch.skipped,
          ...paidMeta(batch.cost, input),
          costComplete,
          keywords: rows,
        },
        reasons,
        [],
        [
          ESTIMATE,
          `Each competitor query returned at most ${limit} keywords; the gap list is a sample, not exhaustive.`,
          "Not ranking means absent from DataForSEO's tracked results for the target domain.",
        ],
      )
      if (!batch.done.length || (!rows.length && skippedRows))
        output.coverage.status = 'unavailable'
      return output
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
        return { result: [], cost: failureCost(error) }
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
          costComplete: overview.cost !== null && rivals.cost !== null,
          organic: shape(obj(metrics.organic)),
          paid: shape(obj(metrics.paid)),
          competitors,
        },
        [
          ESTIMATE,
          ...batchReasons(
            {
              failures,
              skipped: [],
              stoppedBy: null,
              costComplete: overview.cost !== null && rivals.cost !== null,
            },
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
          domain: str(i.domain, 253).toLowerCase().trim(),
          keywordsRanked: count(i.keywords_count),
          matchingQueries: Object.entries(obj(i.keywords_positions))
            .filter(([q]) => keywords.some((k) => phrase(k) === phrase(q)))
            .slice(0, 10)
            .map(([query, positions]) => ({
              query,
              positions: Array.isArray(positions)
                ? positions.filter((p) => position(p) !== null).slice(0, 10)
                : [],
            }))
            .filter((r) => r.positions.length),
          averagePosition: metric(i.avg_position) || null,
          medianPosition: metric(i.median_position) || null,
          visibility: metric(i.visibility),
          estimatedTraffic: metric(i.etv),
        }))
        .filter((d) => {
          try {
            return (
              !!d.domain &&
              d.domain.length <= 253 &&
              !/[/:@?#]/.test(d.domain) &&
              !!normalizeDomain(d.domain) &&
              (d.keywordsRanked !== null || d.matchingQueries.length > 0)
            )
          } catch {
            return false
          }
        })
        .sort(
          (a, b) =>
            (b.keywordsRanked ?? 0) - (a.keywordsRanked ?? 0) ||
            (a.averagePosition ?? 999) - (b.averagePosition ?? 999) ||
            a.domain.localeCompare(b.domain),
        )
      const totalCount = count(result[0]?.total_count)
      const reasons: string[] = []
      const raw = result[0]?.items
      if (Array.isArray(raw) && Math.min(raw.length, limit) > domains.length)
        reasons.push('Ignored malformed domains or rows without rank evidence.')
      if (!domains.length)
        reasons.push('No usable domain evidence returned for this sample.')
      if (totalCount !== null && totalCount > domains.length)
        reasons.push(`Showing ${domains.length} of ${totalCount} domains.`)
      if (totalCount === null && domains.length >= limit)
        reasons.push(`Row limit ${limit} reached. More domains may exist.`)
      const output = report(
        'keywords.serp-domains',
        { keywords, ...paidMeta(cost, input), domains, totalCount },
        reasons,
        [],
        [
          ESTIMATE,
          'Up to 10 matching queries per domain and 10 positions per query are shown. Results cover only the requested terms.',
        ],
      )
      if (!domains.length) output.coverage.status = 'unavailable'
      return output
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
      const target = normalizeDomain(input.domain)
      if (!input.list && !input.keywords)
        throw new GwgError('INVALID_INPUT', 'Provide list or keywords.')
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
            costUsd: serp.cost,
            keyword: kw,
            device: serp.device,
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
      const failures = batch.failures.map(({ item: keyword, ...details }) => ({
        keyword,
        ...details,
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
      const costComplete = batch.costComplete
      const output = report(
        'keywords.live-rank',
        {
          domain: target,
          list: input.keywords ? null : (input.list ?? null),
          depth,
          costComplete,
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
        [
          'Matches include the domain and its subdomains. The top position uses organic rank_group.',
        ],
      )
      if (!rows.some((r) => r.organicResults))
        output.coverage.status = 'unavailable'
      return output
    },
  }),
]

export const reports: ReportDefinition[] = [
  bingOverview,
  savedReport,
  ...dataForSeoReports,
]
