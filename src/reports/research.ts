import { createHash } from 'node:crypto'
import { parseHTML } from 'linkedom'
import { z } from 'zod'
import { CrawlSession } from '../crawl.js'
import { inspectHtml } from '../html.js'
import { failure, GwgError, type Report, report, webUrl } from '../model.js'
import { ahrefs, requirePaidAhrefs } from '../providers/ahrefs.js'
import {
  ahrefsCall,
  backlinksCall,
  businessInfoCall,
  contentAnalysisCall,
  costPreview,
  dryRun,
  labsCall,
  labsHistoricalBulkCall,
  mapsCall,
  serpCall,
} from '../providers/cost.js'
import {
  batchReasons,
  DataForSeoError,
  dataForSeo,
  items,
  num,
  obj,
  paidBatch,
  requirePaid,
  str,
} from '../providers/dataforseo.js'
import { competitorReview, reviewCompetitors } from './competitor-review.js'
import {
  ahrefsMeta,
  allowPaid,
  hostMatches,
  market,
  meta,
  provider,
  target,
} from './deep-offsite-links.js'
import { clusterKeywordList } from './deep-search-topics.js'
import { brandPattern } from './entity-mentions.js'
import { normalizeDomain, serpItems } from './keywords.js'
import { dedupe } from './keywords-saved.js'
import {
  type BriefSource,
  buildBrief,
  gridPoints,
} from './research-analysis.js'
import {
  analyzeRankedSample,
  normalizeRankings,
  validSerpKeyword,
} from './serp-overlap.js'
import {
  define,
  isoDay,
  type ReportDefinition,
  type RunContext,
} from './shared.js'
import { storeOf } from './technical-crawl.js'

const keyword = z.string().trim().min(1).max(80)
const keywords = z.array(keyword).min(1).max(30)
const paid = { allowPaid, dryRun }
const settings = { ...market, ...paid }
type Market = { locationCode?: number; languageCode?: string }
function region(input: Market) {
  return {
    location_code: input.locationCode ?? 2840,
    language_code: (input.languageCode ?? 'en').toLowerCase(),
  }
}
function rows(v: unknown, max = 100) {
  return Array.isArray(v) ? v.slice(0, max).map(obj) : []
}
function safe(value: unknown) {
  if (typeof value !== 'string') return ''
  try {
    return webUrl(value)
  } catch {
    return ''
  }
}
function onSite(url: string, domain: string) {
  return !!url && hostMatches(new URL(url).hostname, domain)
}
function requireData<T extends Report>(result: T, available: boolean) {
  if (!available) {
    result.coverage.status = 'unavailable'
    result.coverage.reasons.push(
      'No usable observations were returned. Missing evidence does not establish absence.',
    )
  }
  return result
}
const units =
  'Provider estimates of keyword coverage and monthly search traffic. Compare within one provider, date and market. Actual visits and revenue are unknown.'
const serpPath = 'serp/google/organic/live/advanced'
const serpLimits =
  'One market and one observation per query. Missing or lower-ranked results may be outside the returned sample.'
async function results(keyword: string, input: Market, ctx: RunContext) {
  const { result, cost } = await dataForSeo(
    serpPath,
    { keyword, ...region(input), depth: 10 },
    ctx,
  )
  // A billed response can still fail schema validation. Preserve its
  // disclosed charge alongside completed requests in the same batch.
  let all: ReturnType<typeof serpItems>
  try {
    all = serpItems(result, 200)
  } catch (error) {
    if (error instanceof GwgError)
      throw new DataForSeoError(error.code, error.message, cost)
    throw error
  }
  const organic = all
    .filter((i) => i.type === 'organic')
    .map((i) => ({
      position: num(i.rank_group),
      url: safe(i.url),
      title: str(i.title, 200),
    }))
    .filter(
      (i): i is { position: number; url: string; title: string } =>
        !!i.url && i.position !== null && i.position > 0,
    )
    .sort((a, b) => a.position - b.position)
    .slice(0, 10)
  const features = [...new Set(all.map((i) => str(i.type, 60)).filter(Boolean))]
  const peopleAlsoAsk = all
    .filter((i) => i.type === 'people_also_ask')
    .flatMap((i) => rows(i.items, 20))
    .map((i) => ({
      question: str(i.title, 300),
      answerUrl: safe(rows(i.expanded_element, 1)[0]?.url) || null,
    }))
    .filter((q) => q.question)
    .slice(0, 20)
  const relatedSearches = dedupe(
    all
      .filter((i) => i.type === 'related_searches')
      .flatMap((i) =>
        Array.isArray(i.items)
          ? i.items
              .slice(0, 30)
              .map((x) => str(x, 200) || str(obj(x).title, 200))
          : [],
      ),
  ).slice(0, 30)
  const block = all.find((i) => i.type === 'ai_overview')
  const references = [
    ...rows(block?.references),
    ...rows(block?.items).flatMap((i) => rows(i.references)),
  ]
    .map((i) => ({ url: safe(i.url), title: str(i.title, 200) }))
    .filter((i) => i.url)
    .slice(0, 20)
    .map((i) => ({ ...i, domain: new URL(i.url).hostname }))
  return {
    value: {
      keyword,
      organic,
      features,
      peopleAlsoAsk,
      relatedSearches,
      aiOverview: { present: !!block, references },
    },
    cost,
  }
}

