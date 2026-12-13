import { z } from 'zod'
import { type Finding, GwgError, report } from '../model.js'
import { bingValue } from '../providers/bing.js'
import {
  BING_RESPONSE,
  bingDay,
  bingObject,
  bingRows,
  keywordHistory,
  malformed,
  optionalNumber,
  relatedKeywords,
  sourceHost,
  summarizeQueryPages,
} from './bing-analysis.js'
import { keyword } from './keywords-saved.js'
import { finding } from './search-lib.js'
import {
  addDays,
  define,
  isoDay,
  type ReportDefinition,
  type RunContext,
  ratio,
  round,
} from './shared.js'

const siteUrl = z
  .string()
  .url()
  .max(2048)
  .describe('Site URL exactly as verified in Bing Webmaster Tools')
const BING_ONLY =
  'Bing data only; it does not represent Google or other search engines.'

/** Run one call per item, keeping Bing API failures per item. */
async function perItem<T, R>(
  items: T[],
  run: (item: T) => Promise<R>,
): Promise<{ item: T; value?: R; error?: string }[]> {
  const out: { item: T; value?: R; error?: string }[] = []
  for (let i = 0; i < items.length; i += 5) {
    const batch = items.slice(i, i + 5)
    out.push(
      ...(await Promise.all(
        batch.map(async (item) => {
          try {
            return { item, value: await run(item) }
          } catch (error) {
            if (
              error instanceof GwgError &&
              error.code === 'BING_WEBMASTER_API'
            )
              return { item, error: error.message }
            throw error
          }
        }),
      )),
    )
  }
  return out
}

// Isolate provider failures per endpoint. Missing credentials or programming
// errors still abort. If no usable result survives, keep the original
// malformed-response and network errors for existing callers.
async function readBingPart<T>(read: () => Promise<T>): Promise<T | GwgError> {
  try {
    return await read()
  } catch (error) {
    if (
      error instanceof GwgError &&
      [
        BING_RESPONSE,
        'BING_WEBMASTER_API',
        'BING_WEBMASTER_NETWORK',
        'BING_WEBMASTER_LIMIT',
      ].includes(error.code)
    )
      return error
    throw error
  }
}

