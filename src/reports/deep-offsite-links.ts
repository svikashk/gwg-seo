import { z } from 'zod'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import { Network } from '../network.js'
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
  dataForSeo,
  items,
  num,
  obj,
  paidBatch,
  requirePaid,
  str,
} from '../providers/dataforseo.js'
import { normalizeDomain } from './keywords.js'
import {
  addDays,
  day,
  define,
  isoDay,
  type ReportDefinition,
  type RunContext,
} from './shared.js'
import { linkExport, suppliedLinks } from './supplied-exports.js'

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
function domainOrThrow(value: string) {
  const d = normalizeDomain(value)
  if (!d)
    throw new GwgError('INVALID_INPUT', 'Provide a domain such as example.com.')
  return d
}

type Market = { locationCode?: number; languageCode?: string }
/** One AI Overview or AI Mode reference: the source the surface attached to its answer. */
export type GoogleAiReference = { url: string; domain: string; title: string }
function references(block: Record<string, unknown> | undefined) {
  if (!block) return []
  return [
    ...(Array.isArray(block.references) ? block.references : []),
    ...(Array.isArray(block.items) ? block.items : []).flatMap((el) => {
      const e = obj(el)
      return Array.isArray(e.references) ? e.references : []
    }),
  ]
    .map(obj)
    .map((x): GoogleAiReference => {
      let url = ''
      let host = str(x.domain, 253).toLowerCase()
      if (x.url)
        try {
          url = webUrl(String(x.url))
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
    throw new GwgError('DATAFORSEO_RESPONSE', 'No SERP item list returned.')
  const all = items(r.result, 300)
  const overview = all.find((i) => i.type === 'ai_overview')
  const refs = references(overview)
  const organic = all
    .filter((i) => i.type === 'organic')
    .sort(
      (a, b) => (num(a.rank_absolute) ?? 999) - (num(b.rank_absolute) ?? 999),
    )
  const hit = organic.find((o) => hostMatches(str(o.domain, 253), domain))
  return {
    present: !!overview,
    text: overviewText(overview),
    references: refs,
    citedUrls: [
      ...new Set(
        refs
          .filter((x) => x.url && hostMatches(x.domain, domain))
          .map((x) => x.url),
      ),
    ].sort(),
    citedDomains: [...new Set(refs.map((x) => x.domain))].sort(),
    organicPosition: hit ? num(hit.rank_group) : null,
    organicUrl: hit ? str(hit.url) : null,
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
  outcome: 'ok' | 'redirect' | 'broken' | 'error' | 'unverified'
  reason: string
}
/**
 * Status-probe URLs (HEAD, then GET when HEAD is refused) with bounded
 * concurrency. Private and special-use addresses stay blocked unless the
 * operator enabled allowPrivate. Nothing is followed or parsed.
 */
export async function probe(
  urls: string[],
  ctx: RunContext,
  concurrency = 4,
): Promise<Probe[]> {
  const network = new Network({
    ...ctx.network,
    maxRequests: Math.min(5000, urls.length * 2 + 10),
    timeoutMs: ctx.network?.timeoutMs ?? 15000,
  })
  const out: Probe[] = new Array(urls.length)
  let next = 0
  async function worker() {
    while (next < urls.length) {
      const i = next++
      const url = urls[i] as string
      try {
        let r = await network.hop(url, 'HEAD')
        if ([405, 501].includes(r.status)) r = await network.hop(url, 'GET')
        const s = r.status
        out[i] = {
          url,
          status: s,
          outcome:
            s >= 200 && s < 300
              ? 'ok'
              : s >= 300 && s < 400
                ? 'redirect'
                : s === 404 || s === 410
                  ? 'broken'
                  : [401, 403, 429].includes(s)
                    ? 'unverified'
                    : 'error',
          reason: '',
        }
      } catch (error) {
        out[i] = {
          url,
          status: null,
          outcome: 'unverified',
          reason: failure(error).code,
        }
      }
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
      const domain = domainOrThrow(input.target)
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
        return { result: [], cost: null }
      })
      const series = items(history.result, 60)
        .map((i) => ({
          date: str(i.date, 40).slice(0, 10),
          newBacklinks: num(i.new_backlinks),
          lostBacklinks: num(i.lost_backlinks),
          newReferringDomains: num(i.new_referring_domains),
          lostReferringDomains: num(i.lost_referring_domains),
        }))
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
      return report(
        'links.overview',
        {
          target: domain,
          ...meta(sumCost(summary.cost, history.cost)),
          summary: {
            rank: num(s.rank),
            backlinks: num(s.backlinks),
            referringDomains: num(s.referring_domains),
            referringMainDomains: num(s.referring_main_domains),
            referringIps: num(s.referring_ips),
            nofollowReferringDomains: num(s.referring_domains_nofollow),
            brokenBacklinks: num(s.broken_backlinks),
            brokenPages: num(s.broken_pages),
            spamScore: num(s.backlinks_spam_score),
            firstSeen: str(s.first_seen, 40) || null,
          },
          history: series,
          failures,
        },
        [
          ESTIMATE,
          ...batchReasons(
            { failures, skipped: [], stoppedBy: null },
            'history requests',
          ),
          'The net-loss check excludes the current partial month. Monthly new/lost counts reflect when DataForSEO observed a change, which can lag the real change by weeks.',
        ],
        findings,
      )
    },
  }),
  define({
    id: 'links.referring-domains',
    category: 'keywords',
    requires: ['dataforseo', 'ahrefs'],
    description:
      'Review referring hosts, repeated anchors and broken targets in supplied exports offline, or request provider metrics from DataForSEO or Ahrefs with paid approval.',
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
      const domain = domainOrThrow(input.target)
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
            const backlinks = num(i.links_to_target)
            const dofollow = num(i.dofollow_links)
            return {
              domain: str(i.domain, 253).toLowerCase(),
              rank: num(i.domain_rating),
              backlinks,
              nofollowShare:
                backlinks && dofollow !== null
                  ? Math.round(((backlinks - dofollow) / backlinks) * 1000) /
                    1000
                  : null,
              firstSeen: str(i.first_seen, 40).slice(0, 10) || null,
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
        const reasons: string[] = []
        if (!rows.length) reasons.push('No referring domains were returned.')
        const notes = [
          AHREFS_ESTIMATE,
          'rank is Ahrefs Domain Rating (0 to 100), not DataForSEO rank; spamScore is not provided by Ahrefs (see spam).',
          'Ahrefs nofollow share counts every link without dofollow (nofollow, ugc, sponsored) as nofollow.',
        ]
        if (rows.length >= n)
          reasons.push(
            `Row limit ${n} reached; more referring domains may exist.`,
          )
        return report(
          'links.referring-domains',
          {
            target: domain,
            ...ahrefsMeta(r.units),
            total: null,
            domains: rows,
          },
          reasons,
          [],
          notes,
        )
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
          const backlinks = num(i.backlinks)
          const nofollow = num(
            obj(i.referring_links_attributes).nofollow ?? i.backlinks_nofollow,
          )
          return {
            domain: str(i.domain, 253).toLowerCase(),
            rank: num(i.rank),
            backlinks,
            nofollowShare:
              backlinks && nofollow !== null
                ? Math.round((nofollow / backlinks) * 1000) / 1000
                : null,
            firstSeen: str(i.first_seen, 40).slice(0, 10) || null,
            spamScore: num(i.backlinks_spam_score),
            spam: null,
          }
        })
        .filter((x) => x.domain)
        .sort(
          (a, b) =>
            (b.rank ?? -1) - (a.rank ?? -1) || a.domain.localeCompare(b.domain),
        )
      const total = num(r.result[0]?.total_count)
      const reasons: string[] = []
      if (!rows.length) reasons.push('No referring domains were returned.')
      if (total === null && rows.length >= n)
        reasons.push('Row limit reached. More referring domains may exist.')
      if (total !== null && total > rows.length)
        reasons.push(`Showing ${rows.length} of ${total} referring domains.`)
      return report(
        'links.referring-domains',
        { target: domain, ...meta(r.cost), total, domains: rows },
        reasons,
        [],
        [ESTIMATE],
      )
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
      startDate: day.optional().describe('Defaults to 90 days ago'),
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
      if (input.dryRun)
        return costPreview(
          'links.lost',
          [backlinksCall('backlinks/backlinks/live', 1, input.limit ?? 300)],
          ['Target status probes are free website requests.'],
        )
      requirePaid(input.allowPaid)
      const domain = domainOrThrow(input.target)
      const today = isoDay(ctx.now ?? new Date())
      const endDate = input.endDate ?? today
      const startDate = input.startDate ?? addDays(endDate, -89)
      if (startDate > endDate)
        throw new GwgError(
          'INVALID_DATE',
          'startDate must be on or before endDate.',
        )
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
      const links = items(r.result, n)
        .map((i) => ({
          from: str(i.url_from),
          fromDomain: str(i.domain_from, 253).toLowerCase(),
          fromRank: num(i.domain_from_rank),
          to: str(i.url_to),
          anchor: str(i.anchor, 200),
          dofollow: i.dofollow === true,
          lastSeen: str(i.last_seen, 40).slice(0, 10) || null,
          providerTargetStatus: num(i.url_to_status_code),
        }))
        .filter((l) => l.from && l.to)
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
        'A lost link may have been removed, moved, or simply not recrawled yet. Check the source page before outreach.',
      ]
      const probed = new Map<string, Probe>()
      if (input.probeTargets !== false) {
        const own = targets.filter((t) => {
          try {
            const host = new URL(webUrl(t)).hostname
            if (hostMatches(host, domain)) return true
          } catch {}
          probed.set(t, {
            url: t,
            status: null,
            outcome: 'unverified',
            reason: 'SCOPE_MISMATCH',
          })
          return false
        })
        for (const p of await probe(own.slice(0, 100), ctx))
          probed.set(p.url, p)
        if (own.length > 100)
          reasons.push(
            `Probed 100 of ${own.length} lost target URLs; the rest are unverified.`,
          )
        if ([...probed.values()].some((p) => p.outcome === 'unverified'))
          reasons.push(
            'Some targets could not be verified (blocked, private address, timeout); they are not counted as broken.',
          )
      } else reasons.push('Target URLs were not probed.')
      const rows = targets.map((t) => {
        const list = byTarget.get(t) ?? []
        const p = probed.get(t)
        return {
          target: t,
          lostLinks: list.length,
          lostDofollow: list.filter((l) => l.dofollow).length,
          referringDomains: [...new Set(list.map((l) => l.fromDomain))].sort()
            .length,
          liveStatus: p?.status ?? null,
          liveOutcome: p?.outcome ?? 'not-probed',
          recoveryCandidate: p?.outcome === 'broken',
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
          observation: `${r.lostLinks} lost backlinks (${r.referringDomains} domains) pointed here, and the URL now returns HTTP ${r.liveStatus}.`,
          verify:
            'Confirm the 404 in a browser, then redirect the URL to its closest live replacement or restore the page.',
        }))
      return report(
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
    },
  }),
  define({
    id: 'links.gap',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Referring domains that link to one or more competitors but not to your domain (DataForSEO domain intersection). Paid; requires allowPaid: true.',
    schema: z.strictObject({
      target,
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
      if (input.dryRun)
        return costPreview('links.gap', [
          backlinksCall(
            'backlinks/domain_intersection/live',
            1,
            input.limit ?? 200,
          ),
        ])
      requirePaid(input.allowPaid)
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
      const rows = items(r.result, n)
        .map((i) => {
          const inter = obj(i.domain_intersection)
          const entries: (Record<string, unknown> & { key: string })[] =
            Object.entries(inter).map(([k, v]) => ({ ...obj(v), key: k }))
          const referrer =
            entries.map((e) => str(e.domain, 253)).find(Boolean) ||
            str(i.domain, 253) ||
            entries.map((e) => str(e.target, 253)).find(Boolean) ||
            ''
          const linksTo = entries
            .filter(
              (e) => Object.keys(e).length > 1 && (num(e.backlinks) ?? 1) > 0,
            )
            .map((e) => targets[e.key] ?? '')
            .filter(Boolean)
          return {
            domain: referrer.toLowerCase(),
            rank: Math.max(-1, ...entries.map((e) => num(e.rank) ?? -1)),
            linksTo: [...new Set(linksTo)].sort(),
            backlinks: entries.reduce((a, e) => a + (num(e.backlinks) ?? 0), 0),
          }
        })
        .filter(
          (x) =>
            x.domain &&
            !hostMatches(x.domain, domain) &&
            x.linksTo.length >= minimum,
        )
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
          observation: `${x.domain} links to ${x.linksTo.join(', ')} but not to ${domain}.`,
          verify:
            'Open the linking pages to see why competitors are referenced, and whether your content fits that context.',
        }))
      return report(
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
          'Absence of a link in this index does not prove the site never linked to you.',
        ],
        findings,
      )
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
      if (input.dryRun)
        return costPreview('links.anchors', [
          backlinksCall('backlinks/anchors/live', 1, input.limit ?? 200),
        ])
      requirePaid(input.allowPaid)
      const domain = domainOrThrow(input.target)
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
      const brand = [
        domain.split('.').length === 2 ? (domain.split('.')[0] ?? '') : '',
        ...(input.brandTerms ?? []).map((t) => t.toLowerCase()),
      ].filter(Boolean)
      const generic =
        /^(click here|here|read more|learn more|this|website|link|more|source|visit|view|homepage|this article|this post)$/i
      const classify = (a: string) => {
        const t = a.trim().toLowerCase()
        if (!t) return 'empty'
        if (/^(https?:\/\/|www\.)/.test(t) || t.includes(domain)) return 'url'
        const words = (text: string) =>
          ` ${text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
        if (brand.some((b) => words(t).includes(words(b)))) return 'branded'
        if (generic.test(t)) return 'generic'
        return 'other'
      }
      const rows = items(r.result, n)
        .map((i) => {
          const anchor = str(i.anchor, 200)
          return {
            anchor,
            type: classify(anchor),
            backlinks: num(i.backlinks),
            referringDomains: num(i.referring_domains),
            firstSeen: str(i.first_seen, 40).slice(0, 10) || null,
          }
        })
        .sort(
          (a, b) =>
            (b.referringDomains ?? 0) - (a.referringDomains ?? 0) ||
            a.anchor.localeCompare(b.anchor),
        )
      const byType: Record<string, number> = {}
      const totalRd = rows.reduce((a, x) => a + (x.referringDomains ?? 0), 0)
      for (const x of rows)
        byType[x.type] = (byType[x.type] ?? 0) + (x.referringDomains ?? 0)
      const distribution = Object.entries(byType)
        .map(([type, rd]) => ({
          type,
          referringDomains: rd,
          share: totalRd ? Math.round((rd / totalRd) * 1000) / 1000 : 0,
        }))
        .sort((a, b) => b.referringDomains - a.referringDomains)
      return report(
        'links.anchors',
        { target: domain, ...meta(r.cost), distribution, anchors: rows },
        [
          ESTIMATE,
          ...sampleReasons(r.result, n),
          'Shares use the sum of referring domains per returned anchor. The same domain can appear under more than one anchor.',
          'Anchor classification is a keyword heuristic. Add brandTerms for brand names that differ from the domain.',
        ],
      )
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
      if (input.dryRun)
        return costPreview('keywords.ai-overview', [
          serpCall(
            'serp/google/organic/live/advanced',
            [...new Set(input.keywords.map((k) => k.toLowerCase()))],
            20,
            { asyncAiOverview: true },
          ),
        ])
      requirePaid(input.allowPaid)
      const domain = domainOrThrow(input.target)
      const keywords = [
        ...new Set(input.keywords.map((k) => k.toLowerCase())),
      ].sort()
      const batch = await paidBatch(keywords, async (keyword) => {
        const r = await googleAiOverview(keyword, domain, input, ctx, 20)
        return {
          cost: r.cost,
          value: {
            keyword,
            aiOverview: r.present,
            cited: r.citedUrls.length > 0,
            citedUrls: r.citedUrls,
            citedDomains: r.citedDomains,
            organicPosition: r.organicPosition,
            organicUrl: r.organicUrl,
          },
        }
      })
      const rows = batch.done.map((x) => x.value)
      const cost = batch.cost
      const failures = batch.failures.map(({ item: keyword, code }) => ({
        keyword,
        code,
      }))
      const findings: Finding[] = rows
        .filter(
          (r) =>
            r.aiOverview &&
            r.citedDomains.length > 0 &&
            !r.cited &&
            !r.citedDomains.some((d) => hostMatches(d, domain)),
        )
        .map((r) => ({
          code: 'ai-overview-not-cited',
          severity: 'review' as const,
          url: r.organicUrl ?? `https://${domain}/`,
          observation: `An AI Overview appeared for "${r.keyword}" citing ${r.citedDomains.slice(0, 5).join(', ') || 'no listed sources'}, but not ${domain}${r.organicPosition ? ` (organic position ${r.organicPosition})` : ''}.`,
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
      return report(
        'keywords.ai-overview',
        {
          target: domain,
          location_code: input.locationCode ?? 2840,
          language_code: (input.languageCode ?? 'en').toLowerCase(),
          ...meta(cost),
          summary: {
            checked: rows.length,
            withAiOverview: rows.filter((r) => r.aiOverview).length,
            cited: rows.filter((r) => r.cited).length,
          },
          keywords: rows,
          failures,
          skipped: batch.skipped,
        },
        reasons,
        findings,
      )
    },
  }),
]

export { linkReports }
