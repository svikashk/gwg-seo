import { z } from 'zod'
import { type Finding, GwgError, report, webUrl } from '../model.js'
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
import { dedupe, keyword } from './keywords-saved.js'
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
    const keywords = dedupe(input.keywords).map((k) => k.toLowerCase())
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
      if (s.trend12Weeks && s.last12Weeks.length % 2) {
        const half = Math.floor(s.last12Weeks.length / 2)
        reasons.push(
          `The trend for "${s.keyword}" compares ${half} weeks on each side. The middle week ${s.last12Weeks[half]?.date} remains in history but is excluded from the change.`,
        )
      }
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
  basis: 'crawl' | 'discovery' | 'status' | 'none'
  evidence: string
}

function matchesRequestedUrl(url: string, reported: string) {
  try {
    return webUrl(url) === webUrl(reported)
  } catch {
    return false
  }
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
      basis: 'none',
      evidence: 'Bing returned no record for this URL.',
    }
  if (
    d.Url != null &&
    (typeof d.Url !== 'string' || !matchesRequestedUrl(url, d.Url))
  )
    throw malformed(method, 'record does not match the requested URL')
  const count = (key: string) => {
    const value = optionalNumber(d, key, method)
    if (value !== null && (!Number.isSafeInteger(value) || value < 0))
      throw malformed(method, `invalid ${key}`)
    return value
  }
  const isPage = d.IsPage
  if (isPage !== undefined && isPage !== null && typeof isPage !== 'boolean')
    throw malformed(method, 'IsPage is not a boolean')
  const httpStatus = optionalNumber(d, 'HttpStatus', method)
  if (
    httpStatus &&
    (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599)
  )
    throw malformed(method, 'invalid HttpStatus')
  const lastCrawled = bingDay(d.LastCrawledDate)
  const discovered = bingDay(d.DiscoveryDate)
  if (
    (lastCrawled && lastCrawled > today) ||
    (discovered && discovered > today)
  )
    throw malformed(method, 'future crawl or discovery date')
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
    basis: lastCrawled
      ? 'crawl'
      : discovered
        ? 'discovery'
        : httpStatus
          ? 'status'
          : 'none',
    httpStatus: httpStatus || null,
    lastCrawled,
    daysSinceCrawl,
    discovered,
    documentSize: count('DocumentSize'),
    anchorCount: count('AnchorCount'),
    isPage: typeof isPage === 'boolean' ? isPage : null,
    indexed: null,
    evidence: !knownToBing
      ? 'Bing returned an empty record: no crawl or discovery date.'
      : lastCrawled
        ? `Bing crawled it on ${lastCrawled}${httpStatus ? ` and got HTTP ${httpStatus}` : ''}. Crawl data does not prove the page is in the index.`
        : discovered
          ? 'Bing supplied a discovery date but no usable crawl date. Index inclusion remains unknown.'
          : 'Bing returned a status without a crawl or discovery date.',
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
    webUrl(input.siteUrl)
    for (const url of urls) webUrl(url)
    const results = await perItem(urls, (url) =>
      readBingPart(async () =>
        urlInfo(
          url,
          await bingValue(
            'GetUrlInfo',
            { siteUrl: input.siteUrl, url },
            context,
          ),
          today,
        ),
      ),
    )
    const rows: UrlInfo[] = []
    const failures: { url: string; error: string }[] = []
    let firstError: GwgError | undefined
    for (const r of results) {
      const value = r.value
      if (value instanceof GwgError || !value) {
        if (value && value.code !== 'BING_WEBMASTER_API') firstError ??= value
        failures.push({
          url: r.item,
          error: value?.message ?? r.error ?? 'No response.',
        })
      } else rows.push(value)
    }
    if (!rows.length && firstError) throw firstError
    const findings: Finding[] = []
    for (const r of rows) {
      if (r.httpStatus && r.httpStatus >= 400)
        findings.push(
          finding(
            'bing-crawl-error-status',
            r.url,
            r.lastCrawled
              ? `Bing's last crawl on ${r.lastCrawled} got HTTP ${r.httpStatus}.`
              : `Bing reported HTTP ${r.httpStatus} with no usable crawl date. The age of this observation is unknown.`,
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
      'WCF timestamps use the UTC day of the reported instant. Offsets do not move it to a local date. The 90-day check counts UTC calendar days.',
      'Bing URL info reports crawl facts, not index inclusion; indexed is left null because no returned field proves it.',
    ]
    if (failures.length)
      reasons.push(
        `${failures.length} URL(s) had a provider error or invalid response. Check the verified site and the per-URL failures.`,
      )
    const known = rows.filter((r) => r.knownToBing)
    const result = report(
      'bing.index-check',
      {
        siteUrl: input.siteUrl,
        evidenceCoverage: {
          indexInclusion: 'unknown',
          crawled: rows.filter((r) => r.basis === 'crawl').length,
          discoveryOnly: rows.filter((r) => r.basis === 'discovery').length,
          statusOnly: rows.filter((r) => r.basis === 'status').length,
          noRecord: rows.filter((r) => r.basis === 'none').length,
          failed: failures.length,
          requested: input.urls.length,
          unique: urls.length,
        },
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

// Keep earlier evidence when a subsequent page or a single record fails.
// A provider-supplied page count is a bound, never a number of calls made.
async function linkPagesFor(
  site: string,
  target: string | null,
  limit: number,
  context: RunContext,
  accept: (
    row: Record<string, unknown>,
    url: string,
    at: { page: number; record: number },
  ) => void,
) {
  const method = target ? 'GetUrlLinks' : 'GetLinkCounts'
  const field = target ? 'Details' : 'Links'
  let read = 0,
    total: number | null = null,
    skipped = 0,
    accepted = 0
  let firstError: GwgError | undefined
  const finish = (error?: string) => ({
    read,
    total,
    skipped,
    error: error ?? firstError?.message,
    status:
      error || firstError
        ? 'partial'
        : !read
          ? 'missing'
          : !accepted
            ? 'empty'
            : total === null || read < total
              ? 'partial'
              : 'observed',
  })
  for (let p = 0; p < limit; p++) {
    const part = await readBingPart(async () => {
      const params = {
        siteUrl: site,
        page: String(p),
        ...(target ? { link: target } : {}),
      }
      const d = bingObject(await bingValue(method, params, context), method)
      const rows = d?.[field]
      if (d && rows == null) throw malformed(method, `missing ${field} list`)
      if (rows == null) return null
      if (!Array.isArray(rows)) throw malformed(method, 'expected a list')
      const pages = d ? optionalNumber(d, 'TotalPages', method) : null
      if (pages !== null && (!Number.isSafeInteger(pages) || pages < 0))
        throw malformed(method, 'invalid TotalPages')
      return { rows, pages }
    })
    if (part instanceof GwgError) {
      if (!target && !accepted && firstError) throw firstError
      if (!read && !target) throw part
      return finish(part.message)
    }
    if (!part) {
      if (read)
        return finish(
          'Bing returned a missing or empty page before the reported end.',
        )
      return finish()
    }
    if (!part.rows.length && (p < (total ?? 0) || (part.pages ?? 0) > p + 1))
      return finish('Bing returned an empty page before the reported end.')
    // Retain the first disclosed bound. Never extend pagination on a moving feed.
    const changed = read > 0 && total !== part.pages
    if (!read) total = part.pages
    read++
    for (const [index, value] of part.rows.entries()) {
      try {
        const row = bingObject(value, method)
        if (!row || typeof row.Url !== 'string' || !row.Url)
          throw malformed(method, 'a row has no Url')
        let url: string
        try {
          url = webUrl(row.Url)
          if (url.length > 4096) throw Error()
        } catch {
          throw malformed(method, 'invalid URL')
        }
        accept(row, url, { page: p, record: index + 1 })
        accepted++
      } catch (error) {
        if (!(error instanceof GwgError) || error.code !== BING_RESPONSE)
          throw error
        firstError ??= error
        skipped++
      }
    }
    if (
      changed ||
      (part.rows.length && part.pages !== null && part.pages < read)
    )
      return finish(
        'Bing returned inconsistent page counts. Check a fresh sample before comparing totals.',
      )
    if (!part.rows.length || total === null || read >= total) break
  }
  if (!target && !accepted && firstError) throw firstError
  return finish()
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
    type Observation = { count: number; page: number; record: number }
    const counts = new Map<string, Observation>()
    const disputed = new Set<string>()
    const repetitions: {
      url: string
      first: Observation
      next: Observation
    }[] = []
    let duplicateRecords = 0,
      conflictingRecords = 0
    webUrl(site)
    const failures: { url: string; error: string; method: string }[] = []
    const countPages = await linkPagesFor(
      site,
      null,
      maxPages,
      context,
      (row, url, at) => {
        const count = optionalNumber(row, 'Count', 'GetLinkCounts')
        if (count === null || !Number.isSafeInteger(count) || count < 0)
          throw malformed('GetLinkCounts', 'expected a nonnegative whole Count')
        const next = { count, ...at }
        const first = counts.get(url)
        if (!first) counts.set(url, next)
        else {
          if (first.count !== count) {
            disputed.add(url)
            conflictingRecords++
          } else duplicateRecords++
          if (repetitions.length < 20) repetitions.push({ url, first, next })
        }
      },
    )
    if (countPages.error)
      failures.push({
        url: site,
        method: 'GetLinkCounts',
        error: countPages.error,
      })
    const linkedPages = [...counts]
      .filter(([url]) => !disputed.has(url))
      .map(([url, obs]) => ({ url, inboundLinks: obs.count }))
      .sort(
        (a, b) => b.inboundLinks - a.inboundLinks || a.url.localeCompare(b.url),
      )
    const sum = linkedPages.reduce((t, p) => t + p.inboundLinks, 0)
    const observedInboundLinks =
      linkedPages.length && Number.isSafeInteger(sum) ? sum : null
    const targets = linkedPages.slice(0, topN)
    const details = await perItem(targets, async (t) => {
      const links: { source: string; anchor: string | null }[] = []
      const pageInfo = await linkPagesFor(
        site,
        t.url,
        linkPages,
        context,
        (row, source) => {
          const anchor = row.AnchorText
          if (
            anchor != null &&
            (typeof anchor !== 'string' || anchor.length > 4096)
          )
            throw malformed(
              'GetUrlLinks',
              'expected AnchorText up to 4096 characters',
            )
          links.push({
            source,
            anchor: anchor == null ? null : anchor.trim(),
          })
        },
      )
      return { links, ...pageInfo }
    })
    const domains = new Map<string, { links: number; targets: Set<string> }>()
    const anchors = new Map<string, number>()
    let sampled = 0,
      unknownAnchors = 0,
      hiddenSources = 0,
      sourceBytes = 0
    const detailCoverage = {
      observed: 0,
      empty: 0,
      missing: 0,
      partial: 0,
      failed: 0,
    }
    // Keep incomplete source lists from making the entire report too large.
    const visible = (links: { source: string; anchor: string | null }[]) => {
      const shown = []
      for (const l of links.slice(0, maxRows)) {
        const bytes = Buffer.byteLength(JSON.stringify(l)) + 100
        if (sourceBytes + bytes > 650000) break
        sourceBytes += bytes
        shown.push(l)
      }
      hiddenSources += links.length - shown.length
      return shown
    }
    const targetLinks = details.map((d) => {
      if (d.error || !d.value) {
        detailCoverage.failed++
        failures.push({
          url: d.item.url,
          method: 'GetUrlLinks',
          error: d.error ?? 'No response.',
        })
        return {
          url: d.item.url,
          countPage: counts.get(d.item.url)?.page,
          countRecord: counts.get(d.item.url)?.record,
          inboundLinks: d.item.inboundLinks,
          sampledLinks: 0,
          detailStatus: 'failed',
          pagesRead: 0,
          reportedPages: null,
          sources: [],
        }
      }
      if (d.value.error)
        failures.push({
          url: d.item.url,
          method: 'GetUrlLinks',
          error: d.value.error,
        })
      const detailStatus =
        d.value.error && !d.value.read ? 'failed' : d.value.status
      detailCoverage[detailStatus as keyof typeof detailCoverage]++
      for (const l of d.value.links) {
        sampled++
        const host = sourceHost(l.source) || '(unparseable)'
        const m = domains.get(host) ?? { links: 0, targets: new Set<string>() }
        m.links++
        m.targets.add(d.item.url)
        domains.set(host, m)
        if (l.anchor === null) {
          unknownAnchors++
          continue
        }
        const a = l.anchor.toLowerCase() || '(no anchor text)'
        anchors.set(a, (anchors.get(a) ?? 0) + 1)
      }
      return {
        url: d.item.url,
        countPage: counts.get(d.item.url)?.page,
        countRecord: counts.get(d.item.url)?.record,
        inboundLinks: d.item.inboundLinks,
        sampledLinks: d.value.links.length,
        detailStatus,
        pagesRead: d.value.read,
        reportedPages: d.value.total,
        sources: visible(d.value.links),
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
    // Limit the displayed tables independently of their full-sample denominators.
    function display<T>(items: T[], budget: number) {
      let size = 0
      const shown: T[] = []
      for (const row of items.slice(0, maxRows)) {
        size += Buffer.byteLength(JSON.stringify(row, null, 2)) + 100
        if (size > budget) break
        shown.push(row)
      }
      return shown
    }
    const shownPages = display(linkedPages, 300000)
    const shownAnchors = display(anchorText, 150000)
    const findings: Finding[] = []
    let checked: { url: string; httpStatus: number | null }[] = []
    if (input.checkTargets) {
      const today = isoDay(context.now ?? new Date())
      const infos = await perItem(targets, (t) =>
        readBingPart(async () =>
          urlInfo(
            t.url,
            await bingValue(
              'GetUrlInfo',
              { siteUrl: site, url: t.url },
              context,
            ),
            today,
          ),
        ),
      )
      checked = infos.map((r) => {
        if (!r.value || r.value instanceof GwgError) {
          failures.push({
            url: r.item.url,
            method: 'GetUrlInfo',
            error: r.value?.message ?? r.error ?? 'No response.',
          })
          return { url: r.item.url, httpStatus: null }
        }
        return { url: r.item.url, httpStatus: r.value.httpStatus }
      })
      for (const c of checked)
        if (c.httpStatus === 404 || c.httpStatus === 410) {
          const t = targets.find((x) => x.url === c.url)
          if (!t?.inboundLinks) continue
          findings.push(
            finding(
              'bing-links-to-missing-page',
              c.url,
              `Bing counts ${t.inboundLinks} inbound links to this URL and reported HTTP ${c.httpStatus}.`,
              'Confirm the current response and check whether a suitable replacement exists before proposing a redirect.',
            ),
          )
        }
    }
    const reasons = [
      BING_ONLY,
      "Bing's link data is a sample of the links Bing has found, not a full backlink index.",
      `Referring domains and anchor text are built from ${sampled} sampled links across the top ${targets.length} linked pages.`,
    ]
    if (countPages.status === 'missing')
      reasons.push(
        'Bing supplied no link list. Confirm the verified property and compare a dated export before drawing conclusions.',
      )
    if (countPages.status === 'empty')
      reasons.push(
        'The returned list contained no targets. Check a dated export separately. Empty results cannot establish a site total.',
      )
    if (duplicateRecords || disputed.size)
      reasons.push(
        `Found ${duplicateRecords} identical repeated count records. Each destination contributes once. Withheld ${disputed.size} disputed destinations from totals and follow-up requests.`,
      )
    if (linkedPages.length && observedInboundLinks === null)
      reasons.push(
        'The combined count exceeds the safe integer range. Only the individual observations are available.',
      )
    if (countPages.read && countPages.total === null)
      reasons.push(
        'The provider omitted the number of count pages. Only the returned page is available.',
      )
    if (detailCoverage.empty || detailCoverage.missing)
      reasons.push(
        `Detail lists were empty for ${detailCoverage.empty} targets and missing for ${detailCoverage.missing}. No sample means referring hosts are unknown.`,
      )
    if (unknownAnchors)
      reasons.push(
        `Missing anchor text on ${unknownAnchors} detail rows. Their links stay in the share denominator. A supplied blank anchor is a separate observation.`,
      )
    if (hiddenSources)
      reasons.push(
        `Omitted ${hiddenSources} source rows from display for the row or byte limit. Shares use the full detail sample.`,
      )
    if (countPages.total !== null && countPages.total > countPages.read)
      reasons.push(
        `Read ${countPages.read} of ${countPages.total} pages of linked URLs.`,
      )
    const skipped =
      countPages.skipped +
      details.reduce((sum, d) => sum + (d.value?.skipped ?? 0), 0)
    if (skipped)
      reasons.push(
        `Skipped ${skipped} invalid link records. Counts include only observed rows.`,
      )
    if (checked.some((c) => c.httpStatus === null))
      reasons.push(
        'Some targets have no usable Bing HTTP status. Verify them separately.',
      )
    if (
      details.some(
        (d) =>
          d.value &&
          d.value.total !== null &&
          d.value.total > d.value.read &&
          d.value.read < linkPages,
      )
    )
      reasons.push(
        'One or more link detail lists ended early. Earlier observed records were retained.',
      )
    if (
      details.some(
        (d) =>
          d.value &&
          d.value.total !== null &&
          d.value.total > linkPages &&
          d.value.read === linkPages,
      )
    )
      reasons.push(
        `Link details were capped at ${linkPages} result page(s) per target.`,
      )
    if (linkedPages.length > shownPages.length)
      reasons.push(
        `Kept ${shownPages.length} of ${linkedPages.length} destination counts within the row and byte limits.`,
      )
    if (shownAnchors.length < anchorText.length)
      reasons.push(
        `Kept ${shownAnchors.length} of ${anchorText.length} anchor groups within the row and byte limits.`,
      )
    if (
      topDomains.length > maxRows ||
      anchorText.length > maxRows ||
      targetLinks.some((t) => t.sampledLinks > maxRows)
    )
      reasons.push(
        `At least one source, anchor or domain list was limited to ${maxRows} rows. Shares use the full detail sample.`,
      )
    if (failures.length)
      reasons.push(
        `${failures.length} Bing operation(s) failed or returned incomplete link data. Check failures and retry before comparing samples.`,
      )
    const result = report(
      'bing.backlinks',
      {
        siteUrl: site,
        evidenceCoverage: {
          counts: disputed.size
            ? 'ambiguous'
            : duplicateRecords ||
                (linkedPages.length && observedInboundLinks === null)
              ? 'partial'
              : countPages.status,
          siteInboundLinks: null,
          shownCountRows: shownPages.length,
          shownAnchorGroups: shownAnchors.length,
          observedInboundLinks,
          duplicateRecords,
          conflictingRecords,
          disputedTargets: disputed.size,
          explicitZeroTargets: linkedPages.filter((p) => p.inboundLinks === 0)
            .length,
          details: detailCoverage,
          unknownAnchors,
          hiddenSources,
          observedReferringDomains: sampled ? topDomains.length : null,
          uninspectedTargets: linkedPages.length - targets.length,
        },
        summary: {
          linkedPages: linkedPages.length,
          inboundLinks: observedInboundLinks,
          sampledLinks: sampled,
          referringDomains: topDomains.length,
        },
        pagination: {
          pagesRead: countPages.read,
          reportedPages: countPages.total,
          skippedRows: skipped,
        },
        topLinkedPages: shownPages,
        topReferringDomains: topDomains.slice(0, maxRows),
        anchorText: shownAnchors,
        targets: targetLinks,
        repetitions,
        checkedTargets: checked,
        failures,
      },
      reasons,
      findings,
    )
    if (!linkedPages.length) {
      result.coverage.status = 'unavailable'
      result.coverage.reasons.push(
        'No undisputed destination count was available. Verify the property and compare a fresh export. This is not proof of zero links.',
      )
    }
    return result
  },
})

async function topBingQueries(site: string, n: number, context: RunContext) {
  const totals = new Map<string, { query: string; impressions: number }>()
  for (const row of bingRows(
    await bingValue('GetQueryStats', { siteUrl: site }, context),
    'GetQueryStats',
  )) {
    const q = row.Query
    if (typeof q !== 'string' || !q.trim())
      throw malformed('GetQueryStats', 'a row has no Query')
    const query = q.trim().replace(/\s+/g, ' ')
    const key = query.toLowerCase()
    const imp = optionalNumber(row, 'Impressions', 'GetQueryStats')
    if (imp === null || imp < 0 || !Number.isSafeInteger(imp))
      throw malformed(
        'GetQueryStats',
        'expected a nonnegative impression count',
      )
    const current = totals.get(key) ?? { query, impressions: 0 }
    current.impressions += imp
    totals.set(key, current)
  }
  return [...totals.values()]
    .sort(
      (a, b) => b.impressions - a.impressions || a.query.localeCompare(b.query),
    )
    .slice(0, n)
    .map(({ query }) => query)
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
      : dedupe(input.queries ?? [])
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
      'Each distinct phrase gets one page lookup. The first spelling is kept after folding case and whitespace. Review punctuation variants separately.',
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
