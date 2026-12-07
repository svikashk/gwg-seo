import { z } from 'zod'
import { type Finding, failure, GwgError, report } from '../model.js'
import { Network } from '../network.js'
import {
  dataForSeo,
  items,
  num,
  obj,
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
    .regex(/^[a-z]{2}(-[a-z]{2})?$/i)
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
const meta = (cost: number | null) => ({
  provider: 'DataForSEO',
  costUsd: cost === null ? null : Math.round(cost * 10000) / 10000,
})
/** DataForSEO filter timestamp format. */
const stamp = (d: string) => `${d} 00:00:00 +00:00`
export const hostMatches = (host: string, domain: string) => {
  const h = host.toLowerCase().replace(/^www\./, '')
  return !!domain && (h === domain || h.endsWith(`.${domain}`))
}
function domainOrThrow(value: string) {
  const d = normalizeDomain(value)
  if (!d)
    throw new GwgError('INVALID_INPUT', 'Provide a domain such as example.com.')
  return d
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
    }),
    run: async (input, ctx) => {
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
      const history = await dataForSeo(
        'backlinks/timeseries_new_lost_summary/live',
        {
          target: domain,
          date_from: addDays(today, -months * 31),
          date_to: today,
          group_range: 'month',
          include_subdomains: true,
        },
        ctx,
      )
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
      const recent = series.slice(-3)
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
          observation: `Over the last ${recent.length} months, ${lost} referring domains were lost and ${gained} gained.`,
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
        },
        [
          ESTIMATE,
          'Monthly new/lost counts reflect when DataForSEO observed a change, which can lag the real change by weeks.',
        ],
        findings,
      )
    },
  }),
  define({
    id: 'links.referring-domains',
    category: 'keywords',
    requires: ['dataforseo'],
    description:
      'Top referring domains for a domain with rank, backlink count, nofollow share, first seen, and spam score (DataForSEO Backlinks API). Paid; requires allowPaid: true.',
    schema: z.strictObject({ target, limit: limit(1000, 100), allowPaid }),
    run: async (input, ctx) => {
      requirePaid(input.allowPaid)
      const domain = domainOrThrow(input.target)
      const n = input.limit ?? 100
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
          }
        })
        .filter((x) => x.domain)
        .sort(
          (a, b) =>
            (b.rank ?? -1) - (a.rank ?? -1) || a.domain.localeCompare(b.domain),
        )
      const total = num(r.result[0]?.total_count)
      const reasons = [ESTIMATE]
      if (total !== null && total > rows.length)
        reasons.push(`Showing ${rows.length} of ${total} referring domains.`)
      return report(
        'links.referring-domains',
        { target: domain, ...meta(r.cost), total, domains: rows },
        reasons,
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
    }),
    run: async (input, ctx) => {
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
            ['last_seen', '<=', stamp(addDays(endDate, 1))],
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
        'A lost link may have been removed, moved, or simply not recrawled yet. Check the source page before outreach.',
      ]
      const probed = new Map<string, Probe>()
      if (input.probeTargets !== false) {
        // DataForSEO reports url_to as a page of the target, so every
        // HTTP(S) target is probed (private addresses stay blocked).
        const own = targets.filter((t) => /^https?:\/\//i.test(t))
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
      limit: limit(1000, 200),
      allowPaid,
    }),
    run: async (input, ctx) => {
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
          intersection_mode: 'partial',
          order_by: ['1.rank,desc'],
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
            str(i.domain, 253)
          const linksTo = entries
            .filter(
              (e) => Object.keys(e).length > 1 && (num(e.backlinks) ?? 1) > 0,
            )
            .map((e) => targets[e.key] ?? str(e.target, 253))
            .filter(Boolean)
          return {
            domain: referrer.toLowerCase(),
            rank: Math.max(-1, ...entries.map((e) => num(e.rank) ?? -1)),
            linksTo: [...new Set(linksTo)].sort(),
            backlinks: entries.reduce((a, e) => a + (num(e.backlinks) ?? 0), 0),
          }
        })
        .filter((x) => x.domain && !hostMatches(x.domain, domain))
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
          ...meta(r.cost),
          domains: rows.map((x) => ({
            ...x,
            rank: x.rank < 0 ? null : x.rank,
          })),
        },
        [
          ESTIMATE,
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
    }),
    run: async (input, ctx) => {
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
        domain.split('.')[0] ?? '',
        ...(input.brandTerms ?? []).map((t) => t.toLowerCase()),
      ].filter(Boolean)
      const generic =
        /^(click here|here|read more|learn more|this|website|link|more|source|visit|view|homepage|this article|this post)$/i
      const classify = (a: string) => {
        const t = a.trim().toLowerCase()
        if (!t) return 'empty'
        if (/^(https?:\/\/|www\.)/.test(t) || t.includes(domain)) return 'url'
        if (brand.some((b) => t.includes(b))) return 'branded'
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
    }),
    run: async (input, ctx) => {
      requirePaid(input.allowPaid)
      const domain = domainOrThrow(input.target)
      const keywords = [
        ...new Set(input.keywords.map((k) => k.toLowerCase())),
      ].sort()
      let cost: number | null = null
      const rows = []
      const failures: { keyword: string; code: string }[] = []
      for (const keyword of keywords) {
        try {
          const r = await dataForSeo(
            'serp/google/organic/live/advanced',
            {
              keyword,
              location_code: input.locationCode ?? 2840,
              language_code: (input.languageCode ?? 'en').toLowerCase(),
              depth: 20,
              load_async_ai_overview: true,
            },
            ctx,
          )
          cost = sumCost(cost, r.cost)
          const all = items(r.result, 300)
          const overview = all.find((i) => i.type === 'ai_overview')
          const refs = overview
            ? [
                ...(Array.isArray(overview.references)
                  ? overview.references
                  : []),
                ...(Array.isArray(overview.items)
                  ? overview.items
                  : []
                ).flatMap((el) => {
                  const e = obj(el)
                  return Array.isArray(e.references) ? e.references : []
                }),
              ]
                .map(obj)
                .map((x) => {
                  const url = str(x.url)
                  let host = str(x.domain, 253).toLowerCase()
                  if (!host && url)
                    try {
                      host = new URL(url).hostname.toLowerCase()
                    } catch {}
                  return { domain: host.replace(/^www\./, ''), url }
                })
                .filter((x) => x.domain)
            : []
          const citedUrls = [
            ...new Set(
              refs
                .filter((x) => hostMatches(x.domain, domain))
                .map((x) => x.url),
            ),
          ].sort()
          const organic = all
            .filter((i) => i.type === 'organic')
            .sort(
              (a, b) =>
                (num(a.rank_absolute) ?? 999) - (num(b.rank_absolute) ?? 999),
            )
          const hit = organic.find((o) =>
            hostMatches(str(o.domain, 253), domain),
          )
          rows.push({
            keyword,
            aiOverview: !!overview,
            cited: citedUrls.length > 0,
            citedUrls,
            citedDomains: [...new Set(refs.map((x) => x.domain))].sort(),
            organicPosition: hit ? num(hit.rank_group) : null,
            organicUrl: hit ? str(hit.url) : null,
          })
        } catch (error) {
          if (error instanceof GwgError && error.code === 'DATAFORSEO_TASK')
            failures.push({ keyword, code: error.code })
          else throw error
        }
      }
      const findings: Finding[] = rows
        .filter((r) => r.aiOverview && !r.cited)
        .map((r) => ({
          code: 'ai-overview-not-cited',
          severity: 'review' as const,
          url: r.organicUrl ?? `https://${domain}/`,
          observation: `An AI Overview appeared for "${r.keyword}" citing ${r.citedDomains.slice(0, 5).join(', ') || 'no listed sources'}, but not ${domain}${r.organicPosition ? ` (organic position ${r.organicPosition})` : ''}.`,
          verify:
            'Search the keyword in the same market and read what the cited pages answer that yours does not.',
        }))
      const reasons = [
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
        },
        reasons,
        findings,
      )
    },
  }),
]

export { linkReports }