const history = define({
  id: 'competitors.history',
  category: 'keywords',
  requires: ['dataforseo'],
  description:
    'Compare monthly organic keyword counts and estimated traffic for a domain and competitors from DataForSEO Labs. Preview with dryRun.',
  schema: z.strictObject({
    target,
    competitors: z.array(target).min(1).max(20),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    ...settings,
  }),
  run: async (input, ctx) => {
    const domains = [
      ...new Set([input.target, ...input.competitors].map(normalizeDomain)),
    ]
    if (
      domains.length < 2 ||
      input.startDate < '2020-10-01' ||
      input.startDate >= input.endDate ||
      input.endDate > isoDay(ctx.now ?? new Date()) ||
      Date.parse(input.endDate) - Date.parse(input.startDate) >
        366 * 5 * 86400000
    )
      throw new GwgError(
        'INVALID_INPUT',
        'Supply distinct domains and a past date range of at most five years starting on or after 2020-10-01.',
      )
    const path =
      'dataforseo_labs/google/historical_bulk_traffic_estimation/live'
    if (input.dryRun)
      return costPreview('competitors.history', [
        labsHistoricalBulkCall(path, domains.length),
      ])
    requirePaid(input.allowPaid)
    const { result, cost } = await dataForSeo(
      path,
      {
        targets: domains,
        ...region(input),
        date_from: input.startDate,
        date_to: input.endDate,
        item_types: ['organic'],
      },
      ctx,
    )
    const found = items(result, domains.length)
    const series = domains.map((domain) => {
      const raw = found.find((i) => str(i.target, 253).toLowerCase() === domain)
      const months = rows(obj(raw?.metrics).organic, 64)
        .filter(
          (i) =>
            Number.isInteger(i.year) &&
            Number.isInteger(i.month) &&
            Number(i.month) > 0 &&
            Number(i.month) <= 12,
        )
        .map((i) => ({
          month: `${i.year}-${String(i.month).padStart(2, '0')}`,
          estimatedTraffic: num(i.etv),
          keywords: num(i.count),
        }))
        .filter(
          (x) =>
            x.month >= input.startDate.slice(0, 7) &&
            x.month <= input.endDate.slice(0, 7) &&
            (x.estimatedTraffic !== null || x.keywords !== null),
        )
        .sort((a, b) => a.month.localeCompare(b.month))
      const first = months[0],
        last = months.at(-1)
      const change =
        first &&
        last &&
        first.month !== last.month &&
        first.estimatedTraffic !== null &&
        last.estimatedTraffic !== null
          ? last.estimatedTraffic - first.estimatedTraffic
          : null
      return { domain, months, estimatedTrafficChange: change }
    })
    const missing = series.filter((s) => !s.months.length).map((s) => s.domain)
    return requireData(
      report(
        'competitors.history',
        {
          ...meta(cost),
          ...region(input),
          startDate: input.startDate,
          endDate: input.endDate,
          series,
          missing,
        },
        [
          units,
          'Change compares the first and last available months per domain. Partial months and gaps can distort a comparison.',
          ...(missing.length
            ? ['Some domains have no monthly estimates.']
            : []),
        ],
      ),
      series.some((s) => s.months.length),
    )
  },
})

const pages = define({
  id: 'competitors.top-pages',
  category: 'keywords',
  requires: ['dataforseo', 'ahrefs'],
  description:
    'Rank a domain’s organic landing pages by estimated traffic using either DataForSEO Labs or Ahrefs Site Explorer. Preview with dryRun.',
  schema: z.strictObject({
    target,
    limit: z.number().int().min(1).max(200).optional(),
    provider,
    country: z
      .string()
      .regex(/^[a-z]{2}$/i)
      .optional()
      .describe('Ahrefs country, defaults to us.'),
    date: z.iso
      .date()
      .optional()
      .describe('Ahrefs observation day, defaults to today.'),
    ...settings,
  }),
  run: async (input, ctx) => {
    const domain = normalizeDomain(input.target),
      limit = input.limit ?? 30
    const viaAhrefs = input.provider === 'ahrefs'
    if (
      viaAhrefs
        ? input.locationCode || input.languageCode
        : input.country || input.date
    )
      throw new GwgError(
        'INVALID_INPUT',
        'Use country/date for Ahrefs, or locationCode/languageCode for DataForSEO.',
      )
    if (input.date && input.date > isoDay(ctx.now ?? new Date()))
      throw new GwgError(
        'INVALID_INPUT',
        'Choose today or an earlier observation date.',
      )
    const path = viaAhrefs
      ? 'site-explorer/top-pages'
      : 'dataforseo_labs/google/relevant_pages/live'
    if (input.dryRun)
      return costPreview('competitors.top-pages', [
        viaAhrefs
          ? ahrefsCall(path, 1, limit, [1, 1, 10, 1])
          : labsCall(path, 1, limit),
      ])
    if (viaAhrefs) requirePaidAhrefs(input.allowPaid)
    else requirePaid(input.allowPaid)
    const scope = viaAhrefs
      ? {
          country: (input.country ?? 'us').toLowerCase(),
          date: input.date ?? isoDay(ctx.now ?? new Date()),
        }
      : region(input)
    const data = viaAhrefs
      ? await ahrefs(
          path,
          {
            target: domain,
            ...scope,
            mode: 'subdomains',
            select: 'url,keywords,sum_traffic,top_keyword',
            order_by: 'sum_traffic:desc',
            limit,
          },
          'pages',
          ctx,
        )
      : await dataForSeo(
          path,
          {
            target: domain,
            ...scope,
            limit,
            order_by: ['metrics.organic.etv,desc'],
          },
          ctx,
        )
    const raw =
      'rows' in data ? data.rows.slice(0, limit) : items(data.result, limit)
    const pages = raw
      .map((i) => {
        const organic = obj(obj(i.metrics).organic)
        return {
          url: safe(viaAhrefs ? i.url : i.page_address),
          keywords: num(viaAhrefs ? i.keywords : organic.count),
          estimatedTraffic: num(viaAhrefs ? i.sum_traffic : organic.etv),
          topKeyword: str(i.top_keyword, 160) || null,
        }
      })
      .filter((p) => onSite(p.url, domain))
      .sort((a, b) => (b.estimatedTraffic ?? -1) - (a.estimatedTraffic ?? -1))
    return requireData(
      report(
        'competitors.top-pages',
        {
          ...('rows' in data ? ahrefsMeta(data.units) : meta(data.cost)),
          ...scope,
          domain,
          pages,
        },
        [
          units,
          `Limited to ${limit} provider results. Compare page topics and intent before prioritizing gaps.`,
        ],
      ),
      pages.length > 0,
    )
  },
})

