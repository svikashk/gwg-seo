import { z } from 'zod'
import { GwgError } from '../model.js'
import { boundedText } from '../providers/http.js'
import { aggregate, compare, type Metrics, type Row } from './search-lib.js'
import { addDays, type RunContext, round } from './shared.js'

/** Symmetric decomposition of the exact click delta using unrounded CTRs. */
export function clickDrivers(before: Metrics, after: Metrics) {
  if (!before.impressions || !after.impressions) return null
  const ctrBefore = before.clicks / before.impressions,
    ctrAfter = after.clicks / after.impressions
  const exposure =
    ((after.impressions - before.impressions) * (ctrBefore + ctrAfter)) / 2
  const efficiency = after.clicks - before.clicks - exposure
  const check =
    exposure < efficiency
      ? after.position > before.position
        ? 'Check ranking losses by query and inspect indexing for the affected URL.'
        : 'Compare query mix, seasonal demand and search surfaces before changing the page.'
      : 'Inspect CTR by device and query. Review the live snippet and competing results.'
  return {
    impressionEffectClicks: round(exposure),
    ctrEffectClicks: round(efficiency),
    positionChange: round(after.position - before.position),
    verify: check,
  }
}
export function seasonality(
  before: Metrics,
  after: Metrics,
  priorBefore?: Metrics,
  priorAfter?: Metrics,
) {
  if (!priorBefore?.clicks || !priorAfter || !before.clicks) return null
  const multiplier = priorAfter.clicks / priorBefore.clicks
  const expected = before.clicks * multiplier
  return {
    priorBeforeClicks: priorBefore.clicks,
    priorAfterClicks: priorAfter.clicks,
    multiplier: round(multiplier, 4),
    expectedClicks: round(expected),
    residualClicks: round(after.clicks - expected),
    residualPct: expected
      ? round((100 * (after.clicks - expected)) / expected, 1)
      : null,
  }
}

const terms = z.array(z.string().trim().min(1).max(100)).min(1).max(50)
export const queryGroups = z
  .strictObject({
    brandTerms: terms.optional(),
    categories: z
      .array(z.strictObject({ name: z.string().trim().min(1).max(100), terms }))
      .max(20)
      .optional(),
    commercialTerms: terms.optional(),
  })
  .optional()
  .describe(
    'Opt in to query trends using whole literal phrases for brand, first matching category and commercial intent.',
  )
const phrase = (s: string) =>
  ' ' +
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim() +
  ' '
const matcher = (terms: string[]) => {
  const list = terms.map(phrase)
  if (list.some((s) => !s.trim()))
    throw new GwgError('INVALID_INPUT', 'Query terms need a letter or number.')
  return (q: string) => list.some((term) => q.includes(term))
}
export function queryBreakdown(
  groups: NonNullable<z.infer<typeof queryGroups>>,
) {
  const brand = groups.brandTerms ? matcher(groups.brandTerms) : null
  const categories = (groups.categories ?? []).map((c) => ({
    name: c.name,
    matches: matcher(c.terms),
  }))
  if (
    new Set(categories.map((c) => c.name)).size !== categories.length ||
    categories.some((c) => c.name === '(other)')
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Category names must be distinct and cannot use (other).',
    )
  const commercialTerms = groups.commercialTerms ?? [
    'price',
    'pricing',
    'cost',
    'buy',
    'discount',
    'demo',
    'alternative',
    'alternatives',
    'compare',
    'vs',
    'best',
    'review',
    'reviews',
    'trial',
    'quote',
  ]
  const commercial = matcher(commercialTerms)
  return (before: Row[], after: Row[]) => {
    const label = (r: Row) => {
      const q = phrase(r.query ?? '')
      return {
        ...r,
        brand: brand ? (brand(q) ? 'branded' : 'non-branded') : null,
        category: categories.find((c) => c.matches(q))?.name ?? '(other)',
        intent: commercial(q) ? 'commercial' : 'other',
      }
    }
    const b = before.map(label),
      a = after.map(label)
    const priorQueries = new Set(b.map((r) => r.query))
    const currentQueries = new Set(a.map((r) => r.query))
    const commonBefore = b.filter((r) => currentQueries.has(r.query))
    const commonAfter = a.filter((r) => priorQueries.has(r.query))
    const segment = (key: 'brand' | 'category' | 'intent') => {
      const classifier = (r: Row) =>
        (r as ReturnType<typeof label>)[key] ?? undefined
      return {
        current: aggregate(a, classifier),
        previous: aggregate(b, classifier),
        matched: compare(commonBefore, commonAfter, classifier),
      }
    }
    return {
      brand: brand ? segment('brand') : null,
      category: categories.length ? segment('category') : null,
      intent: segment('intent'),
      commercialTerms,
      rules: groups,
      examples: a
        .slice(0, 20)
        .map(({ query, brand, category, intent, clicks, impressions }) => ({
          query,
          brand,
          category,
          intent,
          clicks,
          impressions,
        })),
    }
  }
}

