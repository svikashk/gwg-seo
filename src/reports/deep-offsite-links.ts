import { z } from 'zod'
import { type Finding, GwgError, report, webUrl } from '../model.js'
import { ahrefs, requirePaidAhrefs } from '../providers/ahrefs.js'
import {
  ahrefsCall,
  backlinksCall,
  costPreview,
  dryRun,
  serpCall,
} from '../providers/cost.js'
import {
  batchReasons,
  DataForSeoError,
  dataForSeo,
  failureCost,
  items,
  num,
  obj,
  paidBatch,
  requirePaid,
  str,
} from '../providers/dataforseo.js'
import { ownsHost } from './entity-mentions.js'
import { normalizeDomain } from './keywords.js'
import { dedupe } from './keywords-saved.js'
import {
  addDays,
  day,
  define,
  isoDay,
  type ReportDefinition,
  type RunContext,
} from './shared.js'
import {
  gapExport,
  linkExport,
  suppliedGaps,
  suppliedLinks,
} from './supplied-exports.js'
import { type Probe as Hop, Prober } from './technical-links.js'

export const target = z
  .string()
  .min(3)
  .max(253)
  .describe('Domain such as example.com (scheme and www are removed)')
export const allowPaid = z
  .boolean()
  .optional()
  .describe('Must be true: DataForSEO bills each request to your account')
export const market = {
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
}
const limit = (max: number, fallback: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(max)
    .optional()
    .describe(`Rows to request (default ${fallback}, max ${max})`)

export const ESTIMATE =
  "Backlink counts come from DataForSEO's own crawler index. They are estimates of the public web, not a complete list, and differ from Google's view."

export function sumCost(a: number | null, b: number | null) {
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0)
}
export const meta = (cost: number | null) => ({
  provider: 'DataForSEO',
  costUsd: cost === null ? null : Math.round(cost * 1_000_000) / 1_000_000,
  ahrefsUnits: null as number | null,
})
export const ahrefsMeta = (units: number | null) => ({
  provider: 'Ahrefs',
  costUsd: null as number | null,
  ahrefsUnits: units,
})
export const AHREFS_ESTIMATE =
  "Figures come from Ahrefs' own crawler and keyword index. They are estimates, not a complete or measured view, and differ from Google's data and from DataForSEO."
export const provider = z
  .enum(['dataforseo', 'ahrefs'])
  .optional()
  .describe('Data provider (default dataforseo). ahrefs needs AHREFS_API_KEY.')
