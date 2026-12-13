import { z } from 'zod'
import { report, webUrl } from '../model.js'
import { bingMethod } from '../providers/bing.js'
import { num } from '../providers/dataforseo.js'
import { bingBucket, bingDay } from './bing-analysis.js'
import { define, isoDay, ratio, round } from './shared.js'

export const bingOverview = define({
  id: 'bing.overview',
  category: 'search',
  requires: ['bing-webmaster'],
  description:
    'Bing Webmaster Tools overview for a verified site: daily clicks and impressions, top queries, top pages, crawl stats, and crawl issues. Free API; needs BING_WEBMASTER_API_KEY.',
  schema: z.strictObject({
    siteUrl: z
      .string()
      .url()
      .max(2048)
      .describe('Site URL exactly as verified in Bing Webmaster Tools'),
    maxRows: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe('Top queries/pages/issues to keep (default 50)'),
  }),
  run: async ({ siteUrl, maxRows = 50 }, context) => {
    webUrl(siteUrl)
    const p = { siteUrl }
    const methods = [
      'GetRankAndTrafficStats',
      'GetQueryStats',
      'GetPageStats',
      'GetCrawlStats',
      'GetCrawlIssues',
    ]
    const responses = await Promise.allSettled(
      methods.map((m) => bingMethod(m, p, context)),
    )
    const failures = methods.filter(
      (_, i) => responses[i]?.status === 'rejected',
    )
    if (
      failures.length === methods.length &&
      responses[0]?.status === 'rejected'
    )
      throw responses[0].reason
    const [traffic = [], queries = [], pages = [], crawl = [], issues = []] =
      responses.map((r) => (r.status === 'fulfilled' ? r.value : []))
    const count = (v: unknown) => {
      const n = num(v)
      return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null
    }
    const address = (value: unknown) => {
      if (typeof value !== 'string') return ''
      try {
        webUrl(value)
        return value
      } catch {
        return ''
      }
    }
    const today = isoDay(context.now ?? new Date())
    let skipped = 0,
      ambiguous = 0,
      undated = 0
    // Withhold both conflicting observations. Choosing a winner by order
    // could double traffic or raise a crawl alert on an ambiguous date.
    const buckets = (rows: Record<string, unknown>[], weekly = false) => {
      const seen = new Map<string, number>()
      const batches = rows.map((r) => {
        const day = bingDay(r.Date)
        if (!day || day > today) {
          if (weekly && r.Date == null) {
            undated++
            return { r, key: null }
          }
          skipped++
          return null
        }
        const key = JSON.stringify([
          day,
          weekly && typeof r.Query === 'string' ? r.Query.trim() : '',
        ])
        seen.set(key, (seen.get(key) ?? 0) + 1)
        return { r, key }
      })
      return batches.flatMap((b) => {
        if (!b) return []
        if (b.key && seen.get(b.key) !== 1) {
          ambiguous++
          return []
        }
        return [b.r]
      })
    }
    const daily = buckets(traffic)
      .flatMap((r) => {
        const date = bingDay(r.Date),
          clicks = count(r.Clicks),
          impressions = count(r.Impressions)
        if (!date || clicks === null || impressions === null) {
          skipped++
          return []
        }
        return [{ date, clicks, impressions }]
      })
      .sort((a, b) => a.date.localeCompare(b.date))
    const totals = daily.reduce(
      (t, r) => ({
        clicks: t.clicks + r.clicks,
        impressions: t.impressions + r.impressions,
      }),
      { clicks: 0, impressions: 0 },
    )
    // Query/page stats are weekly buckets; aggregate per key across them.
    const aggregate = (rows: Record<string, unknown>[], pages = false) => {
      const map = new Map<string, Record<string, unknown>[]>()
      for (const r of buckets(rows, true)) {
        const key = typeof r.Query === 'string' ? r.Query.trim() : ''
        if (
          !key ||
          key.length > 2048 ||
          (pages && !address(key)) ||
          count(r.Clicks) === null ||
          count(r.Impressions) === null
        ) {
          skipped++
          continue
        }
        const group = map.get(key) ?? []
        group.push({
          ...r,
          AvgImpressionPosition: num(r.AvgImpressionPosition),
        })
        map.set(key, group)
      }
      return [...map]
        .map(([key, group]) => {
          const m = bingBucket(group, key, 'Bing overview')
          return {
            ...m,
            ctr: m.impressions
              ? round(ratio(m.clicks, m.impressions), 4)
              : null,
          }
        })
        .sort(
          (a, b) =>
            b.clicks - a.clicks ||
            b.impressions - a.impressions ||
            a.key.localeCompare(b.key),
        )
    }
    const topQueries = aggregate(queries)
    const topPages = aggregate(pages, true)
    const crawlDaily = buckets(crawl)
      .map((r) => ({
        date: bingDay(r.Date) ?? '',
        crawledPages: count(r.CrawledPages),
        crawlErrors: count(r.CrawlErrors),
        inIndex: count(r.InIndex),
        inLinks: count(r.InLinks),
        code2xx: count(r.Code2xx),
        code301: count(r.Code301),
        code302: count(r.Code302),
        code4xx: count(r.Code4xx),
        code5xx: count(r.Code5xx),
        blockedByRobotsTxt: count(r.BlockedByRobotsTxt),
        dnsFailures: count(r.DnsFailures),
        connectionTimeout: count(r.ConnectionTimeout),
      }))
      .filter((r) => {
        if (
          r.date &&
          Object.entries(r).some(([key, v]) => key !== 'date' && v !== null)
        )
          return true
        skipped++
        return false
      })
      .sort((a, b) => a.date.localeCompare(b.date))
    const crawlIssues = issues
      .map((r) => ({
        url: address(r.Url),
        httpCode: count(r.HttpCode),
        issues: count(r.Issues),
        inLinks: count(r.InLinks),
      }))
      .filter((r) => {
        if (
          r.url &&
          (r.httpCode === null ||
            r.httpCode === 0 ||
            (r.httpCode >= 100 && r.httpCode <= 599)) &&
          (r.issues !== null || r.httpCode !== null)
        )
          return true
        skipped++
        return false
      })
      .sort(
        (a, b) =>
          (b.inLinks ?? -1) - (a.inLinks ?? -1) || a.url.localeCompare(b.url),
      )
    const reasons = [
      'Bing data only; it does not represent Google or other search engines.',
      'Bing query and page stats are reported in weekly buckets over roughly the last six months and were summed per key.',
      'Bing can delay or sample statistics for low-traffic sites.',
    ]
    if (failures.length)
      reasons.push(
        `Bing did not return usable responses for ${failures.join(', ')}. Retry before comparing those sections.`,
      )
    if (ambiguous)
      reasons.push(
        `Withheld ${ambiguous} rows with duplicate dates in the same series. Check the affected periods before comparing totals.`,
      )
    if (undated)
      reasons.push(
        `Included ${undated} undated query or page rows. Their reporting windows and overlap cannot be checked.`,
      )
    if (skipped)
      reasons.push(
        `Skipped ${skipped} incomplete rows. Totals include only observed rows.`,
      )
    if (!daily.length)
      reasons.push('No daily traffic observations. Traffic totals are unknown.')
    if (
      [...topQueries, ...topPages].some(
        (m) => m.impressions && m.avgImpressionPosition === null,
      )
    )
      reasons.push(
        'Position is unavailable where one or more weekly buckets lack a valid average.',
      )
    for (const [name, list] of [
      ['queries', topQueries],
      ['pages', topPages],
      ['crawl issues', crawlIssues],
    ] as const)
      if (list.length > maxRows)
        reasons.push(`Kept ${maxRows} of ${list.length} ${name}.`)
    const latest = crawlDaily.at(-1)
    const findings = []
    if (latest && ((latest.code5xx ?? 0) > 0 || (latest.code4xx ?? 0) > 0))
      findings.push({
        code: 'bing-crawl-errors',
        severity: 'review' as const,
        url: siteUrl,
        observation: `Bing's latest crawl day (${latest.date}) reported 4xx responses (${latest.code4xx ?? 'unknown'}) and 5xx responses (${latest.code5xx ?? 'unknown'}).`,
        verify:
          'Open Bing Webmaster Tools crawl information and request the affected URLs to confirm the current status.',
      })
    const result = report(
      'bing.overview',
      {
        siteUrl,
        totals: {
          clicks: daily.length ? totals.clicks : null,
          impressions: daily.length ? totals.impressions : null,
          ctr: totals.impressions
            ? round(ratio(totals.clicks, totals.impressions), 4)
            : null,
          days: daily.length,
        },
        failures,
        daily,
        topQueries: topQueries.slice(0, maxRows),
        topPages: topPages.slice(0, maxRows),
        crawl: crawlDaily,
        crawlIssues: crawlIssues.slice(0, maxRows),
      },
      reasons,
      findings,
    )
    if (
      !daily.length &&
      !topQueries.length &&
      !crawlDaily.length &&
      !topPages.length &&
      !crawlIssues.length
    ) {
      result.coverage.status = 'unavailable'
      result.coverage.reasons.push(
        'Bing returned no data. The site may be unverified, new, or have no Bing traffic yet; this is not proof of zero traffic.',
      )
    }
    return result
  },
})