export const conversionInput = z
  .strictObject({
    goal: z.string().trim().min(1).max(100),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    minSessions: z.number().int().min(1).max(1000000).optional(),
    pages: z
      .array(
        z.strictObject({
          url: z.url().max(4096),
          organicSessions: z.number().int().positive().max(1e12),
          convertedSessions: z.number().int().min(0).max(1e12),
        }),
      )
      .min(1)
      .max(1000),
  })
  .optional()
  .describe(
    'Optional exact landing-page session aggregates for one conversion goal over the same dates. Omit personal data.',
  )
export type ConversionInput = z.infer<typeof conversionInput>
export function conversionWeights(
  data: ConversionInput,
  w: { startDate: string; endDate: string },
) {
  if (!data) return null
  if (data.startDate !== w.startDate || data.endDate !== w.endDate)
    throw new GwgError(
      'INVALID_INPUT',
      'Conversion observations must cover the search window exactly.',
    )
  const map = new Map(data.pages.map((row) => [row.url, row]))
  if (
    map.size !== data.pages.length ||
    data.pages.some((x) => x.convertedSessions > x.organicSessions)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use unique URLs with converted sessions no higher than organic sessions.',
    )
  return (url: string, clickScore: number) => {
    const row = map.get(url)
    if (!row || row.organicSessions < (data.minSessions ?? 30)) return null
    const rate = row.convertedSessions / row.organicSessions
    return {
      ...row,
      rate: round(rate, 6),
      weightedScore: round(rate * clickScore, 6),
    }
  }
}

const statusUrl = 'https://status.search.google.com/incidents.json'
const pacific = new Intl.DateTimeFormat('sv-SE', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  timeZone: 'America/Los_Angeles',
})
export const searchDay = (date: Date) => pacific.format(date)
const incident = z.object({
  id: z
    .string()
    .max(200)
    .regex(/^[\w-]+$/),
  service_name: z.literal('Ranking'),
  external_desc: z
    .string()
    .max(180)
    .regex(/\bupdate\b/i),
  begin: z.iso.datetime({ offset: true }),
  end: z.iso.datetime({ offset: true }),
  updates: z.array(z.object({ text: z.string() })).optional(),
})
export async function latestCompleted(ctx: RunContext, latest: string) {
  const invalid = new GwgError(
    'STATUS_FEED',
    'Could not verify a completed Google ranking update. Check the dashboard or provide updateDate and updateEndDate.',
  )
  const data: unknown = await (async () => {
    try {
      const response = await (ctx.fetch ?? fetch)(statusUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw invalid
      }
      return JSON.parse(await boundedText(response, 4000000, 'STATUS'))
    } catch {
      throw invalid
    }
  })()
  const events = completedRankingEvents(data, ctx.now ?? new Date()).filter(
    (e) => e.start >= addDays(latest, -480),
  )
  const primary = events.find((e) => e.end < latest)
  if (!primary) throw invalid
  return {
    ...primary,
    source: primary.url,
    events,
    skippedNewer: events.indexOf(primary),
  }
}

/** One parser for the public picker and live report. Never rely on feed ordering. */
export function completedRankingEvents(data: unknown, now: Date) {
  if (
    !Array.isArray(data) ||
    data.length > 10000 ||
    !Number.isFinite(now.getTime())
  )
    throw new GwgError(
      'STATUS_FEED',
      'Use the full bounded Google Search Status incident feed.',
    )
  const seen = new Map<
    string,
    { start: string; end: string; name: string; url: string }
  >()
  for (const item of data) {
    const parsed = incident.safeParse(item)
    if (!parsed.success) continue
    const x = parsed.data
    if (x.updates?.some((u) => /pre[- ]?announc/i.test(u.text))) continue
    const begin = new Date(x.begin),
      finish = new Date(x.end)
    if (
      !Number.isFinite(+begin) ||
      !Number.isFinite(+finish) ||
      begin > finish ||
      finish > now ||
      /[\p{Cc}]/u.test(x.external_desc)
    )
      continue
    const event = {
      start: searchDay(begin),
      end: searchDay(finish),
      name: x.external_desc.trim(),
      url: statusUrl.replace('incidents.json', 'incidents/') + x.id,
    }
    const prior = seen.get(x.id)
    if (
      prior &&
      (prior.start !== event.start ||
        prior.end !== event.end ||
        prior.name !== event.name)
    )
      throw new GwgError(
        'STATUS_FEED',
        'Conflicting dates or names for the same Google incident. Check the dashboard.',
      )
    seen.set(x.id, event)
  }
  if (seen.size > 500)
    throw new GwgError(
      'STATUS_FEED',
      'Too many ranking events to review. Use a bounded comparison calendar.',
    )
  return [...seen.values()].sort(
    (a, b) =>
      b.end.localeCompare(a.end) ||
      b.start.localeCompare(a.start) ||
      a.url.localeCompare(b.url),
  )
}