/** DataForSEO filter timestamp format. */
const stamp = (d: string) => `${d} 00:00:00 +00:00`
export const hostMatches = (host: string, domain: string) => {
  const h = host.toLowerCase().replace(/^www\./, '')
  return !!domain && (h === domain || h.endsWith(`.${domain}`))
}
function sampleReasons(result: Record<string, unknown>[], limit: number) {
  const total = num(result[0]?.total_count),
    count = items(result, limit).length
  return total !== null && total > count
    ? [`Showing ${count} of ${total} provider rows before local filtering.`]
    : total === null && count >= limit
      ? [`Row limit ${limit} reached. This is a sample.`]
      : []
}
function observedCount(v: unknown) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
}
function withinCount(value: unknown, total: number | null) {
  const n = observedCount(value)
  return total !== null && n !== null && n > total ? null : n
}
function linkShare(total: number | null, subset: unknown, complement = false) {
  const n = withinCount(subset, total)
  return total && n !== null
    ? Math.round(((complement ? total - n : n) / total) * 1000) / 1000
    : null
}
function referringHost(v: unknown) {
  if (typeof v !== 'string' || v.length > 253 || /[/:@?#]/.test(v)) return ''
  try {
    normalizeDomain(v)
    return v.trim().toLowerCase()
  } catch {
    return ''
  }
}
function referringReasons(
  rows: { nofollowShare: number | null }[],
  inputRows: number,
) {
  const reasons: string[] = []
  if (!rows.length) reasons.push('No usable referring domains were returned.')
  if (inputRows > rows.length) reasons.push('Excluded invalid referring hosts.')
  if (rows.some((r) => r.nofollowShare === null))
    reasons.push(
      'Withheld shares for absent, conflicting or invalid counts, including zero total links or a subset larger than the total.',
    )
  return reasons
}
function observedDay(v: unknown) {
  if (
    typeof v !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}(?:$|[T ]\d{2}:\d{2})/.test(v)
  )
    return null
  const parsed = z.iso.date().safeParse(v.slice(0, 10))
  return parsed.success ? parsed.data : null
}
function domainOrThrow(value: string) {
  const d = normalizeDomain(value)
  if (!d)
    throw new GwgError('INVALID_INPUT', 'Provide a domain such as example.com.')
  return d
}

type Market = { locationCode?: number; languageCode?: string }
/** One AI Overview or AI Mode reference: the source the surface attached to its answer. */
export type GoogleAiReference = { url: string; domain: string; title: string }
function rawReferences(block: Record<string, unknown> | undefined) {
  if (!block) return []
  return [
    ...(Array.isArray(block.references) ? block.references : []),
    ...(Array.isArray(block.items) ? block.items : []).flatMap((el) => {
      const e = obj(el)
      return Array.isArray(e.references) ? e.references : []
    }),
  ]
}
function references(block: Record<string, unknown> | undefined) {
  return rawReferences(block)
    .map(obj)
    .map((x): GoogleAiReference => {
      let url = ''
      let host = str(x.domain, 254).toLowerCase().trim()
      if (x.url == null && host) {
        try {
          host = /[/:@?#]/.test(host) ? '' : normalizeDomain(host)
        } catch {
          host = ''
        }
      } else
        try {
          url = webUrl(typeof x.url === 'string' ? x.url : '')
          host = new URL(url).hostname.toLowerCase()
        } catch {
          host = ''
        }
      return {
        domain: host.replace(/^www\./, ''),
        url,
        title: str(x.title, 200),
      }
    })
    .filter((x) => x.domain)
}
function overviewText(block: Record<string, unknown> | undefined) {
  if (!block) return ''
  const own = str(block.markdown, 20000) || str(block.text, 20000)
  const parts = (Array.isArray(block.items) ? block.items : []).map((el) => {
    const e = obj(el)
    return str(e.markdown, 4000) || str(e.text, 4000)
  })
  return [own, ...parts].filter(Boolean).join('\n').slice(0, 20000)
}
/**
 * Google AI Overview for one query from a live DataForSEO organic SERP with
 * load_async_ai_overview: presence, its text, the references it attached, and
 * the domain's organic position. Paid; callers must confirm allowPaid.
 */
export async function googleAiOverview(
  keyword: string,
  domain: string,
  market: Market,
  ctx: RunContext,
  depth = 10,
  competitors: { name: string; domain: string }[] = [],
) {
  const r = await dataForSeo(
    'serp/google/organic/live/advanced',
    {
      keyword,
      location_code: market.locationCode ?? 2840,
      language_code: (market.languageCode ?? 'en').toLowerCase(),
      depth,
      load_async_ai_overview: true,
    },
    ctx,
  )
  if (!Array.isArray(r.result[0]?.items))
    throw new DataForSeoError(
      'DATAFORSEO_RESPONSE',
      'No SERP item list returned.',
      r.cost,
    )
  const all = items(r.result, 300)
  const overview = all.find((i) => i.type === 'ai_overview')
  const refs = references(overview)
  const organic = all
    .filter((i) => i.type === 'organic')
    .flatMap((i) => {
      const position = observedCount(i.rank_group)
      if (!position) return []
      try {
        const url =
          i.url == null ? null : webUrl(typeof i.url === 'string' ? i.url : '')
        const host = url
          ? new URL(url).hostname
          : normalizeDomain(str(i.domain, 254))
        return [{ url, position, host }]
      } catch {
        return []
      }
    })
    .sort((a, b) => a.position - b.position)
  const hit = organic.find((o) => ownsHost(o.host, domain, competitors))
  const observed =
    !!overview ||
    organic.length > 0 ||
    all.some((i) => i.type !== 'organic' && str(i.type).trim())
  const usableReferences =
    refs.length > 0 &&
    refs.every((ref) => !!ref.url) &&
    refs.length === rawReferences(overview).length
  return {
    observed,
    usableReferences,
    present: !!overview,
    text: overviewText(overview),
    references: refs,
    citedUrls: [
      ...new Set(
        refs
          .filter((x) => x.url && ownsHost(x.domain, domain, competitors))
          .map((x) => x.url),
      ),
    ].sort(),
    citedDomains: [...new Set(refs.map((x) => x.domain))].sort(),
    organicPosition: hit?.position ?? null,
    organicUrl: hit?.url ?? null,
    cost: r.cost,
  }
}
/**
 * Google AI Mode answer for one query from DataForSEO's AI Mode live SERP:
 * presence, text and the references attached to the answer. Paid.
 */
export async function googleAiMode(
  keyword: string,
  market: Market,
  ctx: RunContext,
) {
  const r = await dataForSeo(
    'serp/google/ai_mode/live/advanced',
    {
      keyword,
      location_code: market.locationCode ?? 2840,
      language_code: (market.languageCode ?? 'en').toLowerCase(),
    },
    ctx,
  )
  if (!Array.isArray(r.result[0]?.items))
    throw new GwgError('DATAFORSEO_RESPONSE', 'No AI Mode item list returned.')
  const block = items(r.result, 50).find((i) => i.type === 'ai_overview')
  return {
    present: !!block,
    text: overviewText(block),
    references: references(block),
    cost: r.cost,
  }
}

type Probe = {
  url: string
  status: number | null
  outcome: Exclude<Hop['outcome'], 'blocked'>
  reason: string
  redirects: { url: string; status: number; location: string }[]
  finalUrl: string | null
  finalStatus: number | null
  finalOutcome: Exclude<Hop['outcome'], 'blocked' | 'redirect'>
}
/** Keep first-hop evidence separate from up to five same-site redirects.
 * Every hop goes through the shared robots policy and address checks.
 */
export async function probe(
  urls: string[],
  ctx: RunContext,
  concurrency = 4,
  domain?: string,
): Promise<Probe[]> {
  const prober = new Prober({
    ...ctx.network,
    maxRequests: Math.min(
      ctx.network?.maxRequests ?? 5000,
      5000,
      urls.length * 18 + 10,
    ),
    timeoutMs: ctx.network?.timeoutMs ?? 15000,
  })
  const out: Probe[] = new Array(urls.length)
  const hops = new Map<string, Promise<Hop>>()
  function hop(url: string) {
    let entry = hops.get(url)
    if (!entry) {
      entry = prober.hop(url)
      hops.set(url, entry)
    }
    return entry
  }
  const outcome = (r: Hop) =>
    r.outcome === 'blocked' ? ('unverified' as const) : r.outcome
  async function check(url: string): Promise<Probe> {
    const first = await hop(url)
    const redirects: Probe['redirects'] = []
    const start = {
      url,
      status: first.status || null,
      outcome: outcome(first),
      redirects,
    }
    const seen = new Set([url])
    const scope = domain ?? new URL(url).hostname
    let current = first
    while (current.outcome === 'redirect') {
      const next = current.location
      let reason = ''
      if (!next || ![301, 302, 303, 307, 308].includes(current.status))
        reason = 'unsupported-redirect'
      else if (redirects.length >= 5) reason = 'redirect-limit'
      else if (seen.has(next)) reason = 'redirect-loop'
      else if (!hostMatches(new URL(next).hostname, scope))
        reason = 'redirect-outside-domain'
      if (reason)
        return {
          ...start,
          reason,
          finalUrl: null,
          finalStatus: null,
          finalOutcome: 'unverified',
        }
      redirects.push({
        url: current.target,
        status: current.status,
        location: next,
      })
      seen.add(next)
      current = await hop(next)
    }
    return {
      ...start,
      reason:
        current.reason || (current.outcome === 'blocked' ? 'blocked' : ''),
      finalStatus: current.status || null,
      finalUrl: current.target,
      finalOutcome:
        current.outcome === 'blocked' ? 'unverified' : current.outcome,
    }
  }
  let next = 0
  async function worker() {
    while (next < urls.length) {
      const i = next++
      out[i] = await check(urls[i] as string)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, urls.length) }, worker),
  )
  return out
}

