import { z } from 'zod'
import { GwgError, report, webUrl } from '../model.js'
import { bingValue } from '../providers/bing.js'
import { num } from '../providers/dataforseo.js'
import {
  BING_RESPONSE,
  bingBucket,
  bingDay,
  malformed,
} from './bing-analysis.js'
import { daysBetween, define, isoDay, ratio, round } from './shared.js'

// Keep the raw response size separate from usable observations, aggregated
// keys and the number of displayed rows. A failed call has no known row count.
type Row = Record<string, unknown>
type Series = {
  method: string
  rows: Row[]
  received: number | null
  failure?: 'invalid' | 'failed'
  used: number
  dates: Set<string>
  undatedRows: number
  latestReportedDate: string | null
}
function series(
  method: string,
  result: PromiseSettledResult<unknown> | undefined,
): Series {
  const value = result?.status === 'fulfilled' ? result.value : null
  const rows = Array.isArray(value)
    ? value.filter(
        (r): r is Row =>
          r !== null && typeof r === 'object' && !Array.isArray(r),
      )
    : []
  let failure: Series['failure']
  if (result?.status === 'rejected') {
    failure =
      result.reason instanceof GwgError && result.reason.code === BING_RESPONSE
        ? 'invalid'
        : 'failed'
  } else if (
    value !== null &&
    (!Array.isArray(value) || (value.length > 0 && !rows.length))
  )
    failure = 'invalid'
  return {
    method,
    rows,
    received: Array.isArray(value) ? value.length : null,
    failure,
    used: 0,
    dates: new Set(),
    undatedRows: 0,
    latestReportedDate: null,
  }
}

function span(input: Series, daily: boolean) {
  const dates = [...input.dates].sort()
  const firstDate = dates[0] ?? null,
    lastDate = dates.at(-1) ?? null
  return {
    firstDate,
    lastDate,
    dates: dates.length,
    undatedRows: input.undatedRows,
    latestReportedDate: input.latestReportedDate,
    missingDays:
      daily && firstDate && lastDate
        ? daysBetween(firstDate, lastDate) - dates.length
        : null,
  }
}