const clusters = define({
  id: 'keywords.serp-clusters',
  category: 'keywords',
  requires: ['dataforseo'],
  description:
    'Group a local keywordList by word similarity, or compare exact URLs and paths in saved rankings. Only the keywords option requests paid Google results.',
  schema: z.strictObject({
    keywordList: z
      .array(
        z.strictObject({
          query: z.string().min(1).max(2000),
          volume: z.number().int().nonnegative().nullable().optional(),
        }),
      )
      .min(1)
      .max(5000)
      .optional()
      .describe(
        'Free word similarity. One estimated volume per keyword in the same market and period. Use null for unknown.',
      ),
    similarity: z
      .number()
      .min(0.1)
      .max(0.95)
      .optional()
      .describe('Word similarity for keywordList only. Defaults to 0.3.'),
    keywords: keywords.optional(),
    rankings: z
      .array(
        z.strictObject({
          keyword,
          urls: z
            .array(z.url({ protocol: /^https?$/ }).max(2048))
            .min(1)
            .max(10),
        }),
      )
      .min(2)
      .max(30)
      .optional(),
    threshold: z.number().int().min(1).max(10).optional(),
    match: z
      .enum(['path', 'exact'])
      .optional()
      .describe(
        'Path groups host and path variants by default. Exact preserves scheme, host, port, slash and query. Both ignore fragments.',
      ),
    ...settings,
  }),
  run: async (input, ctx) => {
    if (input.keywordList) {
      if (
        input.rankings ||
        input.keywords ||
        input.match ||
        input.threshold !== undefined ||
        input.locationCode !== undefined ||
        input.languageCode !== undefined
      )
        throw new GwgError(
          'INVALID_INPUT',
          'Use keywordList with optional similarity by itself. Supply rankings separately for URL overlap.',
        )
      const grouped = clusterKeywordList(input.keywordList, input.similarity)
      if (input.dryRun)
        return costPreview(
          'keywords.serp-clusters',
          [],
          ['Word similarity uses no provider calls or credits.'],
        )
      const missing = grouped.summary.missingVolume
      return report(
        'keywords.serp-clusters',
        { provider: 'supplied', mode: 'lexical', costUsd: 0, ...grouped },
        missing
          ? [
              missing +
                ' distinct keyword(s) lack volume. Affected totals are unknown. Use knownVolume only as a subtotal.',
            ]
          : [],
        [],
        [
          grouped.method.vectors,
          grouped.method.clustering,
          grouped.method.volumes,
          'These are wording groups only. No organic positions, shared pages or traffic were measured.',
        ],
      )
    }
    if (input.similarity !== undefined)
      throw new GwgError(
        'INVALID_INPUT',
        'Use similarity with keywordList. For URL overlap choose threshold and match.',
      )
    if (!!input.rankings === !!input.keywords)
      throw new GwgError(
        'INVALID_INPUT',
        'Provide one of keywordList, rankings or keywords.',
      )
    const terms = dedupe(
      input.keywords ?? input.rankings?.map((x) => x.keyword) ?? [],
    )
    if (
      terms.length < 2 ||
      (input.rankings && terms.length !== input.rankings.length)
    )
      throw new GwgError(
        'INVALID_INPUT',
        'Provide at least two distinct query labels.',
      )
    if (!terms.every(validSerpKeyword))
      throw new GwgError(
        'INVALID_INPUT',
        'Use readable keyword labels of up to 80 characters.',
      )
    let supplied: ReturnType<typeof normalizeRankings> | undefined
    try {
      supplied = input.rankings && normalizeRankings(input.rankings)
    } catch (error) {
      throw new GwgError(
        'INVALID_INPUT',
        error instanceof Error ? error.message : 'Check the supplied rankings.',
      )
    }
    if (input.dryRun)
      return costPreview(
        'keywords.serp-clusters',
        supplied ? [] : [serpCall(serpPath, terms, 10)],
        supplied ? ['Saved rankings use no provider calls or credits.'] : [],
      )
    if (!supplied) requirePaid(input.allowPaid)
    const batch = await paidBatch(supplied ? [] : terms, async (kw) => {
      const { value, cost } = await results(kw, input, ctx)
      const urls = value.organic
        .filter((i) => i.position <= 10 && i.url.length <= 2048)
        .map((i) => i.url)
      return {
        cost,
        value: {
          keyword: kw,
          urls,
          omitted: value.organic.length - urls.length,
        },
      }
    })
    const omitted = batch.done.reduce(
      (total, row) => total + row.value.omitted,
      0,
    )
    const rankings =
      supplied ??
      batch.done.map(({ value: { keyword, urls } }) => ({ keyword, urls }))
    const usable = rankings.filter((x) => x.urls.length > 0)
    const overlap = analyzeRankedSample(
      usable,
      input.threshold ?? 3,
      input.match ?? 'path',
    )
    return requireData(
      report(
        'keywords.serp-clusters',
        {
          ...(input.rankings
            ? { provider: 'supplied', costUsd: 0 }
            : { ...meta(batch.cost), ...region(input) }),
          mode: 'ranked',
          rankings,
          ...overlap,
          summary: {
            queries: terms.length,
            usable: usable.length,
            groups: overlap.clusters.length,
            unclustered: overlap.unclustered.length,
            pairs: overlap.pairs.length,
            qualifyingPairs: overlap.pairs.filter((p) => p.qualifies).length,
            differentDecisions: overlap.pairs.filter(
              (p) =>
                p.exactShared >= overlap.threshold !==
                p.pathShared >= overlap.threshold,
            ).length,
          },
          failures: batch.failures,
          skipped: batch.skipped,
          noResults: rankings
            .filter((x) => !x.urls.length)
            .map((x) => x.keyword),
        },
        [
          serpLimits,
          ...(omitted
            ? [
                `${omitted} result(s) outside the first ten organic positions or above 2048 URL characters were omitted.`,
              ]
            : []),
          ...overlap.warnings,
          ...batchReasons(batch, 'query requests'),
        ],
        [],
        [
          'Path compares host and path, ignoring www, scheme, port, query, fragment and trailing slash. Exact compares parsed URLs without fragments. A shared URL represents the primary under the selected rule.',
          'Each member meets the threshold with its primary. Members may disagree with each other. Positions are one-based indexes in the retained URL lists, counting each shared key once at its first occurrence.',
        ],
      ),
      usable.length >= 2,
    )
  },
})