const linkReports: ReportDefinition[] = [
  define({
    id: 'links.overview',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Backlink profile summary for a domain from the DataForSEO Backlinks API: rank, backlinks, referring domains, broken links, and monthly new vs lost backlinks and referring domains. Paid; requires allowPaid: true.',
    schema: z.strictObject({
      target,
      months: z
        .number()
        .int()
        .min(1)
        .max(24)
        .optional()
        .describe('Months of new/lost history (default 6)'),
      allowPaid,
      dryRun,
    }),
    run: async (input, ctx) => {
      const domain = domainOrThrow(input.target)
      if (input.dryRun)
        return costPreview('links.overview', [
          backlinksCall('backlinks/summary/live', 1, 1),
          backlinksCall(
            'backlinks/timeseries_new_lost_summary/live',
            1,
            (input.months ?? 6) + 1,
          ),
        ])
      requirePaid(input.allowPaid)
      const summary = await dataForSeo(
        'backlinks/summary/live',
        {
          target: domain,
          include_subdomains: true,
          backlinks_status_type: 'live',
        },
        ctx,
      )
      const s = summary.result[0] ?? {}
      const today = isoDay(ctx.now ?? new Date())
      const months = input.months ?? 6
      const monthStart = new Date(`${today.slice(0, 7)}-01T00:00:00Z`)
      monthStart.setUTCMonth(monthStart.getUTCMonth() - months)
      const failures: { item: string; code: string }[] = []
      const history = await dataForSeo(
        'backlinks/timeseries_new_lost_summary/live',
        {
          target: domain,
          date_from: isoDay(monthStart),
          date_to: today,
          group_range: 'month',
          include_subdomains: true,
        },
        ctx,
      ).catch((error) => {
        failures.push({
          item: 'history',
          code: error instanceof GwgError ? error.code : 'FAILED',
        })
        return { result: [], cost: failureCost(error) }
      })
      const candidates = items(history.result, 60)
      const dateFrom = isoDay(monthStart)
      const buckets = new Map<string, number>()
      const dated = candidates.flatMap((i) => {
        const date = observedDay(i.date)
        if (!date || date < dateFrom || date > today) return []
        const month = date.slice(0, 7)
        buckets.set(month, (buckets.get(month) ?? 0) + 1)
        return [
          {
            date,
            newBacklinks: observedCount(i.new_backlinks),
            lostBacklinks: observedCount(i.lost_backlinks),
            newReferringDomains: observedCount(i.new_referring_domains),
            lostReferringDomains: observedCount(i.lost_referring_domains),
          },
        ]
      })
      const series = dated
        .filter((r) => buckets.get(r.date.slice(0, 7)) === 1)
        .sort((a, b) => a.date.localeCompare(b.date))
      const findings: Finding[] = []
      const recent = series
        .filter(
          (r) =>
            r.date &&
            r.date.slice(0, 7) < today.slice(0, 7) &&
            r.newReferringDomains !== null &&
            r.lostReferringDomains !== null,
        )
        .slice(-3)
      const gained = recent.reduce(
        (a, r) => a + (r.newReferringDomains ?? 0),
        0,
      )
      const lost = recent.reduce((a, r) => a + (r.lostReferringDomains ?? 0), 0)
      if (recent.length && lost > gained)
        findings.push({
          code: 'referring-domains-net-loss',
          severity: 'review',
          url: `https://${domain}/`,
          observation: `Across ${recent.length} completed monthly observations, ${lost} referring domains were lost and ${gained} gained.`,
          verify:
            'Run links.lost for the same period and check whether the lost links pointed at pages that now error or redirect.',
        })
      const referringDomains = observedCount(s.referring_domains)
      const referringMainDomains = withinCount(
        s.referring_main_domains,
        referringDomains,
      )
      const nofollowReferringDomains = withinCount(
        s.referring_domains_nofollow,
        referringDomains,
      )
      const inconsistentDomains =
        (s.referring_main_domains != null && referringMainDomains === null) ||
        (s.referring_domains_nofollow != null &&
          nofollowReferringDomains === null)
      const result = report(
        'links.overview',
        {
          target: domain,
          ...meta(sumCost(summary.cost, history.cost)),
          summary: {
            rank: num(s.rank),
            backlinks: observedCount(s.backlinks),
            referringDomains,
            referringMainDomains,
            referringIps: observedCount(s.referring_ips),
            nofollowReferringDomains,
            brokenBacklinks: observedCount(s.broken_backlinks),
            brokenPages: observedCount(s.broken_pages),
            spamScore: num(s.backlinks_spam_score),
            firstSeen: str(s.first_seen, 40) || null,
          },
          history: series,
          lossReview: {
            months: recent.map((r) => r.date.slice(0, 7)),
            gained: recent.length ? gained : null,
            lost: recent.length ? lost : null,
          },
          costComplete: summary.cost !== null && history.cost !== null,
          failures,
        },
        [
          ESTIMATE,
          ...batchReasons(
            {
              failures,
              skipped: [],
              stoppedBy: null,
              costComplete: summary.cost !== null && history.cost !== null,
            },
            'history requests',
          ),
          ...(inconsistentDomains
            ? [
                'Withheld invalid referring-domain subsets or counts larger than the reported number of domains.',
              ]
            : []),
          ...(series.length < candidates.length
            ? [
                'Excluded invalid dates, out-of-window records and duplicate month buckets.',
              ]
            : []),
          ...(!recent.length
            ? [
                'No completed month with both referring-domain counts. The loss check is unavailable.',
              ]
            : []),
          ...(series.some(
            (r) =>
              r.newReferringDomains === null || r.lostReferringDomains === null,
          )
            ? ['Incomplete domain counts are excluded from the loss check.']
            : []),
          ...(summary.cost === null || history.cost === null
            ? [
                'Some charges are unknown. costUsd contains only disclosed costs.',
              ]
            : []),
          'The net-loss check excludes the current partial month. Monthly new/lost counts reflect when DataForSEO observed a change, which can lag the real change by weeks.',
        ],
        findings,
      )
      if (
        !series.length &&
        Object.values(result.data.summary).every((v) => v === null)
      )
        result.coverage.status = 'unavailable'
      return result
    },
  }),
  define({
    id: 'links.referring-domains',
    category: 'keywords',
    requires: ['dataforseo', 'ahrefs'],
    description:
      'Review referring hosts, supplied domain ratings, repeated anchors and broken targets in offline exports, or request provider metrics from DataForSEO or Ahrefs with paid approval.',
    schema: z.strictObject({
      supplied: linkExport.optional(),
      target,
      limit: limit(1000, 100),
      provider,
      allowPaid,
      dryRun,
    }),
    run: async (input, ctx) => {
      if (input.supplied)
        return suppliedLinks(
          domainOrThrow(input.target),
          input.supplied,
          input,
          input.limit ?? 100,
          ctx,
        )
      const domain = domainOrThrow(input.target)
      const n = input.limit ?? 100
      const viaAhrefs = input.provider === 'ahrefs'
      if (input.dryRun)
        return costPreview('links.referring-domains', [
          viaAhrefs
            ? ahrefsCall('site-explorer/refdomains', 1, n, [1, 1, 1, 1, 1, 1])
            : backlinksCall('backlinks/referring_domains/live', 1, n),
        ])
      if (viaAhrefs) requirePaidAhrefs(input.allowPaid)
      else requirePaid(input.allowPaid)
      if (viaAhrefs) {
        const r = await ahrefs(
          'site-explorer/refdomains',
          {
            target: domain,
            mode: 'subdomains',
            history: 'live',
            select:
              'domain,domain_rating,links_to_target,dofollow_links,first_seen,is_spam',
            order_by: 'domain_rating:desc',
            limit: n,
          },
          'refdomains',
          ctx,
        )
        const rows = r.rows
          .slice(0, n)
          .map((i) => {
            const backlinks = observedCount(i.links_to_target)
            const rank = num(i.domain_rating)
            return {
              domain: referringHost(i.domain),
              rank: rank !== null && rank >= 0 && rank <= 100 ? rank : null,
              backlinks,
              nofollowShare: linkShare(backlinks, i.dofollow_links, true),
              firstSeen: observedDay(i.first_seen),
              spamScore: null,
              spam: typeof i.is_spam === 'boolean' ? i.is_spam : null,
            }
          })
          .filter((x) => x.domain)
          .sort(
            (a, b) =>
              (b.rank ?? -1) - (a.rank ?? -1) ||
              a.domain.localeCompare(b.domain),
          )
        const reasons = referringReasons(rows, Math.min(r.rows.length, n))
        const notes = [
          AHREFS_ESTIMATE,
          'rank is Ahrefs Domain Rating (0 to 100), not DataForSEO rank; spamScore is not provided by Ahrefs (see spam).',
          'Ahrefs nofollowShare is the share outside dofollow_links. It can include sponsored or user-generated links and does not identify individual rel attributes.',
        ]
        if (r.rows.length >= n)
          reasons.push(
            `Row limit ${n} reached; more referring domains may exist.`,
          )
        const result = report(
          'links.referring-domains',
          {
            target: domain,
            ...ahrefsMeta(r.units),
            shareBasis: 'non-dofollow',
            total: null,
            domains: rows,
          },
          reasons,
          [],
          notes,
        )
        if (!rows.length) result.coverage.status = 'unavailable'
        return result
      }
      const r = await dataForSeo(
        'backlinks/referring_domains/live',
        {
          target: domain,
          include_subdomains: true,
          exclude_internal_backlinks: true,
          backlinks_status_type: 'live',
          order_by: ['rank,desc'],
          limit: n,
        },
        ctx,
      )
      const rows = items(r.result, n)
        .map((i) => {
          const backlinks = observedCount(i.backlinks)
          const attr = obj(i.referring_links_attributes).nofollow
          const direct = i.backlinks_nofollow
          const nofollow =
            direct != null && attr != null && attr !== direct
              ? null
              : (direct ?? attr)
          return {
            domain: referringHost(i.domain),
            rank: num(i.rank),
            backlinks,
            nofollowShare: linkShare(backlinks, nofollow),
            firstSeen: observedDay(i.first_seen),
            spamScore: num(i.backlinks_spam_score),
            spam: null,
          }
        })
        .filter((x) => x.domain)
        .sort(
          (a, b) =>
            (b.rank ?? -1) - (a.rank ?? -1) || a.domain.localeCompare(b.domain),
        )
      const total = observedCount(r.result[0]?.total_count)
      const raw = r.result[0]?.items
      const count = Array.isArray(raw) ? Math.min(raw.length, n) : 0
      const reasons = referringReasons(rows, count)
      if (total === null && count >= n)
        reasons.push('Row limit reached. More referring domains may exist.')
      if (total !== null && total > rows.length)
        reasons.push(`Showing ${rows.length} of ${total} referring domains.`)
      const result = report(
        'links.referring-domains',
        {
          target: domain,
          ...meta(r.cost),
          total,
          domains: rows,
          shareBasis: 'reported-nofollow',
        },
        reasons,
        [],
        [
          ESTIMATE,
          'nofollowShare divides the reported nofollow count by backlinks. Provider attribute and backlink counts may cover different sets of links. Verify the original source before drawing conclusions.',
        ],
      )
      if (!rows.length) result.coverage.status = 'unavailable'
      return result
    },
  }),
  define({
    id: 'links.lost',
    category: 'keywords',
    requires: ['dataforseo', 'web'],
    description:
      'Backlinks lost in a date window, grouped by the page they pointed to, with a live status probe of each target so links to now-broken pages surface as recovery candidates. Paid; requires allowPaid: true.',
    schema: z.strictObject({
      target,
      startDate: day
        .optional()
        .describe(
          'Defaults to 89 days before endDate, a 90-day inclusive window',
        ),
      endDate: day.optional().describe('Defaults to today'),
      limit: limit(1000, 300),
      probeTargets: z
        .boolean()
        .optional()
        .describe('Status-probe each lost target URL (default true, max 100)'),
      allowPaid,
      dryRun,
    }),
    run: async (input, ctx) => {
      const domain = domainOrThrow(input.target)
      const today = isoDay(ctx.now ?? new Date())
      const endDate = input.endDate ?? today
      if (
        !z.iso.date().safeParse(endDate).success ||
        endDate > today ||
        (input.startDate && !z.iso.date().safeParse(input.startDate).success)
      )
        throw new GwgError(
          'INVALID_DATE',
          'Use valid calendar dates through today (UTC).',
        )
      const startDate = input.startDate ?? addDays(endDate, -89)
      if (startDate > endDate)
        throw new GwgError(
          'INVALID_DATE',
          'startDate must be on or before endDate.',
        )
      if (input.dryRun)
        return costPreview(
          'links.lost',
          [backlinksCall('backlinks/backlinks/live', 1, input.limit ?? 300)],
          [
            input.probeTargets === false
              ? 'Target probes are disabled.'
              : 'The approved run may check robots.txt and up to 100 target URLs, following up to five redirects within your domain per target.',
          ],
        )
      requirePaid(input.allowPaid)
      const n = input.limit ?? 300
      const r = await dataForSeo(
        'backlinks/backlinks/live',
        {
          target: domain,
          include_subdomains: true,
          mode: 'as_is',
          backlinks_status_type: 'lost',
          filters: [
            ['last_seen', '>=', stamp(startDate)],
            'and',
            ['last_seen', '<', stamp(addDays(endDate, 1))],
          ],
          order_by: ['domain_from_rank,desc'],
          limit: n,
        },
        ctx,
      )
      const candidates = items(r.result, n)
      const links = candidates.flatMap((i) => {
        let from: string, to: string
        try {
          from = webUrl(str(i.url_from, 4097))
          to = webUrl(str(i.url_to, 4097))
        } catch {
          return []
        }
        const lastSeen = observedDay(i.last_seen)
        if (
          !hostMatches(new URL(to).hostname, domain) ||
          (i.last_seen != null &&
            (!lastSeen || lastSeen < startDate || lastSeen > endDate))
        )
          return []
        return [
          {
            from,
            fromDomain: new URL(from).hostname
              .toLowerCase()
              .replace(/^www\./, ''),
            fromRank: num(i.domain_from_rank),
            to,
            anchor: str(i.anchor, 200),
            dofollow: typeof i.dofollow === 'boolean' ? i.dofollow : null,
            lastSeen,
            providerTargetStatus: num(i.url_to_status_code),
          },
        ]
      })
      const byTarget = new Map<string, typeof links>()
      for (const l of links)
        byTarget.set(l.to, [...(byTarget.get(l.to) ?? []), l])
      const targets = [...byTarget.keys()].sort(
        (a, b) =>
          (byTarget.get(b)?.length ?? 0) - (byTarget.get(a)?.length ?? 0) ||
          a.localeCompare(b),
      )
      const reasons = [
        ESTIMATE,
        ...sampleReasons(r.result, n),
        ...(candidates.length > links.length
          ? [
              'Excluded unsafe URLs, other target hosts and inconsistent last-seen dates.',
            ]
          : []),
        ...(links.some((l) => l.dofollow === null || !l.lastSeen)
          ? [
              'Some rows lack a follow flag or date. Only confirmed follow flags contribute to lostDofollow.',
            ]
          : []),
        ...(targets.some((t) => (byTarget.get(t)?.length ?? 0) > 20)
          ? [
              'At most 20 example links per target are shown. Totals cover all usable supplied rows.',
            ]
          : []),
        'A lost link may have been removed, moved, or simply not recrawled yet. Check the source page before outreach.',
      ]
      const probed = new Map<string, Probe>()
      if (input.probeTargets !== false) {
        for (const p of await probe(targets.slice(0, 100), ctx, 4, domain))
          probed.set(p.url, p)
        if (targets.length > 100)
          reasons.push(
            `Probed 100 of ${targets.length} lost target URLs; the rest are unverified.`,
          )
        if ([...probed.values()].some((p) => p.finalOutcome === 'unverified'))
          reasons.push(
            'Some destinations could not be verified. Check probeReason for blocked requests, timeouts or unresolved redirects.',
          )
      } else reasons.push('Target URLs were not probed.')
      const rows = targets.map((t) => {
        const list = byTarget.get(t) ?? []
        const p = probed.get(t)
        return {
          target: t,
          lostLinks: list.length,
          lostDofollow: list.filter((l) => l.dofollow).length,
          unknownFollow: list.filter((l) => l.dofollow === null).length,
          referringDomains: [...new Set(list.map((l) => l.fromDomain))].sort()
            .length,
          liveStatus: p?.status ?? null,
          liveOutcome: p?.outcome ?? 'not-probed',
          probeReason: p?.reason || null,
          redirects: p?.redirects ?? [],
          finalUrl: p?.finalUrl ?? null,
          finalStatus: p?.finalStatus ?? null,
          finalOutcome: p?.finalOutcome ?? 'not-probed',
          recoveryCandidate: p?.finalOutcome === 'broken',
          links: list
            .sort(
              (a, b) =>
                (b.fromRank ?? -1) - (a.fromRank ?? -1) ||
                a.from.localeCompare(b.from),
            )
            .slice(0, 20),
        }
      })
      const findings: Finding[] = rows
        .filter((r) => r.recoveryCandidate)
        .map((r) => ({
          code: 'lost-link-broken-target',
          severity: 'error' as const,
          url: r.target,
          observation: `${r.lostLinks} lost backlinks (${r.referringDomains} domains) pointed here. The destination after ${r.redirects.length} redirect(s) returned HTTP ${r.finalStatus}.`,
          verify:
            'Confirm the 404 or 410 and verify the source link. Restore the page or redirect only when a relevant replacement exists.',
        }))
      const result = report(
        'links.lost',
        {
          target: domain,
          window: { startDate, endDate },
          ...meta(r.cost),
          summary: {
            lostLinks: links.length,
            targets: rows.length,
            recoveryCandidates: findings.length,
          },
          targets: rows,
        },
        reasons,
        findings,
      )
      if (!links.length) {
        result.coverage.status = 'unavailable'
        result.coverage.reasons.push(
          'No usable lost-link records. Verify provider coverage before inferring an absence of lost links.',
        )
      }
      return result
    },
  }),
  define({
    id: 'links.gap',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Compare dated backlink exports and supplied relevance reviews offline, or preview a paid DataForSEO intersection. Withhold referring hosts with owner evidence.',
    schema: z.strictObject({
      target,
      supplied: gapExport.optional(),
      competitors: z.array(target).min(1).max(5),
      minCompetitors: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe(
          'Minimum number of distinct linking targets in the intersection (default 1).',
        ),
      limit: limit(1000, 200),
      allowPaid,
      dryRun,
    }),
    run: async (input, ctx) => {
      const domain = domainOrThrow(input.target)
      const rivals = [...new Set(input.competitors.map(domainOrThrow))].filter(
        (c) => c !== domain,
      )
      if (!rivals.length)
        throw new GwgError(
          'INVALID_INPUT',
          'Competitors must differ from the target.',
        )
      const minimum = input.minCompetitors ?? 1
      if (minimum > rivals.length)
        throw new GwgError(
          'INVALID_INPUT',
          'minCompetitors exceeds the number of distinct rival domains.',
        )
      if (input.supplied)
        return suppliedGaps(
          'links',
          domain,
          rivals,
          input.supplied,
          input,
          input.limit ?? 200,
          minimum,
          ctx,
        )
      if (input.dryRun)
        return costPreview('links.gap', [
          backlinksCall(
            'backlinks/domain_intersection/live',
            1,
            input.limit ?? 200,
          ),
        ])
      requirePaid(input.allowPaid)
      const n = input.limit ?? 200
      const targets: Record<string, string> = {}
      rivals.forEach((c, i) => {
        targets[String(i + 1)] = c
      })
      const r = await dataForSeo(
        'backlinks/domain_intersection/live',
        {
          targets,
          exclude_targets: [domain],
          include_subdomains: true,
          intersection_mode:
            minimum === rivals.length && minimum > 1 ? 'partial' : 'all',
          order_by: ['backlinks,desc'],
          limit: n,
        },
        ctx,
      )
      let incomplete = !Array.isArray(r.result[0]?.items)
      const rows = items(r.result, n)
        .flatMap((i) => {
          if (!Object.keys(obj(i.domain_intersection)).length) incomplete = true
          const referrers = new Set<string>()
          const linksTo: string[] = []
          let backlinks = 0,
            rank = -1
          for (const [key, rival] of Object.entries(targets)) {
            const entry = obj(obj(i.domain_intersection)[key])
            if (!Object.keys(entry).length) continue
            const count = observedCount(entry.backlinks)
            if (count === null) {
              incomplete = true
              continue
            }
            if (!count) continue
            const value = entry.domain || i.domain || entry.target
            if (
              typeof value !== 'string' ||
              value.length > 253 ||
              /[/:@?#]/.test(value)
            ) {
              incomplete = true
              continue
            }
            let referrer: string
            try {
              referrer = normalizeDomain(value)
            } catch {
              incomplete = true
              continue
            }
            if (
              hostMatches(referrer, domain) ||
              rivals.some((r) => hostMatches(referrer, r))
            ) {
              incomplete = true
              continue
            }
            if (
              typeof entry.target === 'string' &&
              rivals.includes(entry.target) &&
              entry.target !== rival
            ) {
              incomplete = true
              continue
            }
            referrers.add(referrer)
            linksTo.push(rival)
            backlinks += count
            rank = Math.max(rank, num(entry.rank) ?? -1)
          }
          if (referrers.size > 1) {
            incomplete = true
            return []
          }
          const referrer = [...referrers][0]
          if (!referrer || linksTo.length < minimum) return []
          return [
            { domain: referrer, rank, linksTo: linksTo.sort(), backlinks },
          ]
        })
        .sort(
          (a, b) =>
            b.linksTo.length - a.linksTo.length ||
            b.rank - a.rank ||
            a.domain.localeCompare(b.domain),
        )
      const findings: Finding[] = rows
        .filter((x) => x.linksTo.length >= Math.min(2, rivals.length))
        .slice(0, 20)
        .map((x) => ({
          code: 'link-gap-domain',
          severity: 'review' as const,
          url: `https://${x.domain}/`,
          observation: `The provider sample shows ${x.domain} linking to ${x.linksTo.join(', ')}. Check whether it also links to ${domain}.`,
          verify:
            'Open the linking pages to see why competitors are referenced, and whether your content fits that context.',
        }))
      const result = report(
        'links.gap',
        {
          target: domain,
          competitors: rivals,
          minCompetitors: minimum,
          ...meta(r.cost),
          domains: rows.map((x) => ({
            ...x,
            rank: x.rank < 0 ? null : x.rank,
          })),
        },
        [
          ESTIMATE,
          ...sampleReasons(r.result, n),
          ...(incomplete
            ? [
                'Ignored incomplete, inconsistent or out-of-scope intersection evidence. Only positive reported backlink counts qualify.',
              ]
            : []),
          'Absence of a link in this index does not prove the site never linked to you.',
        ],
        findings,
      )
      if (incomplete && !rows.length) result.coverage.status = 'unavailable'
      return result
    },
  }),
  define({
    id: 'links.anchors',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Anchor text distribution of backlinks to a domain, with referring domains per anchor and branded / URL / generic / other classification. Paid; requires allowPaid: true.',
    schema: z.strictObject({
      target,
      brandTerms: z
        .array(z.string().min(1).max(80))
        .max(20)
        .optional()
        .describe('Terms that mark an anchor as branded'),
      limit: limit(1000, 200),
      allowPaid,
      dryRun,
    }),
    run: async (input, ctx) => {
      const domain = domainOrThrow(input.target)
      if (input.dryRun)
        return costPreview('links.anchors', [
          backlinksCall('backlinks/anchors/live', 1, input.limit ?? 200),
        ])
      requirePaid(input.allowPaid)
      const n = input.limit ?? 200
      const r = await dataForSeo(
        'backlinks/anchors/live',
        {
          target: domain,
          include_subdomains: true,
          order_by: ['referring_domains,desc'],
          limit: n,
        },
        ctx,
      )
      const words = (text: string) =>
        text
          .toLowerCase()
          .normalize()
          .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
          .trim()
      const brand = dedupe(
        [
          domain.split('.').length === 2 ? (domain.split('.')[0] ?? '') : '',
          ...(input.brandTerms ?? []),
        ].map(words),
      )
      const generic =
        /^(click here|here|read more|learn more|this|website|link|more|source|visit|view|homepage|this article|this post)$/i
      const classify = (a: string) => {
        const t = a.trim().toLowerCase()
        if (!t) return 'empty'
        const host = t.split(/[/?#]/, 1)[0]?.replace(/:\d+$/, '')
        if (
          /^(https?:\/\/|www\.)/.test(t) ||
          (host && (host === domain || host.endsWith(`.${domain}`)))
        )
          return 'url'
        const tokens = ` ${words(t)} `
        if (brand.some((b) => tokens.includes(` ${b} `))) return 'branded'
        if (generic.test(t)) return 'generic'
        return 'other'
      }
      const candidates = items(r.result, n)
      const rows = candidates
        .flatMap((i) => {
          if (i.anchor !== null && typeof i.anchor !== 'string') return []
          const anchor = str(i.anchor, 200)
          const backlinks = observedCount(i.backlinks)
          return [
            {
              anchor,
              type: classify(str(i.anchor, 4096)),
              backlinks,
              referringDomains: withinCount(i.referring_domains, backlinks),
              firstSeen: observedDay(i.first_seen),
            },
          ]
        })
        .sort(
          (a, b) =>
            (b.referringDomains ?? -1) - (a.referringDomains ?? -1) ||
            a.anchor.localeCompare(b.anchor),
        )
      const byType = new Map<string, number | null>()
      let total = 0
      for (const row of rows) {
        const count = row.referringDomains
        const previous = byType.get(row.type)
        byType.set(
          row.type,
          count === null || previous === null ? null : (previous ?? 0) + count,
        )
        if (count !== null) total += count
      }
      const rawItems = r.result[0]?.items
      const missing =
        !Array.isArray(rawItems) ||
        Math.min(n, rawItems.length) !== rows.length ||
        rows.some((r) => r.referringDomains === null)
      const distribution = [...byType]
        .map(([type, referringDomains]) => ({
          type,
          referringDomains,
          share:
            !missing && total > 0 && referringDomains !== null
              ? Math.round((referringDomains / total) * 1000) / 1000
              : null,
        }))
        .sort((a, b) => (b.referringDomains ?? -1) - (a.referringDomains ?? -1))
      const result = report(
        'links.anchors',
        {
          target: domain,
          ...meta(r.cost),
          brandTerms: brand,
          sampledAnchorRows: rows.length,
          sampledDomainMentions: missing ? null : total,
          distribution,
          anchors: rows,
        },
        [
          ESTIMATE,
          ...sampleReasons(r.result, n),
          ...(missing || !total
            ? [
                'Shares withheld because anchor evidence or referring-domain counts are missing, invalid or sum to zero.',
              ]
            : []),
          'Shares use the sum of referring domains per returned anchor. The same domain can appear under more than one anchor.',
          ...(!brand.length
            ? [
                'No brand terms could be inferred for this host. Provide brandTerms to classify brand names.',
              ]
            : []),
          ...(brand.some((b) => b.length <= 3)
            ? [
                'Short brand terms can also be ordinary words. Inspect the sampled anchors before interpreting branded share.',
              ]
            : []),
          'Anchor classification is a keyword heuristic. Add brandTerms for brand names that differ from the domain.',
        ],
      )
      if (!rows.length) result.coverage.status = 'unavailable'
      return result
    },
  }),
  define({
    id: 'keywords.ai-overview',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'For each keyword, a live Google SERP with AI Overview data: whether an AI Overview appeared, whether your domain is cited in it, which domains are cited, and your organic position. Paid per keyword; requires allowPaid: true.',
    schema: z.strictObject({
      target,
      keywords: z.array(z.string().trim().min(1).max(80)).min(1).max(50),
      ...market,
      allowPaid,
      dryRun,
    }),
    run: async (input, ctx) => {
      const domain = domainOrThrow(input.target)
      const keywords = dedupe(input.keywords)
        .map((k) => k.toLowerCase())
        .sort()
      if (input.dryRun)
        return costPreview('keywords.ai-overview', [
          serpCall('serp/google/organic/live/advanced', keywords, 20, {
            asyncAiOverview: true,
          }),
        ])
      requirePaid(input.allowPaid)
      const batch = await paidBatch(keywords, async (keyword) => {
        const r = await googleAiOverview(keyword, domain, input, ctx, 20)
        return {
          cost: r.cost,
          value: {
            costUsd: r.cost,
            keyword,
            aiOverview: r.observed ? r.present : null,
            cited:
              r.citedUrls.length > 0 ? true : r.usableReferences ? false : null,
            referenceStatus: !r.observed
              ? 'unknown'
              : !r.present
                ? 'no-overview'
                : r.usableReferences
                  ? 'urls'
                  : 'incomplete',
            referenceUrls: [
              ...new Set(r.references.map((ref) => ref.url).filter(Boolean)),
            ],
            citedUrls: r.citedUrls,
            citedDomains: r.citedDomains,
            organicPosition: r.organicPosition,
            organicUrl: r.organicUrl,
          },
        }
      })
      const rows = batch.done.map((x) => x.value)
      const cost = batch.cost
      const failures = batch.failures.map(({ item: keyword, ...details }) => ({
        keyword,
        ...details,
      }))
      const findings: Finding[] = rows
        .filter(
          (r) =>
            r.aiOverview &&
            r.citedDomains.length > 0 &&
            r.cited === false &&
            !r.citedDomains.some((d) => hostMatches(d, domain)),
        )
        .map((r) => ({
          code: 'ai-overview-not-cited',
          severity: 'review' as const,
          url: r.organicUrl ?? `https://${domain}/`,
          observation: `The returned AI Overview references for "${r.keyword}" included ${r.citedDomains.slice(0, 5).join(', ')}. No URL from ${domain} appeared in that sample${r.organicPosition ? ` (organic position ${r.organicPosition})` : ''}.`,
          verify:
            'Search the keyword in the same market and read what the cited pages answer that yours does not.',
        }))
      const reasons = [
        ...batchReasons(batch, 'keyword requests'),
        'AI Overviews vary by user, location, and time; one fetch is a sample.',
        'Google AI Mode is a separate surface and is not covered by this report.',
      ]
      if (failures.length)
        reasons.push(`${failures.length} keywords could not be fetched.`)
      const costComplete = batch.costComplete
      if (rows.some((r) => r.referenceStatus === 'unknown') || !rows.length)
        reasons.push(
          'No usable SERP observation for one or more terms. Presence is unknown.',
        )
      if (rows.some((r) => r.referenceStatus === 'incomplete'))
        reasons.push(
          'Some AI Overviews lacked a complete list of usable URL references. Missing target citations cannot be inferred.',
        )
      const result = report(
        'keywords.ai-overview',
        {
          target: domain,
          location_code: input.locationCode ?? 2840,
          language_code: (input.languageCode ?? 'en').toLowerCase(),
          ...meta(cost),
          costComplete,
          summary: {
            checked: rows.filter((r) => r.aiOverview !== null).length,
            withAiOverview: rows.filter((r) => r.aiOverview).length,
            cited: rows.filter((r) => r.cited).length,
          },
          keywords: rows,
          failures,
          skipped: batch.skipped,
        },
        reasons,
        findings,
        [
          'Reference URLs came from the provider. No page content or referral was verified.',
        ],
      )
      if (!rows.some((r) => r.aiOverview !== null))
        result.coverage.status = 'unavailable'
      return result
    },
  }),
]

export { linkReports }