function section(input: Series, total: number, limit: number, gap = false) {
  const { received, used } = input
  const shown = Math.min(total, limit)
  let status: string
  if (input.failure) status = input.failure
  else if (received === null) status = 'missing'
  else if (!received) status = 'empty'
  else if (!used) status = 'invalid'
  else if (received !== used || input.undatedRows || total > shown || gap)
    status = 'partial'
  else status = 'observed'
  return { status, received, used, shown }
}
function accept(input: Series, date: string | null) {
  input.used++
  if (date) input.dates.add(date)
  else input.undatedRows++
}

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
    ] as const
    const responses = await Promise.allSettled(
      methods.map((m) => bingValue(m, p, context)),
    )
    const get = (method: (typeof methods)[number]) =>
      series(method, responses[methods.indexOf(method)])
    const traffic = get('GetRankAndTrafficStats'),
      queries = get('GetQueryStats'),
      pages = get('GetPageStats'),
      crawl = get('GetCrawlStats'),
      issues = get('GetCrawlIssues')
    const inputs = [traffic, queries, pages, crawl, issues]
    const failures = inputs
      .filter((input) => input.failure)
      .map((input) => input.method)
    if (failures.length === methods.length) {
      if (responses[0]?.status === 'rejected') throw responses[0].reason
      throw malformed(traffic.method, 'expected a list of objects')
    }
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
    let ambiguous = 0
    // Withhold both conflicting observations. Choosing a winner by order
    // could double traffic or raise a crawl alert on an ambiguous date.
    const buckets = (input: Series, weekly = false) => {
      const seen = new Map<string, number>()
      const batches = input.rows.map((r) => {
        const day = bingDay(r.Date)
        if (!day || day > today) {
          if (weekly && r.Date == null) {
            return { r, key: null }
          }
          return null
        }
        if (!input.latestReportedDate || input.latestReportedDate < day)
          input.latestReportedDate = day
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
          return []
        }
        accept(traffic, date)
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
    const clickTotal =
      daily.length && Number.isSafeInteger(totals.clicks) ? totals.clicks : null
    const impressionTotal =
      daily.length && Number.isSafeInteger(totals.impressions)
        ? totals.impressions
        : null
    const overflow =
      daily.length > 0 && (clickTotal === null || impressionTotal === null)
    // Query/page stats are weekly buckets; aggregate per key across them.
    const aggregate = (input: Series, pages = false) => {
      const map = new Map<string, Record<string, unknown>[]>()
      for (const r of buckets(input, true)) {
        const key = typeof r.Query === 'string' ? r.Query.trim() : ''
        if (
          !key ||
          key.length > 2048 ||
          (pages && !address(key)) ||
          count(r.Clicks) === null ||
          count(r.Impressions) === null
        ) {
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
        .flatMap(([key, group]) => {
          const m = bingBucket(group, key, 'Bing overview')
          if (
            !Number.isSafeInteger(m.clicks) ||
            !Number.isSafeInteger(m.impressions)
          )
            return []
          for (const row of group) accept(input, bingDay(row.Date))
          if (!Number.isFinite(m.avgImpressionPosition))
            m.avgImpressionPosition = null
          return [
            {
              ...m,
              ctr: m.impressions
                ? round(ratio(m.clicks, m.impressions), 4)
                : null,
            },
          ]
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
        ) {
          accept(crawl, r.date)
          return true
        }
        return false
      })
      .sort((a, b) => a.date.localeCompare(b.date))
    const crawlIssues = issues.rows
      .map((r) => ({
        url: address(r.Url),
        httpCode: count(r.HttpCode) || null,
        issues: count(r.Issues),
        inLinks: count(r.InLinks),
      }))
      .filter((r) => {
        if (
          r.url &&
          (r.httpCode === null || (r.httpCode >= 100 && r.httpCode <= 599)) &&
          (r.issues !== null || r.httpCode !== null)
        ) {
          issues.used++
          return true
        }
        return false
      })
      .sort(
        (a, b) =>
          (b.inLinks ?? -1) - (a.inLinks ?? -1) || a.url.localeCompare(b.url),
      )
    const window = {
      traffic: span(traffic, true),
      queries: span(queries, false),
      pages: span(pages, false),
      crawl: span(crawl, true),
    }
    const skipped =
      inputs.reduce(
        (sum, input) => sum + (input.received ?? 0) - input.used,
        0,
      ) - ambiguous
    const missingStatuses = crawlDaily.filter(
      (r) => r.code4xx === null || r.code5xx === null,
    ).length
    const positionMissing = (rows: typeof topQueries) =>
      rows.some((row) => row.impressions && row.avgImpressionPosition === null)
    const evidenceCoverage = {
      GetRankAndTrafficStats: section(
        traffic,
        daily.length,
        daily.length,
        !!window.traffic.missingDays || overflow,
      ),
      GetQueryStats: section(
        queries,
        topQueries.length,
        maxRows,
        positionMissing(topQueries),
      ),
      GetPageStats: section(
        pages,
        topPages.length,
        maxRows,
        positionMissing(topPages),
      ),
      GetCrawlStats: section(
        crawl,
        crawlDaily.length,
        crawlDaily.length,
        !!window.crawl.missingDays || missingStatuses > 0,
      ),
      GetCrawlIssues: section(issues, crawlIssues.length, maxRows),
    }
    const notes = [
      'Bing can delay or sample results. Observed means the usable response for this method, not total site coverage.',
      'Missing crawl metrics remain unknown. A reported index count does not establish whether a particular page is included.',
      'Weekly query and page totals cover their own returned buckets. Keep them separate from daily site totals.',
      'Each window describes accepted dates before display limits. Missing days count gaps between the first and last usable daily dates only. No edge dates were assumed.',
    ]
    const reasons: string[] = []
    const undated = window.queries.undatedRows + window.pages.undatedRows
    for (const [name, entry] of Object.entries(evidenceCoverage)) {
      if (entry.status === 'empty')
        reasons.push(
          `${name} returned an empty list. No measurements were supplied.`,
        )
      if (entry.status === 'missing')
        reasons.push(
          `${name} returned a null payload. Verify property access and retry.`,
        )
      if (entry.status === 'invalid' && !failures.includes(name))
        reasons.push(
          `${name} returned no usable rows. Check the response fields and dates.`,
        )
    }
    for (const key of ['traffic', 'crawl'] as const) {
      const w = window[key]
      if (w.missingDays)
        reasons.push(
          `Missing ${w.missingDays} daily ${key} observation(s) between ${w.firstDate} and ${w.lastDate}. Totals exclude those days.`,
        )
    }
    if (missingStatuses)
      reasons.push(
        `Unknown 4xx or 5xx counts on ${missingStatuses} crawl day(s). Do not assume zero errors.`,
      )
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
    if (overflow)
      reasons.push(
        'A daily sum exceeded the safe integer range. The affected total and CTR are unknown. Read individual dates instead.',
      )
    if (!daily.length)
      reasons.push('No daily traffic observations. Traffic totals are unknown.')
    if (positionMissing(topQueries) || positionMissing(topPages))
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
    const recent = latest && latest.date === window.crawl.latestReportedDate
    if (latest && !recent)
      reasons.push(
        `The newest reported crawl day (${window.crawl.latestReportedDate}) was unusable. Review earlier errors separately. No current alert was issued.`,
      )
    const findings = []
    if (recent && ((latest.code5xx ?? 0) > 0 || (latest.code4xx ?? 0) > 0))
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
          clicks: clickTotal,
          impressions: impressionTotal,
          ctr:
            impressionTotal && clickTotal !== null
              ? round(ratio(clickTotal, impressionTotal), 4)
              : null,
          days: daily.length,
        },
        failures,
        evidenceCoverage,
        window,
        daily,
        topQueries: topQueries.slice(0, maxRows),
        topPages: topPages.slice(0, maxRows),
        crawl: crawlDaily,
        crawlIssues: crawlIssues.slice(0, maxRows),
      },
      reasons,
      findings,
      notes,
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
        'No usable Bing data. Check the response for each method and verify site access before interpreting traffic.',
      )
    }
    return result
  },
})
