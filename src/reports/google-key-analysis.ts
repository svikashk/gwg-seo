import type { Finding } from '../model.js'
import { finding } from './search-lib.js'
import { pctChange, round } from './shared.js'

/*
 * Pure analysis for the GOOGLE_API_KEY reports: no network, file or credential
 * access, so the server and browser tools can feed these functions the raw
 * Chrome UX Report History or Knowledge Graph Search responses.
 */

// ---------- Chrome UX Report History ----------

export type CwvStatus = 'good' | 'needs-improvement' | 'poor'

/** Google's Core Web Vitals thresholds: good is <= good, poor is > poor. */
export const CWV_METRICS = [
  {
    key: 'largest_contentful_paint',
    name: 'LCP',
    unit: 'ms',
    good: 2500,
    poor: 4000,
  },
  {
    key: 'interaction_to_next_paint',
    name: 'INP',
    unit: 'ms',
    good: 200,
    poor: 500,
  },
  {
    key: 'cumulative_layout_shift',
    name: 'CLS',
    unit: 'score',
    good: 0.1,
    poor: 0.25,
  },
  {
    key: 'first_contentful_paint',
    name: 'FCP',
    unit: 'ms',
    good: 1800,
    poor: 3000,
  },
  {
    key: 'experimental_time_to_first_byte',
    name: 'TTFB',
    unit: 'ms',
    good: 800,
    poor: 1800,
  },
] as const

export type CwvMetricKey = (typeof CWV_METRICS)[number]['key']

export type CwvMetricSummary = {
  metric: CwvMetricKey
  name: string
  unit: 'ms' | 'score'
  thresholds: { good: number; poor: number }
  /** One point per collection period; p75 is null where CrUX has no data. */
  series: { end: string; p75: number | null }[]
  periodsWithData: number
  latest: {
    end: string
    p75: number
    status: CwvStatus
    /** Share of experiences in each band for the latest period with data. */
    distribution: {
      good: number | null
      needsImprovement: number | null
      poor: number | null
    }
  } | null
  trend: {
    vs4PeriodsEarlier: TrendStep | null
    vsFirst: TrendStep | null
  }
  regressed: boolean
  failing: boolean
}
type TrendStep = {
  fromEnd: string
  fromP75: number
  fromStatus: CwvStatus
  changePct: number | null
}

export type CruxHistorySummary = {
  target: { origin?: string; url?: string }
  formFactor: string
  periods: { start: string; end: string }[]
  metrics: CwvMetricSummary[]
  findings: Finding[]
}

/** Status of a p75 against Google's thresholds. */
export function cwvStatus(
  value: number,
  thresholds: { good: number; poor: number },
): CwvStatus {
  if (value <= thresholds.good) return 'good'
  return value > thresholds.poor ? 'poor' : 'needs-improvement'
}