const keywordsReport = define({
  id: 'bing.keywords',
  category: 'keywords',
  requires: ['bing-webmaster'],
  description:
    "Keyword research from Bing's own search data: weekly impressions history, a 12-week trend, and related keywords sorted by impressions. No verified site needed.",
  schema: z.strictObject({
    keywords: z.array(keyword.max(100)).min(1).max(20),
    country: z
      .string()
      .regex(/^[a-z]{2}$/i)
      .optional()
      .describe('Two-letter market code (default us)'),
    language: z
      .string()
      .regex(/^[a-z]{2,3}(-[a-z]{2,4})?$/i)
      .optional()
      .describe('Language and region (default en-US)'),
    related: z
      .boolean()
      .optional()
      .describe('Also fetch related keywords (default true)'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Related keywords kept per keyword (default 20)'),
  }),
  run: async (input, context) => {
    const country = (input.country ?? 'us').toLowerCase()
    const language = input.language ?? 'en-US'
    const withRelated = input.related ?? true
    const limit = input.limit ?? 20
    const keywords = [
      ...new Set(input.keywords.map((k) => k.trim().toLowerCase())),
    ]
    const today = isoDay(context.now ?? new Date())
    const relatedWindow = { startDate: addDays(today, -90), endDate: today }
    const results = await perItem(keywords, async (q) => {
      const params = { q, country, language }
      const [history, suggestions] = await Promise.all([
        readBingPart(async () =>
          keywordHistory(await bingValue('GetKeywordStats', params, context)),
        ),
        withRelated
          ? readBingPart(async () =>
              relatedKeywords(
                q,
                await bingValue(
                  'GetRelatedKeywords',
                  { ...params, ...relatedWindow },
                  context,
                ),
                limit,
              ),
            )
          : null,
      ])
      return { history, suggestions }
    })
    const summaries = []
    const failures: { keyword: string; error: string }[] = []
    let firstError: GwgError | undefined
    for (const { item, value } of results) {
      if (!value) continue
      const { history, suggestions } = value
      const errors: string[] = []
      for (const [method, part] of [
        ['GetKeywordStats', history],
        ['GetRelatedKeywords', suggestions],
      ] as const) {
        if (!(part instanceof GwgError)) continue
        if (part.code !== 'BING_WEBMASTER_API') firstError ??= part
        errors.push(`${method}: ${part.message}`)
      }
      if (errors.length)
        failures.push({ keyword: item, error: errors.join(' ') })
      if (
        history instanceof GwgError &&
        (!suggestions || suggestions instanceof GwgError)
      )
        continue
      summaries.push({
        keyword: item,
        ...(history instanceof GwgError ? keywordHistory(null) : history),
        ...(suggestions instanceof GwgError || !suggestions
          ? { related: [], relatedTotal: 0 }
          : suggestions),
      })
    }
    const reasons = [
      'These are Bing impressions (exact and broad match), not Google search volume or a cross-engine estimate.',
      'Bing reports keyword impressions in weekly buckets; low-volume keywords may return no history.',
      'Trend compares equal halves of the latest 4 to 12 consecutive weeks with exact counts, excluding the middle week when the count is odd. Missing exact or broad counts remain null.',
    ]
    if (withRelated)
      reasons.push(
        `Related keywords cover ${relatedWindow.startDate} to ${relatedWindow.endDate}.`,
      )
    for (const s of summaries) {
      if (s.weeks && !s.trend12Weeks)
        reasons.push(
          `No comparable trend for "${s.keyword}". Check for fewer than four weeks, missing exact counts, gaps or duplicate dates.`,
        )
      if (s.relatedTotal > limit)
        reasons.push(
          `Kept ${limit} of ${s.relatedTotal} related keywords for "${s.keyword}".`,
        )
    }
    if (failures.length)
      reasons.push(
        `${failures.length} keyword(s) had failed lookups. See failures for the affected methods. An empty failed series is unknown.`,
      )
    const result = report(
      'bing.keywords',
      {
        country,
        language,
        keywords: summaries,
        failures,
      },
      reasons,
    )
    if (!summaries.some((s) => s.weeks || s.related.length)) {
      if (firstError) throw firstError
      result.coverage.status = 'unavailable'
      result.coverage.reasons.push(
        'Bing returned no keyword data for these terms in this market. That is not proof of zero searches.',
      )
    }
    return result
  },
})

type UrlInfo = {
  url: string
  knownToBing: boolean
  httpStatus: number | null
  lastCrawled: string | null
  daysSinceCrawl: number | null
  discovered: string | null
  documentSize: number | null
  anchorCount: number | null
  isPage: boolean | null
  indexed: null
  evidence: string
}

function urlInfo(url: string, value: unknown, today: string): UrlInfo {
  const method = 'GetUrlInfo'
  const d = bingObject(value, method)
  const base = {
    url,
    httpStatus: null,
    lastCrawled: null,
    daysSinceCrawl: null,
    discovered: null,
    documentSize: null,
    anchorCount: null,
    isPage: null,
    indexed: null,
  }
  if (!d)
    return {
      ...base,
      knownToBing: false,
      evidence: 'Bing returned no record for this URL.',
    }
  const isPage = d.IsPage
  if (isPage !== undefined && isPage !== null && typeof isPage !== 'boolean')
    throw malformed(method, 'IsPage is not a boolean')
  const httpStatus = optionalNumber(d, 'HttpStatus', method)
  const lastCrawled = bingDay(d.LastCrawledDate)
  const discovered = bingDay(d.DiscoveryDate)
  const daysSinceCrawl = lastCrawled
    ? Math.round(
        (Date.parse(`${today}T00:00:00Z`) -
          Date.parse(`${lastCrawled}T00:00:00Z`)) /
          86_400_000,
      )
    : null
  const knownToBing = !!(lastCrawled || discovered || httpStatus)
  return {
    url,
    knownToBing,
    httpStatus: httpStatus || null,
    lastCrawled,
    daysSinceCrawl,
    discovered,
    documentSize: optionalNumber(d, 'DocumentSize', method),
    anchorCount: optionalNumber(d, 'AnchorCount', method),
    isPage: typeof isPage === 'boolean' ? isPage : null,
    indexed: null,
    evidence: !knownToBing
      ? 'Bing returned an empty record: no crawl or discovery date.'
      : lastCrawled
        ? `Bing crawled it on ${lastCrawled}${httpStatus ? ` and got HTTP ${httpStatus}` : ''}. Crawl data does not prove the page is in the index.`
        : 'Bing has discovered the URL but reports no crawl date.',
  }
}

const indexCheck = define({
  id: 'bing.index-check',
  category: 'index',
  requires: ['bing-webmaster'],
  description:
    'What Bing knows about up to 50 URLs on a verified site: HTTP status, last crawl and discovery dates, document size, and anchor count, with stale-crawl and error-status flags. Uses Bing Webmaster Tools.',
  schema: z.strictObject({
    siteUrl,
    urls: z.array(z.string().url().max(2048)).min(1).max(50),
  }),
  run: async (input, context) => {
    const today = isoDay(context.now ?? new Date())
    const urls = [...new Set(input.urls)]
    const results = await perItem(urls, (url) =>
      bingValue('GetUrlInfo', { siteUrl: input.siteUrl, url }, context),
    )
    const rows: UrlInfo[] = []
    const failures: { url: string; error: string }[] = []
    for (const r of results) {
      if (r.error) failures.push({ url: r.item, error: r.error })
      else rows.push(urlInfo(r.item, r.value, today))
    }
    const findings: Finding[] = []
    for (const r of rows) {
      if (r.httpStatus && r.httpStatus >= 400)
        findings.push(
          finding(
            'bing-crawl-error-status',
            r.url,
            `Bing's last crawl${r.lastCrawled ? ` on ${r.lastCrawled}` : ''} got HTTP ${r.httpStatus}.`,
            'Request the URL yourself and check the status, then use URL Inspection in Bing Webmaster Tools to request a recrawl if it is fixed.',
          ),
        )
      if (r.daysSinceCrawl !== null && r.daysSinceCrawl >= 90)
        findings.push(
          finding(
            'bing-not-crawled-recently',
            r.url,
            `Bing last crawled this URL ${r.daysSinceCrawl} days ago (${r.lastCrawled}).`,
            'Confirm the URL is in your sitemap and linked internally, then submit it in Bing Webmaster Tools or through IndexNow.',
          ),
        )
    }
    const reasons = [
      BING_ONLY,
      'Bing URL info reports crawl facts, not index inclusion; indexed is left null because no returned field proves it.',
    ]
    if (failures.length)
      reasons.push(
        `${failures.length} URL(s) failed at Bing (often URLs outside the verified site).`,
      )
    const known = rows.filter((r) => r.knownToBing)
    const result = report(
      'bing.index-check',
      {
        siteUrl: input.siteUrl,
        summary: {
          checked: urls.length,
          knownToBing: known.length,
          unknownToBing: rows.length - known.length,
          errorStatus: rows.filter((r) => (r.httpStatus ?? 0) >= 400).length,
          staleCrawl: rows.filter((r) => (r.daysSinceCrawl ?? 0) >= 90).length,
          failed: failures.length,
        },
        urls: rows,
        failures,
      },
      reasons,
      findings,
    )
    if (!known.length) {
      result.coverage.status = 'unavailable'
      result.coverage.reasons.push(
        'Bing returned no crawl data for any URL. Check that siteUrl matches the verified site exactly.',
      )
    }
    return result
  },
})

function paged(value: unknown, method: string, listField: string) {
  const d = bingObject(value, method)
  if (!d) return { rows: [], totalPages: 0 }
  const rows = bingRows(d[listField], method)
  const totalPages = optionalNumber(d, 'TotalPages', method) ?? 1
  return { rows, totalPages }
}

const backlinks = define({
  id: 'bing.backlinks',
  category: 'keywords',
  requires: ['bing-webmaster'],
  description:
    "Inbound links Bing has found to a verified site: most-linked pages, top referring domains, and anchor text, from Bing Webmaster Tools' link data.",
  schema: z.strictObject({
    siteUrl,
    maxPages: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe('Result pages of linked URLs to read (default 5)'),
    topTargets: z
      .number()
      .int()
      .min(1)
      .max(25)
      .optional()
      .describe('Most-linked pages to fetch link details for (default 10)'),
    linkPages: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe('Result pages of link details per target (default 1)'),
    checkTargets: z
      .boolean()
      .optional()
      .describe(
        'Also check each top target with Bing URL info to flag links to 404 pages (default false)',
      ),
    maxRows: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe('Rows kept per summary list (default 50)'),
  }),
  run: async (input, context) => {
    const maxPages = input.maxPages ?? 5
    const topN = input.topTargets ?? 10
    const linkPages = input.linkPages ?? 1
    const maxRows = input.maxRows ?? 50
    const site = input.siteUrl
    const counts = new Map<string, number>()
    let totalPages = 0
    let page = 0
    for (; page < maxPages; page++) {
      const res = paged(
        await bingValue(
          'GetLinkCounts',
          { siteUrl: site, page: String(page) },
          context,
        ),
        'GetLinkCounts',
        'Links',
      )
      totalPages = res.totalPages
      for (const row of res.rows) {
        const url = row.Url
        if (typeof url !== 'string' || !url)
          throw malformed('GetLinkCounts', 'a row has no Url')
        const count = optionalNumber(row, 'Count', 'GetLinkCounts') ?? 0
        counts.set(url, (counts.get(url) ?? 0) + count)
      }
      if (!res.rows.length || page + 1 >= res.totalPages) break
    }
    const linkedPages = [...counts]
      .map(([url, inboundLinks]) => ({ url, inboundLinks }))
      .sort(
        (a, b) => b.inboundLinks - a.inboundLinks || a.url.localeCompare(b.url),
      )
    const targets = linkedPages.slice(0, topN)
    const details = await perItem(targets, async (t) => {
      const links: { source: string; anchor: string }[] = []
      let pages = 0
      for (let p = 0; p < linkPages; p++) {
        const res = paged(
          await bingValue(
            'GetUrlLinks',
            { siteUrl: site, link: t.url, page: String(p) },
            context,
          ),
          'GetUrlLinks',
          'Details',
        )
        pages = res.totalPages
        for (const row of res.rows) {
          const source = row.Url
          if (typeof source !== 'string' || !source)
            throw malformed('GetUrlLinks', 'a row has no Url')
          const anchor = row.AnchorText
          if (
            anchor !== undefined &&
            anchor !== null &&
            typeof anchor !== 'string'
          )
            throw malformed('GetUrlLinks', 'AnchorText is not text')
          links.push({
            source: source.slice(0, 2048),
            anchor: (anchor ?? '').trim().slice(0, 200),
          })
        }
        if (!res.rows.length || p + 1 >= res.totalPages) break
      }
      return { links, truncated: pages > linkPages }
    })
    const failures: { url: string; error: string }[] = []
    const domains = new Map<string, { links: number; targets: Set<string> }>()
    const anchors = new Map<string, number>()
    let sampled = 0
    const targetLinks = details.map((d) => {
      if (d.error || !d.value) {
        failures.push({ url: d.item.url, error: d.error ?? 'No response.' })
        return {
          url: d.item.url,
          inboundLinks: d.item.inboundLinks,
          sampledLinks: 0,
          sources: [],
        }
      }
      for (const l of d.value.links) {
        sampled++
        const host = sourceHost(l.source) || '(unparseable)'
        const m = domains.get(host) ?? { links: 0, targets: new Set<string>() }
        m.links++
        m.targets.add(d.item.url)
        domains.set(host, m)
        const a = l.anchor.toLowerCase() || '(no anchor text)'
        anchors.set(a, (anchors.get(a) ?? 0) + 1)
      }
      return {
        url: d.item.url,
        inboundLinks: d.item.inboundLinks,
        sampledLinks: d.value.links.length,
        sources: d.value.links.slice(0, maxRows),
      }
    })
    const topDomains = [...domains]
      .map(([domain, m]) => ({
        domain,
        links: m.links,
        targets: m.targets.size,
      }))
      .sort((a, b) => b.links - a.links || a.domain.localeCompare(b.domain))
    const anchorText = [...anchors]
      .map(([anchor, links]) => ({
        anchor,
        links,
        share: round(ratio(links, sampled), 4),
      }))
      .sort((a, b) => b.links - a.links || a.anchor.localeCompare(b.anchor))
    const findings: Finding[] = []
    let checked: { url: string; httpStatus: number | null }[] = []
    if (input.checkTargets) {
      const today = isoDay(context.now ?? new Date())
      const infos = await perItem(targets, (t) =>
        bingValue('GetUrlInfo', { siteUrl: site, url: t.url }, context),
      )
      checked = infos.map((r) => ({
        url: r.item.url,
        httpStatus: r.error
          ? null
          : urlInfo(r.item.url, r.value, today).httpStatus,
      }))
      for (const c of checked)
        if (c.httpStatus === 404 || c.httpStatus === 410) {
          const t = targets.find((x) => x.url === c.url)
          findings.push(
            finding(
              'bing-links-to-missing-page',
              c.url,
              `Bing counts ${t?.inboundLinks ?? 0} inbound links to this URL and its last crawl got HTTP ${c.httpStatus}.`,
              'Request the URL to confirm it is gone, then 301 it to the closest live page so the links count again.',
            ),
          )
        }
    }
    const reasons = [
      BING_ONLY,
      "Bing's link data is a sample of the links Bing has found, not a full backlink index.",
      `Referring domains and anchor text are built from ${sampled} sampled links across the top ${targets.length} linked pages.`,
    ]
    if (totalPages > page + 1)
      reasons.push(`Read ${page + 1} of ${totalPages} pages of linked URLs.`)
    if (details.some((d) => d.value?.truncated))
      reasons.push(
        `Link details were capped at ${linkPages} result page(s) per target.`,
      )
    if (linkedPages.length > maxRows)
      reasons.push(`Kept ${maxRows} of ${linkedPages.length} linked pages.`)
    if (failures.length)
      reasons.push(`${failures.length} target(s) failed at Bing; see failures.`)
    const result = report(
      'bing.backlinks',
      {
        siteUrl: site,
        summary: {
          linkedPages: linkedPages.length,
          inboundLinks: linkedPages.reduce((t, p) => t + p.inboundLinks, 0),
          sampledLinks: sampled,
          referringDomains: topDomains.length,
        },
        topLinkedPages: linkedPages.slice(0, maxRows),
        topReferringDomains: topDomains.slice(0, maxRows),
        anchorText: anchorText.slice(0, maxRows),
        targets: targetLinks,
        checkedTargets: checked,
        failures,
      },
      reasons,
      findings,
    )
    if (!linkedPages.length) {
      result.coverage.status = 'unavailable'
      result.coverage.reasons.push(
        'Bing returned no inbound links. The site may be unverified or new to Bing; this is not proof of zero links.',
      )
    }
    return result
  },
})

async function topBingQueries(site: string, n: number, context: RunContext) {
  const totals = new Map<string, number>()
  for (const row of bingRows(
    await bingValue('GetQueryStats', { siteUrl: site }, context),
    'GetQueryStats',
  )) {
    const q = row.Query
    if (typeof q !== 'string' || !q)
      throw malformed('GetQueryStats', 'a row has no Query')
    const imp = optionalNumber(row, 'Impressions', 'GetQueryStats') ?? 0
    totals.set(q, (totals.get(q) ?? 0) + imp)
  }
  return [...totals]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n)
    .map(([q]) => q)
}