const brief = define({
  id: 'keywords.content-brief',
  category: 'keywords',
  requires: ['dataforseo', 'web'],
  description:
    'Build a source-linked brief from a Google results sample, People Also Ask, related searches, and observed headings and terms on ranking pages.',
  schema: z.strictObject({
    keyword,
    pages: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe(
        'Ranking pages to inspect, default five. Set 0 for SERP features alone.',
      ),
    ...settings,
  }),
  run: async (input, ctx) => {
    const count = input.pages ?? 5
    if (input.dryRun)
      return costPreview(
        'keywords.content-brief',
        [serpCall(serpPath, [input.keyword], 10)],
        [`Up to ${count} public page inspections after the SERP call.`],
      )
    requirePaid(input.allowPaid)
    const { value, cost } = await results(input.keyword, input, ctx)
    const sources: BriefSource[] = value.organic.map((x) => ({ ...x }))
    const session = new CrawlSession(ctx.network)
    const failures = []
    for (const source of sources.slice(0, count)) {
      try {
        const p = await session.page(source.url, new URL(source.url).origin, {
          keepText: true,
          keepExtras: true,
        })
        if (p.status !== 200 || !p.text)
          throw new GwgError('NO_TEXT', 'No usable HTML body.')
        source.page = {
          h1: p.headings,
          subheadings: p.extras?.subheadings ?? [],
          wordCount: p.wordCount,
          text: p.text,
        }
      } catch (error) {
        failures.push({ position: source.position, code: failure(error).code })
      }
    }
    return requireData(
      report(
        'keywords.content-brief',
        {
          ...meta(cost),
          ...region(input),
          keyword: input.keyword,
          features: value.features,
          ...buildBrief(value, sources),
          failures,
        },
        [
          serpLimits,
          'Outline, terms and English-language intent are editorial suggestions from this sample. Body text includes boilerplate. Use the source positions to verify each topic. A returned AI Overview reference is unverified.',
          ...(failures.length
            ? [
                'Unavailable pages were excluded from heading and text frequencies.',
              ]
            : []),
        ],
      ),
      !!(
        sources.length ||
        value.peopleAlsoAsk.length ||
        value.relatedSearches.length
      ),
    )
  },
})

const placeId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{4,250}$/)
  .describe('Google Maps Place ID, exact match only.')
const organicObservation = z.strictObject({
  rank: z.number().int().min(1).max(100),
  placeId: placeId
    .nullable()
    .describe('Exact organic Place ID, or null when unreadable. Exclude ads.'),
  title: z.string().trim().min(1).max(200).optional(),
})
const savedGrid = z
  .strictObject({
    observedOn: z.iso.date(),
    cells: z
      .array(
        z.strictObject({
          row: z.number().int().min(0).max(6),
          col: z.number().int().min(0).max(6),
          organic: z.array(organicObservation).max(100),
          complete: z
            .boolean()
            .optional()
            .describe(
              'Set true only for a complete transcription of the returned organic sample. Otherwise misses stay unknown.',
            ),
        }),
      )
      .min(1)
      .max(49),
  })
  .describe(
    'Offline grid. Zero-based rows from north and columns from west. Omitted cells stay unknown.',
  )
const savedProfiles = z
  .strictObject({
    observedOn: z.iso.date(),
    profiles: z
      .array(
        z.strictObject({
          placeId,
          name: z.string().trim().min(1).max(180).optional(),
          category: z.string().trim().min(1).max(180).optional(),
          website: z
            .string()
            .max(2048)
            .refine(
              (v) => !!safe(v),
              'Use a public HTTP(S) website without credentials.',
            )
            .optional(),
          rating: z.number().min(1).max(5).optional(),
          reviews: z
            .number()
            .int()
            .min(0)
            .max(Number.MAX_SAFE_INTEGER)
            .optional(),
        }),
      )
      .min(1)
      .max(10),
  })
  .describe(
    'Offline comparison of dated public profile observations. Omit unknown fields.',
  )
function checkObservationDate(day: string | undefined, ctx: RunContext) {
  if (day && day > isoDay(ctx.now ?? new Date()))
    throw new GwgError(
      'INVALID_INPUT',
      'observedOn must be today or earlier in UTC.',
    )
}
const suppliedNotice =
  'User-supplied observations. The date, identifiers, sample scope and values were not independently verified. No provider requests were made.'