/** CrUX sends numbers, numeric strings, "NaN" strings and null for gaps. */
function value(raw: unknown): number | null {
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim()
        ? Number(raw)
        : Number.NaN
  return Number.isFinite(n) && n >= 0 ? n : null
}
function obj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}
function list(raw: unknown): unknown[] {
  return Array.isArray(raw) ? raw : []
}
function date(raw: unknown): string {
  const d = obj(raw)
  const y = value(d.year),
    m = value(d.month),
    day = value(d.day)
  if (y === null || m === null || day === null) return ''
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/**
 * Summarize a Chrome UX Report History record (the `record` object of a
 * records:queryHistoryRecord response; the whole response is also accepted).
 */
export function summarizeCruxHistory(record: unknown): CruxHistorySummary {
  let r = obj(record)
  if (r.record) r = obj(r.record)
  const key = obj(r.key)
  const target: CruxHistorySummary['target'] = {}
  if (typeof key.origin === 'string') target.origin = key.origin.slice(0, 2048)
  if (typeof key.url === 'string') target.url = key.url.slice(0, 2048)
  const formFactor =
    typeof key.formFactor === 'string'
      ? key.formFactor.slice(0, 40)
      : 'ALL_FORM_FACTORS'
  const periods = list(r.collectionPeriods).map((p) => ({
    start: date(obj(p).firstDate),
    end: date(obj(p).lastDate),
  }))
  const where = target.url ?? target.origin ?? ''
  const metrics: CwvMetricSummary[] = []
  const findings: Finding[] = []
  const rawMetrics = obj(r.metrics)
  for (const def of CWV_METRICS) {
    if (!(def.key in rawMetrics)) continue
    const m = obj(rawMetrics[def.key])
    const p75s = list(obj(m.percentilesTimeseries).p75s)
    const digits = def.unit === 'score' ? 2 : 0
    const series = periods.map((p, i) => {
      const v = value(p75s[i])
      return { end: p.end, p75: v === null ? null : round(v, digits) }
    })
    const valid = series
      .map((s, i) => ({ ...s, i }))
      .filter(
        (s): s is { end: string; p75: number; i: number } => s.p75 !== null,
      )
    const last = valid.at(-1)
    const thresholds = { good: def.good, poor: def.poor }
    let latest: CwvMetricSummary['latest'] = null
    if (last) {
      const bins = list(m.histogramTimeseries).map((b) =>
        value(list(obj(b).densities)[last.i]),
      )
      const share = (n: number | null | undefined) =>
        n === null || n === undefined ? null : round(n, 4)
      latest = {
        end: last.end,
        p75: last.p75,
        status: cwvStatus(last.p75, thresholds),
        distribution: {
          good: share(bins[0]),
          needsImprovement: share(bins[1]),
          poor: share(bins[2]),
        },
      }
    }
    const step = (from: (typeof valid)[number] | undefined) =>
      last && from && from.i < last.i
        ? {
            fromEnd: from.end,
            fromP75: from.p75,
            fromStatus: cwvStatus(from.p75, thresholds),
            changePct: pctChange(from.p75, last.p75),
          }
        : null
    const earlier = last ? valid.find((s) => s.i === last.i - 4) : undefined
    const trend = { vs4PeriodsEarlier: step(earlier), vsFirst: step(valid[0]) }
    const t4 = trend.vs4PeriodsEarlier
    const leftGood = !!(
      t4 &&
      latest &&
      t4.fromStatus === 'good' &&
      latest.status !== 'good'
    )
    const worsened = !!(t4 && t4.changePct !== null && t4.changePct >= 20)
    const regressed = leftGood || worsened
    const failing = latest?.status === 'poor'
    const formLabel = formFactor.toLowerCase().replace(/_/g, ' ')
    if (regressed && t4 && latest)
      findings.push(
        finding(
          'cwv-regressed',
          where,
          `${def.name} p75 (${formLabel}) moved from ${t4.fromP75} (${t4.fromStatus}) in the period ending ${t4.fromEnd} to ${latest.p75} (${latest.status}) in the period ending ${latest.end}${t4.changePct === null ? '' : `, ${t4.changePct > 0 ? '+' : ''}${t4.changePct}%`}.`,
          'List deploys, third-party tag changes and traffic-mix shifts in that window, then reproduce with PageSpeed Insights or Chrome DevTools on the affected templates. The 28-day windows overlap, so a fix takes up to four weeks to show fully.',
        ),
      )
    if (failing && latest)
      findings.push(
        finding(
          'cwv-failing',
          where,
          `${def.name} p75 (${formLabel}) is ${latest.p75}${def.unit === 'ms' ? ' ms' : ''} in the period ending ${latest.end}, which Google rates poor (above ${def.poor}${def.unit === 'ms' ? ' ms' : ''}).`,
          'Open the Core Web Vitals report in Search Console to see which URL groups are poor, then profile a representative URL with PageSpeed Insights and fix the largest contributors first.',
          'error',
        ),
      )
    metrics.push({
      metric: def.key,
      name: def.name,
      unit: def.unit,
      thresholds,
      series,
      periodsWithData: valid.length,
      latest,
      trend,
      regressed,
      failing,
    })
  }
  return { target, formFactor, periods, metrics, findings }
}

// ---------- Knowledge Graph Search ----------

export type KgEntity = {
  id: string
  name: string
  types: string[]
  description: string | null
  detailedDescription: { text: string; url: string | null } | null
  url: string | null
  urlHost: string | null
  hasImage: boolean
  resultScore: number
  exactName: boolean
  domainMatch: boolean
}
export type EntitySummary = {
  query: { name: string; domain: string | null }
  entities: KgEntity[]
  bestMatch: (KgEntity & { matchedBy: 'domain' | 'exact-name' }) | null
  ambiguousWith: KgEntity[]
  findings: Finding[]
}

const text = (raw: unknown, max: number) =>
  typeof raw === 'string' ? raw.slice(0, max) : ''
const normName = (s: string) =>
  s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

/** Host of a URL or bare domain, lowercased and without a leading www. */
export function hostOf(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const u = new URL(
      /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`,
    )
    return u.hostname.toLowerCase().replace(/^www\./, '') || null
  } catch {
    return null
  }
}
const sameSite = (host: string | null, domain: string | null) =>
  !!host && !!domain && (host === domain || host.endsWith(`.${domain}`))

/**
 * Summarize a Knowledge Graph Search API response for a brand or person name:
 * the entities found, the best match (an entity whose url is on `domain`,
 * else the top-scoring entity with exactly that name) and findings.
 */
export function summarizeEntities(
  response: unknown,
  input: { name: string; domain?: string | null },
): EntitySummary {
  const domain = hostOf(input.domain ?? null)
  const wanted = normName(input.name)
  const entities: KgEntity[] = []
  for (const item of list(obj(response).itemListElement)) {
    const result = obj(obj(item).result)
    const name = text(result.name, 500)
    const id = text(result['@id'], 200)
    if (!name && !id) continue
    const rawTypes = result['@type']
    const types = (Array.isArray(rawTypes) ? rawTypes : [rawTypes])
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.slice(0, 100))
    const detail = obj(result.detailedDescription)
    const body = text(detail.articleBody, 2000)
    const url = text(result.url, 2048) || null
    const urlHost = hostOf(url)
    const image = obj(result.image)
    entities.push({
      id,
      name,
      types,
      description: text(result.description, 500) || null,
      detailedDescription: body
        ? { text: body, url: text(detail.url, 2048) || null }
        : null,
      url,
      urlHost,
      hasImage: !!(text(image.contentUrl, 10) || text(image.url, 10)),
      resultScore: value(obj(item).resultScore) ?? 0,
      exactName: normName(name) === wanted,
      domainMatch: sameSite(urlHost, domain),
    })
  }
  entities.sort((a, b) => b.resultScore - a.resultScore)
  const byDomain = entities.find((e) => e.domainMatch)
  const byName = entities.find((e) => e.exactName)
  const bestMatch = byDomain
    ? { ...byDomain, matchedBy: 'domain' as const }
    : byName
      ? { ...byName, matchedBy: 'exact-name' as const }
      : null
  const where = domain ? `https://${domain}/` : ''
  const findings: Finding[] = []
  const ambiguousWith = bestMatch
    ? entities.filter(
        (e) =>
          e.id !== bestMatch.id &&
          normName(e.name) === normName(bestMatch.name) &&
          e.resultScore >= bestMatch.resultScore * 0.5,
      )
    : []
  if (!bestMatch)
    findings.push(
      finding(
        'entity-not-in-knowledge-graph',
        where,
        entities.length
          ? `No Knowledge Graph entity is named exactly "${input.name}"${domain ? ` or links to ${domain}` : ''}; ${entities.length} loosely related ${entities.length === 1 ? 'entity was' : 'entities were'} returned.`
          : `The Knowledge Graph Search API returned no entities for "${input.name}".`,
        'Search the exact name on Google and check for a knowledge panel. Then confirm the brand has a Wikidata item, consistent Organization or Person schema with sameAs links to its official profiles, and the same name across those profiles.',
      ),
    )
  if (bestMatch && domain && !bestMatch.domainMatch)
    findings.push(
      finding(
        'entity-url-mismatch',
        where,
        bestMatch.url
          ? `The best match "${bestMatch.name}" (${bestMatch.id}) lists ${bestMatch.url}, not ${domain}.`
          : `The best match "${bestMatch.name}" (${bestMatch.id}) has no official url, so it is not tied to ${domain}.`,
        'Check whether this entity is really your brand. If it is, set the official website on its Wikidata item and in sameAs on your Organization schema; if it is another entity, make your name and schema more distinctive.',
      ),
    )
  if (bestMatch && ambiguousWith.length)
    findings.push(
      finding(
        'entity-ambiguous',
        where,
        `${ambiguousWith.length} other ${ambiguousWith.length === 1 ? 'entity shares' : 'entities share'} the name "${bestMatch.name}" with at least half the best match's score: ${ambiguousWith
          .slice(0, 5)
          .map(
            (e) =>
              `${e.id} (${e.types.filter((t) => t !== 'Thing').join(', ') || 'Thing'})`,
          )
          .join('; ')}.`,
        'Search the name on Google and see which entity the knowledge panel shows. Disambiguate with a consistent descriptor (industry, location) in schema, Wikidata and profile bios, and link them with sameAs.',
      ),
    )
  return {
    query: { name: input.name, domain },
    entities,
    bestMatch,
    ambiguousWith,
    findings,
  }
}
