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
const DISPLAY_FILES = 1000
const DISPLAY_TYPES = 20

// Counts are measured independently. Preserve an observed zero and keep a
// missing or unsafe value unknown, including in comparisons to today's XML.
function sumCounts(values: (number | null)[]) {
  if (!values.length) return null
  let total = 0
  for (const n of values) {
    if (n === null || !Number.isSafeInteger(total + n)) return null
    total += n
  }
  return total
}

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
      const reasons: string[] = []
      const notes = [
        'The Sitemaps API no longer returns indexed counts, only submitted counts; use the Page indexing report or URL Inspection for index status.',
        'Counts, warnings and errors are as Google recorded them at its last download of each sitemap.',
      ]
      const now = (ctx.now ?? new Date()).getTime()
      const staleDays = input.staleDays ?? 30
      const list = await searchConsoleSitemaps(input.site, ctx.google)
      const findings: Finding[] = []
      const totalsByFile = list.map((s) =>
        sumCounts(s.contents.map((c) => c.submitted)),
      )
      const known = totalsByFile.filter((n): n is number => n !== null)
      const submittedUrls = sumCounts(known)
      const unknownCounts = {
        submitted: list.length - known.length,
        errors: list.filter((s) => s.errors === null).length,
        warnings: list.filter((s) => s.warnings === null).length,
      }
      if (
        unknownCounts.submitted ||
        unknownCounts.errors ||
        unknownCounts.warnings
      )
        reasons.push(
          `Missing or invalid counts for ${unknownCounts.submitted} submissions, ${unknownCounts.errors} error fields and ${unknownCounts.warnings} warning fields. Totals summarize known values only. Check unknownCounts before comparing them.`,
        )
      if (known.length && submittedUrls === null)
        reasons.push(
          'Submitted counts exceed the safe integer range. Their total is unknown.',
        )
      const visible = list.slice(0, DISPLAY_FILES)
      const hiddenSitemaps = list.length - visible.length
      const hiddenContentRows = visible.reduce(
        (n, s) => n + Math.max(0, s.contents.length - DISPLAY_TYPES),
        0,
      )
      if (hiddenSitemaps)
        reasons.push(
          `Details and findings cover the first ${visible.length} of ${list.length} submitted sitemaps. Totals use all returned records. Use searchConsoleSitemaps for the full list.`,
        )
      if (hiddenContentRows)
        reasons.push(
          `The per-file content tables omit ${hiddenContentRows} rows beyond the ${DISPLAY_TYPES}-type display limit. Submitted counts use all reported types.`,
        )
      notes.push(
        'Submitted counts sum reported content types. They can include overlapping records and do not measure unique indexed pages.',
      )
      const fetchLimit = input.fetchSitemaps ? (input.maxSitemaps ?? 20) : 0
      if (input.fetchSitemaps && list.length > fetchLimit)
        reasons.push(
          `Only the first ${fetchLimit} of ${list.length} sitemaps were fetched.`,
        )
      if (input.fetchSitemaps)
        notes.push(
          'Live counts are the entries each sitemap lists now; listed URLs were not fetched, and child sitemaps of an index are counted, not opened.',
        )
      const sitemaps = await Promise.all(
        visible.map(async (s, i) => {
          const submitted = totalsByFile[i] ?? null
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
            invalidLocations?: number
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
                ...(r.data.invalidLocations
                  ? { invalidLocations: r.data.invalidLocations }
                  : {}),
                difference:
                  r.data.invalidLocations > 0 ||
                  s.isSitemapsIndex ||
                  r.data.type === 'sitemapindex' ||
                  submitted === null
                    ? null
                    : r.data.total - submitted,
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
          if (s.errors !== null && s.errors > 0)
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
          return {
            ...s,
            contents: s.contents.slice(0, DISPLAY_TYPES),
            submitted,
            daysSinceDownload,
            live,
          }
        }),
      )
      if (sitemaps.some((s) => s.live?.invalidLocations))
        reasons.push(
          'Some live sitemaps contained invalid locations. Their entry counts include these locations, so the difference is withheld.',
        )
      if (sitemaps.some((s) => s.live?.status === 'error'))
        reasons.push(
          'Some live sitemap reads failed. These files have no observed live count or difference.',
        )
      if (list.some((s) => s.isSitemapsIndex))
        notes.push(
          'A sitemap index reports the URLs of its child sitemaps; when children are also submitted on their own, the submitted total counts them twice.',
        )
      const r = report(
        'search.sitemaps',
        {
          site: input.site,
          sitemaps,
          hiddenSitemaps,
          hiddenContentRows,
          unknownCounts,
          totals: {
            sitemaps: list.length,
            submittedUrls,
            withErrors:
              unknownCounts.errors === list.length
                ? null
                : list.filter((s) => s.errors !== null && s.errors > 0).length,
            withWarnings:
              unknownCounts.warnings === list.length
                ? null
                : list.filter((s) => s.warnings !== null && s.warnings > 0)
                    .length,
            pending: list.filter((s) => s.isPending).length,
          },
        },
        reasons,
        findings,
        notes,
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