const queryPages = define({
  id: 'bing.query-pages',
  category: 'search',
  requires: ['bing-webmaster'],
  description:
    'Which of your pages Bing shows for each query, with clicks, impressions, and average position per page, flagging queries split across pages. Uses Bing Webmaster Tools for a verified site.',
  schema: z.strictObject({
    siteUrl,
    queries: z
      .array(keyword.max(200))
      .max(20)
      .optional()
      .describe("Queries to check; omit to use Bing's top queries"),
    topQueries: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe(
        'Top queries by impressions to use when none given (default 10)',
      ),
  }),
  run: async (input, context) => {
    const site = input.siteUrl
    const fromTop = !input.queries?.length
    const queries = fromTop
      ? await topBingQueries(site, input.topQueries ?? 10, context)
      : [...new Set(input.queries)]
    const results = await perItem(queries, (query) =>
      readBingPart(async () =>
        summarizeQueryPages(
          await bingValue(
            'GetQueryPageStats',
            { siteUrl: site, query },
            context,
          ),
        ),
      ),
    )
    let firstError: GwgError | undefined
    const findings: Finding[] = []
    const failures: { query: string; error: string }[] = []
    const rows = []
    for (const r of results) {
      const s = r.value
      if (s instanceof GwgError || !s) {
        if (s && s.code !== 'BING_WEBMASTER_API') firstError ??= s
        failures.push({
          query: r.item,
          error: s?.message ?? r.error ?? 'No response.',
        })
        continue
      }
      // Compare raw counts. A 19.999% share displays as 20% after rounding.
      const major = s.pages.filter(
        (p) => s.impressions > 0 && p.impressions * 5 >= s.impressions,
      )
      const split = major.length >= 2
      if (split && major[0])
        findings.push(
          finding(
            'bing-query-split',
            major[0].url,
            `For "${r.item}", Bing splits impressions across ${major.length} pages: ${major
              .map(
                (p) =>
                  `${p.url} (${Math.round((p.impressions / s.impressions) * 100)}%)`,
              )
              .join(', ')}.`,
            'Search the query on Bing and see which page shows; if the pages answer the same intent, merge or differentiate them and point internal links at one.',
          ),
        )
      rows.push({ query: r.item, ...s, split })
    }
    const reasons = [
      BING_ONLY,
      'Bing query-page stats are weekly buckets over roughly the last six months, summed per page.',
      "A split is flagged when two or more pages each take at least 20% of a query's impressions.",
    ]
    if (rows.some((r) => r.pages.some((p) => p.impressions === 0)))
      reasons.push(
        'CTR is unavailable for pages with no impressions. Share is unavailable when total query impressions are zero.',
      )
    if (fromTop)
      reasons.push(
        `Queries are the top ${queries.length} by impressions from Bing query stats.`,
      )
    if (failures.length)
      reasons.push(
        `${failures.length} query(ies) failed at Bing; see failures.`,
      )
    const result = report(
      'bing.query-pages',
      {
        siteUrl: site,
        summary: {
          queries: rows.length,
          withData: rows.filter((r) => r.pages.length).length,
          split: rows.filter((r) => r.split).length,
        },
        queries: rows,
        failures,
      },
      reasons,
      findings,
    )
    if (!rows.some((r) => r.pages.length)) {
      if (firstError) throw firstError
      result.coverage.status = 'unavailable'
      result.coverage.reasons.push(
        'Bing returned no page data for these queries. The site may be unverified or have little Bing traffic.',
      )
    }
    return result
  },
})

export const reports: ReportDefinition[] = [
  keywordsReport,
  indexCheck,
  backlinks,
  queryPages,
]