const mapsGrid = define({
  id: 'local.maps-grid',
  category: 'keywords',
  requires: ['dataforseo'],
  description:
    'Measure organic Google Maps visibility by exact Place ID across a grid. Use supplied observations offline or preview a paid sample with dryRun.',
  schema: z.strictObject({
    keyword,
    placeId,
    supplied: savedGrid.optional(),
    latitude: z.number().min(-85).max(85),
    longitude: z.number().min(-180).max(180),
    radiusKm: z.number().min(0.1).max(25),
    size: z.union([z.literal(3), z.literal(5), z.literal(7)]).optional(),
    zoom: z.number().int().min(3).max(21).optional(),
    depth: z.number().int().min(10).max(100).optional(),
    languageCode: market.languageCode,
    ...paid,
  }),
  run: async (input, ctx) => {
    const size = input.size ?? 3,
      zoom = input.zoom ?? 15,
      depth = input.depth ?? 20
    const points = gridPoints(
      input.latitude,
      input.longitude,
      input.radiusKm,
      size,
    )
    if (points.some((p) => Math.abs(p.lng) > 180))
      throw new GwgError(
        'INVALID_INPUT',
        'Grid crosses the date line. Reduce radiusKm or change the center.',
      )
    const supplied = input.supplied
    checkObservationDate(supplied?.observedOn, ctx)
    const saved = new Map<string, z.infer<typeof savedGrid>['cells'][number]>()
    for (const cell of supplied?.cells ?? []) {
      const key = `${cell.row},${cell.col}`
      if (cell.row >= size || cell.col >= size || saved.has(key))
        throw new GwgError(
          'INVALID_INPUT',
          'Use unique zero-based coordinates within this grid.',
        )
      const ranks = new Set<number>()
      const ids = new Set<string>()
      for (const l of cell.organic) {
        if (
          l.rank > depth ||
          ranks.has(l.rank) ||
          (l.placeId && ids.has(l.placeId))
        )
          throw new GwgError(
            'INVALID_INPUT',
            'Use distinct organic ranks within depth and one row per Place ID at each point.',
          )
        ranks.add(l.rank)
        if (l.placeId) ids.add(l.placeId)
      }
      saved.set(key, cell)
    }
    const path = 'serp/google/maps/live/advanced'
    if (input.dryRun)
      return costPreview(
        'local.maps-grid',
        supplied ? [] : [mapsCall(path, points.length, depth, input.keyword)],
      )
    if (!supplied) requirePaid(input.allowPaid)
    const language = (input.languageCode ?? 'en').toLowerCase()
    const batch = await paidBatch(points, async (point) => {
      const cell = saved.get(`${point.row},${point.col}`)
      const { result, cost } = supplied
        ? { result: [], cost: 0 }
        : await dataForSeo(
            path,
            {
              keyword: input.keyword,
              location_coordinate: `${point.lat},${point.lng},${zoom}z`,
              language_code: language,
              depth,
            },
            ctx,
          )
      if (!supplied && !Array.isArray(result[0]?.items))
        throw new GwgError('DATAFORSEO_RESPONSE', 'Missing Maps item list.')
      const listingItems = supplied ? [] : items(result, 200)
      const malformed =
        !supplied &&
        (listingItems.some((i) => !str(i.type)) ||
          (Array.isArray(result[0]?.items) && result[0].items.length > 200))
      const raw = supplied
        ? (cell?.organic ?? []).map((l) => ({
            placeId: l.placeId ?? '',
            title: l.title ?? '',
            rank: l.rank,
          }))
        : listingItems
            .filter((i) => i.type === 'maps_search')
            .map((i) => ({
              placeId: placeId.safeParse(i.place_id).data ?? '',
              title: str(i.title, 200),
              rank: num(i.rank_group),
            }))
      const listings = raw
        .filter(
          (i): i is { placeId: string; title: string; rank: number } =>
            i.rank !== null &&
            Number.isInteger(i.rank) &&
            i.rank > 0 &&
            i.rank <= depth,
        )
        .sort((a, b) => a.rank - b.rank)
      const identified = raw.filter((l) => l.placeId)
      const conflicts =
        new Set(listings.map((l) => l.rank)).size !== listings.length ||
        new Set(identified.map((l) => l.placeId)).size !== identified.length
      const incomplete =
        malformed ||
        (supplied && !cell?.complete) ||
        listings.length !== raw.length ||
        listings.some((i) => !i.placeId)
      const match = conflicts
        ? undefined
        : listings.find((l) => l.placeId === input.placeId)
      return {
        cost,
        value: {
          ...point,
          ...(supplied
            ? { recorded: !!cell, complete: cell?.complete ?? false }
            : {}),
          observed: listings.length,
          rank: match?.rank ?? null,
          state: match
            ? 'found'
            : !listings.length || incomplete || conflicts
              ? 'unknown'
              : 'not-in-sample',
          top: conflicts ? [] : listings.filter((i) => i.placeId).slice(0, 3),
        },
      }
    })
    const cells = batch.done.map((x) => x.value)
    const measured = cells.filter((p) => p.state !== 'unknown')
    const ranks = measured.flatMap((p) => (p.rank === null ? [] : [p.rank]))
    const rivals = new Map<
      string,
      { placeId: string; title: string; top3Points: number }
    >()
    for (const cell of measured) {
      const seen = new Set<string>()
      for (const l of cell.top) {
        if (
          l.rank === null ||
          l.rank > 3 ||
          l.placeId === input.placeId ||
          seen.has(l.placeId)
        )
          continue
        seen.add(l.placeId)
        const row = rivals.get(l.placeId) ?? {
          placeId: l.placeId,
          title: l.title,
          top3Points: 0,
        }
        row.top3Points++
        rivals.set(l.placeId, row)
      }
    }
    return requireData(
      report(
        'local.maps-grid',
        {
          ...(supplied
            ? {
                provider: 'supplied',
                costUsd: 0,
                observedOn: supplied.observedOn,
              }
            : meta(batch.cost)),
          keyword: input.keyword,
          placeId: input.placeId,
          language,
          size,
          radiusKm: input.radiusKm,
          zoom,
          depth,
          requested: points.length,
          measured: measured.length,
          unknown: cells.length - measured.length,
          notInSample: measured.length - ranks.length,
          found: ranks.length,
          top3: ranks.filter((n) => n <= 3).length,
          meanRankWhenFound: ranks.length
            ? ranks.reduce((a, b) => a + b, 0) / ranks.length
            : null,
          rivals: [...rivals.values()].sort(
            (a, b) => b.top3Points - a.top3Points,
          ),
          cells,
          failures: batch.failures,
          skipped: batch.skipped,
        },
        [
          ...(supplied ? [suppliedNotice] : batchReasons(batch, 'grid points')),
          'Rows run north to south. Radius measures center to edge, using a local flat-earth approximation. Paid listings are excluded. Unknown cells are excluded from coverage. Mean rank excludes misses. This is a sample, not a citywide average.',
        ],
      ),
      measured.length > 0,
    )
  },
})
const profiles = define({
  id: 'local.business-profiles',
  category: 'keywords',
  requires: ['dataforseo'],
  description:
    'Compare Google Business Profile ratings, reviews, categories and websites by exact Place ID. Use supplied observations offline or preview paid requests with dryRun.',
  schema: z.strictObject({
    placeId,
    competitors: z.array(placeId).min(1).max(9),
    supplied: savedProfiles.optional(),
    ...settings,
  }),
  run: async (input, ctx) => {
    const ids = [...new Set([input.placeId, ...input.competitors])]
    if (ids.length < 2)
      throw new GwgError('INVALID_INPUT', 'Choose at least one other profile.')
    const supplied = input.supplied
    checkObservationDate(supplied?.observedOn, ctx)
    const saved = new Map<
      string,
      z.infer<typeof savedProfiles>['profiles'][number]
    >()
    for (const p of supplied?.profiles ?? []) {
      if (
        !ids.includes(p.placeId) ||
        saved.has(p.placeId) ||
        Object.keys(p).length < 2
      )
        throw new GwgError(
          'INVALID_INPUT',
          'Use each requested Place ID at most once and include at least one observed profile field.',
        )
      saved.set(p.placeId, p)
    }
    const path = 'business_data/google/my_business_info/live'
    if (input.dryRun)
      return costPreview(
        'local.business-profiles',
        supplied ? [] : [businessInfoCall(path, ids.length)],
      )
    if (!supplied) requirePaid(input.allowPaid)
    const batch = await paidBatch(ids, async (id) => {
      if (supplied) {
        const p = saved.get(id)
        return {
          cost: 0,
          value: {
            placeId: id,
            matched: !!p,
            name: p?.name ?? null,
            category: p?.category ?? null,
            website: safe(p?.website) || null,
            rating: p?.rating ?? null,
            reviews: p?.reviews ?? null,
          },
        }
      }
      const { result, cost } = await dataForSeo(
        path,
        { keyword: `place_id:${id}`, ...region(input) },
        ctx,
      )
      const p = items(result, 10).find((i) => i.place_id === id)
      const rating = obj(p?.rating)
      const stars = num(rating.value),
        reviews = num(rating.votes_count)
      return {
        cost,
        value: {
          placeId: id,
          matched: !!p,
          name: str(p?.title, 180) || null,
          category: str(p?.category, 180) || null,
          website: safe(p?.url) || null,
          rating: stars !== null && stars >= 1 && stars <= 5 ? stars : null,
          reviews:
            reviews !== null && Number.isSafeInteger(reviews) && reviews >= 0
              ? reviews
              : null,
        },
      }
    })
    const targetRow = batch.done.find((x) => x.item === input.placeId)?.value
    const rows = batch.done.map(({ value: v }) => ({
      ...v,
      reviewDifferenceFromTarget:
        targetRow?.reviews != null && v.reviews !== null
          ? v.reviews - targetRow.reviews
          : null,
      ratingDifferenceFromTarget:
        targetRow?.rating != null && v.rating !== null
          ? Math.round((v.rating - targetRow.rating) * 100) / 100
          : null,
    }))
    return requireData(
      report(
        'local.business-profiles',
        {
          ...(supplied
            ? {
                provider: 'supplied',
                costUsd: 0,
                observedOn: supplied.observedOn,
              }
            : { ...meta(batch.cost), ...region(input) }),
          target: input.placeId,
          profiles: rows,
          failures: batch.failures,
          skipped: batch.skipped,
        },
        [
          ...(supplied
            ? [suppliedNotice]
            : batchReasons(batch, 'profile requests')),
          ...(!targetRow?.matched
            ? ['Target profile unavailable. No differences can be calculated.']
            : []),
          'Only public fields on matched Place IDs are compared. Missing fields remain null. Rating and review gaps do not establish what caused a ranking difference.',
        ],
      ),
      rows.some((x) => x.matched),
    )
  },
})

