import { z } from 'zod'
import { inspectSitemap } from '../crawl.js'
import { searchConsoleSitemaps } from '../google.js'
import { type Finding, GwgError, report } from '../model.js'
import { finding } from './search-lib.js'
import { define, site } from './shared.js'

/*
 * Submitted sitemaps as Search Console records them (Sitemaps API), with
 * optional live fetches of each sitemap to count the URLs it lists today.
 */

const DAY = 86_400_000

export const reports = [
  define({
    id: 'search.sitemaps',
    category: 'index',
    requires: ['google-search-console'],
    description:
      'Every sitemap submitted in Search Console: when it was last submitted and downloaded, whether it is pending or an index, warnings, errors, and submitted URL counts by type. Optionally fetches each sitemap to count the URLs it lists today. Data from the Search Console Sitemaps API.',
    schema: z.strictObject({
      site,
      fetchSitemaps: z
        .boolean()
        .optional()
        .describe(
          'Also fetch each sitemap and count the entries it lists now (default false)',
        ),
      maxSitemaps: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Sitemaps to fetch when fetchSitemaps is on (default 20)'),
      staleDays: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe(
          'Days since Google last downloaded a sitemap before it counts as stale (default 30)',
        ),
    }),
    run: async (input, ctx) => {
      const reasons = [
        'The Sitemaps API no longer returns indexed counts, only submitted counts; use the Page indexing report or URL Inspection for index status.',
        'Counts, warnings and errors are as Google recorded them at its last download of each sitemap.',
      ]
      const now = (ctx.now ?? new Date()).getTime()
      const staleDays = input.staleDays ?? 30
      const list = await searchConsoleSitemaps(input.site, ctx.google)
      const findings: Finding[] = []
      const fetchLimit = input.fetchSitemaps ? (input.maxSitemaps ?? 20) : 0
      if (input.fetchSitemaps && list.length > fetchLimit)
        reasons.push(
          `Only the first ${fetchLimit} of ${list.length} sitemaps were fetched.`,
        )
      if (input.fetchSitemaps)
        reasons.push(
          'Live counts are the entries each sitemap lists now; listed URLs were not fetched, and child sitemaps of an index are counted, not opened.',
        )
      const sitemaps = await Promise.all(
        list.map(async (s, i) => {
          const submitted = s.contents.reduce((n, c) => n + c.submitted, 0)
          const downloaded = s.lastDownloaded
            ? Date.parse(s.lastDownloaded)
            : Number.NaN
          const daysSinceDownload = Number.isFinite(downloaded)
            ? Math.floor((now - downloaded) / DAY)
            : null
          let live: {
            status: 'ok' | 'error'
            type?: string
            entries?: number
            difference?: number | null
            message?: string
          } | null = null
          if (i < fetchLimit) {
            try {
              const r = await inspectSitemap({
                url: s.path,
                ...ctx.network,
                maxUrls: 10000,
              })
              live = {
                status: 'ok',
                type: r.data.type,
                entries: r.data.total,
                difference: s.isSitemapsIndex ? null : r.data.total - submitted,
              }
            } catch (error) {
              live = {
                status: 'error',
                message:
                  error instanceof GwgError
                    ? error.message
                    : 'The sitemap could not be fetched.',
              }
            }
          }
          if (s.errors > 0)
            findings.push(
              finding(
                'sitemap-errors',
                s.path,
                `Search Console reports ${s.errors} error${s.errors === 1 ? '' : 's'} for this sitemap${s.warnings ? ` and ${s.warnings} warning${s.warnings === 1 ? '' : 's'}` : ''}.`,
                'Open Search Console > Sitemaps, select this sitemap to see the error details, fix the file (XML format, URL host, size or encoding), then resubmit it.',
                'error',
              ),
            )
          if (s.isPending)
            findings.push(
              finding(
                'sitemap-pending',
                s.path,
                `Google has not finished processing this sitemap (submitted ${s.lastSubmitted ?? 'at an unknown time'}).`,
                'Open Search Console > Sitemaps and check the status again in a few days; if it stays pending, fetch the sitemap URL yourself to confirm it returns HTTP 200 with valid XML.',
              ),
            )
          else if (daysSinceDownload === null || daysSinceDownload >= staleDays)
            findings.push(
              finding(
                'sitemap-stale',
                s.path,
                daysSinceDownload === null
                  ? 'Search Console shows no download date for this sitemap.'
                  : `Google last downloaded this sitemap ${daysSinceDownload} days ago (${s.lastDownloaded}).`,
                'Fetch the sitemap URL to confirm it returns HTTP 200 and is referenced in robots.txt, check it still lists current URLs with fresh lastmod dates, then resubmit it in Search Console > Sitemaps.',
              ),
            )
          return { ...s, submitted, daysSinceDownload, live }
        }),
      )
      if (sitemaps.some((s) => s.isSitemapsIndex))
        reasons.push(
          'A sitemap index reports the URLs of its child sitemaps; when children are also submitted on their own, the submitted total counts them twice.',
        )
      const r = report(
        'search.sitemaps',
        {
          site: input.site,
          sitemaps,
          totals: {
            sitemaps: sitemaps.length,
            submittedUrls: sitemaps.reduce((n, s) => n + s.submitted, 0),
            withErrors: sitemaps.filter((s) => s.errors > 0).length,
            withWarnings: sitemaps.filter((s) => s.warnings > 0).length,
            pending: sitemaps.filter((s) => s.isPending).length,
          },
        },
        reasons,
        findings,
      )
      if (!sitemaps.length) {
        r.coverage.status = 'unavailable'
        r.coverage.reasons.push(
          'No sitemaps are submitted for this property in Search Console. Submit one under Sitemaps, or check the site.sitemap report for the file itself.',
        )
      }
      return r
    },
  }),
]
