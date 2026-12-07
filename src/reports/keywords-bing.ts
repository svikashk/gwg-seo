import { z } from 'zod'
import { report } from '../model.js'
import { bingDate, bingMethod } from '../providers/bing.js'
import { num, str } from '../providers/dataforseo.js'
import { define, ratio, round } from './shared.js'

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
    const p = { siteUrl }
    const [traffic, queries, pages, crawl, issues] = await Promise.all([
      bingMethod('GetRankAndTrafficStats', p, context),
      bingMethod('GetQueryStats', p, context),
      bingMethod('GetPageStats', p, context),
      bingMethod('GetCrawlStats', p, context),
      bingMethod('GetCrawlIssues', p, context),
    ])
    const daily = traffic
      .map((r) => ({
        date: bingDate(r.Date),
        clicks: num(r.Clicks) ?? 0,
        impressions: num(r.Impressions) ?? 0,
      }))
      .sort((a, b) => a.date.localeCompare(b.date))
    const totals = daily.reduce(
      (t, r) => ({
        clicks: t.clicks + r.clicks,
        impressions: t.impressions + r.impressions,
      }),
      { clicks: 0, impressions: 0 },
    )
    // Query/page stats are weekly buckets; aggregate per key across them.
    const aggregate = (rows: Record<string, unknown>[]) => {
      const map = new Map<
        string,
        { clicks: number; impressions: number; pos: number }
      >()
      for (const r of rows) {
        const key = str(r.Query, 2048)
        if (!key) continue
        const m = map.get(key) ?? { clicks: 0, impressions: 0, pos: 0 }
        const imp = num(r.Impressions) ?? 0
        m.clicks += num(r.Clicks) ?? 0
        m.impressions += imp
        m.pos += (num(r.AvgImpressionPosition) ?? 0) * imp
        map.set(key, m)
      }
      return [...map]
        .map(([key, m]) => ({
          key,
          clicks: m.clicks,
          impressions: m.impressions,
          ctr: round(ratio(m.clicks, m.impressions), 4),
          avgImpressionPosition: m.impressions
            ? round(m.pos / m.impressions, 1)
            : null,
        }))
        .sort(
          (a, b) =>
            b.clicks - a.clicks ||
            b.impressions - a.impressions ||
            a.key.localeCompare(b.key),
        )
    }
    const topQueries = aggregate(queries)
    const topPages = aggregate(pages)
    const crawlDaily = crawl
      .map((r) => ({
        date: bingDate(r.Date),
        crawledPages: num(r.CrawledPages) ?? 0,
        crawlErrors: num(r.CrawlErrors) ?? 0,
        inIndex: num(r.InIndex) ?? 0,
        inLinks: num(r.InLinks) ?? 0,
        code2xx: num(r.Code2xx) ?? 0,
        code301: num(r.Code301) ?? 0,
        code302: num(r.Code302) ?? 0,
        code4xx: num(r.Code4xx) ?? 0,
        code5xx: num(r.Code5xx) ?? 0,
        blockedByRobotsTxt: num(r.BlockedByRobotsTxt) ?? 0,
        dnsFailures: num(r.DnsFailures) ?? 0,
        connectionTimeout: num(r.ConnectionTimeout) ?? 0,
      }))
      .sort((a, b) => a.date.localeCompare(b.date))
    const crawlIssues = issues
      .map((r) => ({
        url: str(r.Url),
        httpCode: num(r.HttpCode),
        issues: num(r.Issues),
        inLinks: num(r.InLinks) ?? 0,
      }))
      .sort((a, b) => b.inLinks - a.inLinks || a.url.localeCompare(b.url))
    const reasons = [
      'Bing data only; it does not represent Google or other search engines.',
      'Bing query and page stats are reported in weekly buckets over roughly the last six months and were summed per key.',
      'Bing can delay or sample statistics for low-traffic sites.',
    ]
    for (const [name, list] of [
      ['queries', topQueries],
      ['pages', topPages],
      ['crawl issues', crawlIssues],
    ] as const)
      if (list.length > maxRows)
        reasons.push(`Kept ${maxRows} of ${list.length} ${name}.`)
    const latest = crawlDaily.at(-1)
    const findings = []
    if (latest && latest.code5xx + latest.code4xx > 0)
      findings.push({
        code: 'bing-crawl-errors',
        severity: 'review' as const,
        url: siteUrl,
        observation: `Bing's latest crawl day (${latest.date}) recorded ${latest.code4xx} 4xx and ${latest.code5xx} 5xx responses.`,
        verify:
          'Open Bing Webmaster Tools crawl information and request the affected URLs to confirm the current status.',
      })
    const result = report(
      'bing.overview',
      {
        siteUrl,
        totals: {
          ...totals,
          ctr: round(ratio(totals.clicks, totals.impressions), 4),
          days: daily.length,
        },
        daily,
        topQueries: topQueries.slice(0, maxRows),
        topPages: topPages.slice(0, maxRows),
        crawl: crawlDaily,
        crawlIssues: crawlIssues.slice(0, maxRows),
      },
      reasons,
      findings,
    )
    if (!daily.length && !topQueries.length && !crawlDaily.length) {
      result.coverage.status = 'unavailable'
      result.coverage.reasons.push(
        'Bing returned no data. The site may be unverified, new, or have no Bing traffic yet; this is not proof of zero traffic.',
      )
    }
    return result
  },
})