const mentions = define({
  id: 'links.unlinked-mentions',
  category: 'keywords',
  requires: ['web', 'dataforseo'],
  description:
    'Find brand mentions in DataForSEO Content Analysis or supplied URLs. Check current HTML for brand text and links before suggesting review.',
  schema: z.strictObject({
    brand: z.string().trim().min(2).max(100),
    target,
    urls: z.array(z.url().max(2048)).min(1).max(25).optional(),
    limit: z.number().int().min(1).max(25).optional(),
    ...paid,
  }),
  run: async (input, ctx) => {
    const domain = normalizeDomain(input.target),
      n = input.limit ?? 10,
      path = 'content_analysis/search/live'
    if (input.dryRun)
      return costPreview(
        'links.unlinked-mentions',
        input.urls ? [] : [contentAnalysisCall(path, n)],
        ['Candidate pages are inspected over HTTP when run.'],
      )
    let cost: number | null = 0
    let urls = input.urls?.map((u) => webUrl(u))
    if (!urls) {
      requirePaid(input.allowPaid)
      const result = await dataForSeo(
        path,
        { keyword: input.brand, limit: n },
        ctx,
      )
      cost = result.cost
      urls = items(result.result, n).map((i) => safe(i.url))
    }
    const sources = [
      ...new Set(urls.filter((u) => u && !onSite(u, domain))),
    ].slice(0, input.limit ?? 25)
    const session = new CrawlSession(ctx.network)
    const checked = []
    const brand = brandPattern(input.brand)
    for (const url of sources) {
      try {
        const response = await session.html(url, new URL(url).origin)
        if (response.status !== 200)
          throw new GwgError('HTTP_ERROR', 'Source did not return 200.')
        const page = inspectHtml(response)
        // Keep the shared link and base-URL rules. The shared textContent
        // extraction joins adjacent headings, which loses word boundaries.
        // Reparse the same bounded response locally, without a second request.
        const { document } = parseHTML(response.body)
        for (const el of document.querySelectorAll(
          'script,style,noscript,template,[hidden]',
        ))
          el.remove()
        // biome-ignore lint/performance/useDomNodeTextContent: linkedom runs without layout and innerText keeps block separators.
        const visible = (document.body?.innerText ?? '')
          .normalize('NFC')
          .replace(/\s+/gu, ' ')
          .trim()
        const body = visible.slice(0, 200000)
        const match = brand.exec(body)
        const link = page.links.find((l) => onSite(l.url, domain))
        const clipped =
          visible.length > body.length ||
          page.truncated.some(
            (t) => t.startsWith('a[href]') || t.startsWith('Body text'),
          )
        const state = link
          ? 'linked'
          : clipped || !body
            ? 'unknown'
            : !match
              ? 'brand-not-seen'
              : 'candidate'
        checked.push({
          url,
          finalUrl: page.url,
          state,
          linkedUrl: link?.url ?? null,
          excerpt: match
            ? body.slice(
                Math.max(0, match.index - 50),
                match.index + match[0].length + 50,
              )
            : null,
          truncated: clipped,
        })
      } catch (e) {
        checked.push({ url, state: 'unknown', code: failure(e).code })
      }
    }
    const candidates = checked
      .filter((x) => x.state === 'candidate')
      .map((x) => x.url)
    return requireData(
      report(
        'links.unlinked-mentions',
        {
          ...meta(cost),
          provider: input.urls ? 'supplied' : 'DataForSEO',
          target: domain,
          brand: input.brand,
          checked,
          candidates,
        },
        [
          'A candidate has a case-insensitive, standalone literal name in the inspected HTML with no direct domain link. Names joined to other letters may be missed in scripts without spaces. Check for namesakes, scripts and tracking redirects before approaching anyone. No outreach is sent.',
        ],
        candidates.map((url) => ({
          url,
          code: 'unlinked-mention-candidate',
          severity: 'review',
          observation:
            'Brand text observed with no direct link in the extracted HTML.',
          verify:
            'Confirm context and rendered links. Identify the specific page that would help a reader.',
        })),
      ),
      checked.some((x) => x.state !== 'unknown'),
    )
  },
})

const broken = define({
  id: 'links.broken-opportunities',
  category: 'keywords',
  requires: ['dataforseo', 'web'],
  description:
    'Check competitor backlinks flagged as broken. Confirm both a linked source and a 404 or 410 destination before recommending review.',
  schema: z.strictObject({
    competitor: target,
    limit: z.number().int().min(1).max(25).optional(),
    ...paid,
  }),
  run: async (input, ctx) => {
    const competitor = normalizeDomain(input.competitor),
      n = input.limit ?? 10,
      path = 'backlinks/backlinks/live'
    if (input.dryRun)
      return costPreview(
        'links.broken-opportunities',
        [backlinksCall(path, 1, n)],
        [
          `Up to ${2 * n} public source/target page checks, plus robots and redirects.`,
        ],
      )
    requirePaid(input.allowPaid)
    const { result, cost } = await dataForSeo(
      path,
      {
        target: competitor,
        include_subdomains: true,
        exclude_internal_backlinks: true,
        filters: ['is_broken', '=', true],
        limit: n,
      },
      ctx,
    )
    const session = new CrawlSession(ctx.network)
    const checked = []
    for (const row of items(result, n)) {
      const from = safe(row.url_from),
        to = safe(row.url_to)
      if (!from || !to || onSite(from, competitor) || !onSite(to, competitor))
        continue
      const evidence = {
        from,
        to,
        indexedStatus: num(row.url_to_status_code),
        anchor: str(row.anchor, 180),
      }
      try {
        const source = await session.page(from, new URL(from).origin)
        if (source.status !== 200 || !source.links.some((l) => l.url === to)) {
          checked.push({ ...evidence, state: 'source-link-unconfirmed' })
          continue
        }
        const dest = await session.page(to, new URL(to).origin)
        checked.push({
          ...evidence,
          status: dest.status,
          finalUrl: dest.url,
          state: [404, 410].includes(dest.status)
            ? 'confirmed-broken'
            : dest.status === 200
              ? 'recovered'
              : 'unknown',
        })
      } catch (e) {
        checked.push({ ...evidence, state: 'unknown', code: failure(e).code })
      }
    }
    const confirmed = checked.filter((x) => x.state === 'confirmed-broken')
    return requireData(
      report(
        'links.broken-opportunities',
        {
          ...meta(cost),
          competitor,
          checked,
          confirmedCount: confirmed.length,
        },
        [
          'Only a current HTML source link and a destination returning 404 or 410 qualify. Check relevance and rights before proposing an alternative. Provider coverage and delivery vary.',
        ],
        confirmed.map((x) => ({
          code: 'broken-link-opportunity',
          severity: 'review',
          url: x.from,
          observation: `Source links to ${x.to}, which returned ${'status' in x ? x.status : ''}.`,
          verify:
            'Inspect the link context and verify that your replacement answers the same need.',
        })),
      ),
      checked.some(
        (x) => x.state === 'confirmed-broken' || x.state === 'recovered',
      ),
    )
  },
})

type Observation = {
  keyword: string
  domain: string
  position: number | null
  url: string | null
  title: string | null
  bodyHash: string | null
  observedAt: string
}
type Baseline = { version: 1; observations: Observation[] }
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const monitor = define({
  id: 'competitors.monitor',
  category: 'keywords',
  requires: ['snapshots', 'web', 'dataforseo'],
  description:
    'Review supplied buyer rankings offline with saved AI and page evidence, or track Google rank, landing page and HTML changes with paid samples and a local baseline.',
  schema: z.strictObject({
    target,
    competitors: z.array(target).min(1).max(5),
    keywords,
    review: competitorReview.optional(),
    checkPages: z.number().int().min(0).max(20).optional(),
    ...settings,
  }),
  run: async (input, ctx) => {
    const domains = [
        ...new Set([input.target, ...input.competitors].map(normalizeDomain)),
      ].sort(),
      terms = dedupe(input.keywords)
        .map((s) => s.toLowerCase())
        .sort()
    if (domains.length < 2)
      throw new GwgError(
        'INVALID_INPUT',
        'At least one distinct competitor is required.',
      )
    if (input.review) {
      if (
        input.allowPaid ||
        input.dryRun ||
        input.checkPages !== undefined ||
        input.locationCode !== undefined ||
        input.languageCode !== undefined
      )
        throw new GwgError(
          'INVALID_INPUT',
          'Offline review uses only the market in review. Omit live settings, checkPages, dryRun and paid approval.',
        )
      if (
        domains.length !== input.competitors.length + 1 ||
        terms.length !== input.keywords.length
      )
        throw new GwgError(
          'INVALID_INPUT',
          'Use distinct keywords and competitor domains for offline review.',
        )
      return reviewCompetitors(
        input.review,
        normalizeDomain(input.target),
        domains,
        terms,
        ctx,
      )
    }
    const limit = input.checkPages ?? 5
    if (input.dryRun)
      return costPreview(
        'competitors.monitor',
        [serpCall(serpPath, terms, 10)],
        [
          `Checks up to ${limit} ranking pages and updates the local baseline when run.`,
        ],
      )
    requirePaid(input.allowPaid)
    const scope = { ...region(input), domains, terms }
    const id = `rivals-${digest(JSON.stringify(scope))}`
    const store = storeOf(ctx)
    const before = await store.read<Baseline>(id)
    if (before && (!Array.isArray(before.observations) || before.version !== 1))
      throw new GwgError('STORE_FORMAT', 'Incompatible competitor baseline.')
    const key = (x: { keyword: string; domain: string }) =>
      JSON.stringify([x.keyword, x.domain])
    const prior = new Map((before?.observations ?? []).map((x) => [key(x), x]))
    const saved = new Map(prior)
    const batch = await paidBatch(terms, (kw) => results(kw, input, ctx))
    const session = new CrawlSession(ctx.network)
    const hashes = new Map<string, string | null>()
    const pageFailures: { url: string; code: string }[] = []
    const observations: (Observation & {
      previous: Observation | null
      rankGain: number | null
      bodyChanged: boolean | null
      change: string
    })[] = []
    const missingQueries = []
    const observedAt = (ctx.now ?? new Date()).toISOString()
    for (const { item: keyword, value } of batch.done) {
      if (!value.organic.length) {
        missingQueries.push(keyword)
        continue
      }
      for (const domain of domains) {
        const hit = value.organic.find((x) => onSite(x.url, domain))
        const url = hit?.url ?? null
        if (url && !hashes.has(url) && hashes.size < limit) {
          try {
            const p = await session.page(url, new URL(url).origin, {
              keepText: true,
            })
            if (
              p.status !== 200 ||
              !p.text ||
              p.truncated.some((t) => t.startsWith('Body text'))
            )
              throw new GwgError('BODY_UNAVAILABLE', 'No complete body.')
            hashes.set(url, digest(p.text))
          } catch (error) {
            hashes.set(url, null)
            pageFailures.push({ url, code: failure(error).code })
          }
        }
        const current: Observation = {
          keyword,
          domain,
          url,
          title: hit?.title ?? null,
          position: hit?.position ?? null,
          observedAt,
          bodyHash: url ? (hashes.get(url) ?? null) : null,
        }
        const previous = prior.get(key(current))
        const comparable = !!url && previous?.url === url
        const rankGain =
          previous?.position != null && current.position != null
            ? previous.position - current.position
            : null
        const bodyChanged =
          comparable && previous?.bodyHash && current.bodyHash
            ? previous.bodyHash !== current.bodyHash
            : null
        const change = !previous
          ? 'baseline'
          : previous.url === url
            ? 'same-url-or-both-absent'
            : !url
              ? 'left-sample'
              : !previous.url
                ? 'entered-sample'
                : 'changed-url'
        observations.push({
          ...current,
          previous: previous ?? null,
          rankGain,
          bodyChanged,
          change,
        })
        saved.set(key(current), current)
      }
    }
    const reasons = [
      serpLimits,
      ...batchReasons(batch, 'keyword requests'),
      'Gains are previous position minus current position. Body comparisons require the same URL and two complete extracted texts. Dynamic copy can cause a change. Unobserved queries retain their earlier baseline.',
    ]
    if (pageFailures.length || missingQueries.length)
      reasons.push('Some pages or queries lacked usable evidence.')
    let savedBaseline = false
    if (observations.length)
      try {
        await store.write(id, { version: 1, observations: [...saved.values()] })
        savedBaseline = true
      } catch (error) {
        reasons.push(
          `Local baseline write failed (${failure(error).code}). Keep this report before retrying.`,
        )
      }
    const frequency = domains
      .map((domain) => {
        const rows = observations.filter((o) => o.domain === domain)
        return {
          domain,
          queriesObserved: rows.length,
          queriesFound: rows.filter((o) => o.position !== null).length,
          top3: rows.filter((o) => o.position !== null && o.position <= 3)
            .length,
        }
      })
      .sort((a, b) => b.queriesFound - a.queriesFound || b.top3 - a.top3)
    return requireData(
      report(
        'competitors.monitor',
        {
          ...meta(batch.cost),
          ...scope,
          target: normalizeDomain(input.target),
          frequency,
          observations,
          failures: batch.failures,
          skipped: batch.skipped,
          missingQueries,
          pageFailures,
          savedBaseline,
          baselineId: id,
        },
        reasons,
      ),
      observations.length > 0,
    )
  },
})

export const reports: ReportDefinition[] = [
  history,
  pages,
  monitor,
  clusters,
  brief,
  mapsGrid,
  profiles,
  mentions,
  broken,
]
