import { z } from 'zod'
import {
  auditPage,
  crawlSite,
  inspectRobots,
  inspectSitemap,
} from '../crawl.js'
import {
  analytics,
  googleSites,
  searchConsole,
  searchOpportunities,
} from '../google.js'
import { day, define, url } from './shared.js'

const siteInput = z.strictObject({ url })
export const searchInput = z.strictObject({
  site: z.string().min(1).max(4096),
  startDate: day,
  endDate: day,
  dimensions: z
    .array(z.enum(['query', 'page', 'date', 'country', 'device']))
    .min(1)
    .max(5)
    .optional(),
  maxRows: z.number().int().min(1).max(10000).optional(),
  searchType: z.enum(['web', 'image', 'video', 'news']).optional(),
})

export const reports = [
  define({
    id: 'page.audit',
    category: 'site',
    requires: ['web'],
    description:
      'Inspect fetched HTML for titles, headings, canonicals, directives, links, images, and JSON-LD. Does not render JavaScript.',
    schema: siteInput,
    run: (input, ctx) => auditPage({ ...input, ...ctx.network }),
  }),
  define({
    id: 'site.crawl',
    category: 'site',
    requires: ['web'],
    description:
      'Crawl same-origin HTML links under page, depth, robots, request, and byte limits. Optionally seeds from sitemaps declared in robots.txt. Includes duplicate-title observations.',
    schema: siteInput.extend({
      maxPages: z.number().int().min(1).max(500).optional(),
      maxDepth: z.number().int().min(0).max(10).optional(),
      seedSitemaps: z
        .boolean()
        .optional()
        .describe('Also queue URLs from sitemaps declared in robots.txt'),
    }),
    run: (input, ctx) => crawlSite({ ...input, ...ctx.network }),
  }),
  define({
    id: 'site.robots',
    category: 'site',
    requires: ['web'],
    description:
      'Evaluate a URL against robots.txt for GWG-SEO and list declared sitemaps.',
    schema: siteInput,
    run: (input, ctx) => inspectRobots({ ...input, ...ctx.network }),
  }),
  define({
    id: 'site.sitemap',
    category: 'site',
    requires: ['web'],
    description:
      'Parse a single XML sitemap or index with bounded entries. Does not fetch listed URLs.',
    schema: siteInput.extend({
      maxUrls: z.number().int().min(1).max(10000).optional(),
    }),
    run: (input, ctx) => inspectSitemap({ ...input, ...ctx.network }),
  }),
  define({
    id: 'google.sites',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'List Search Console properties accessible to the configured Google identity.',
    schema: z.strictObject({}),
    run: (_input, ctx) => googleSites(ctx.google),
  }),
  define({
    id: 'google.search',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Read bounded Search Console rows for explicit dates and dimensions.',
    schema: searchInput,
    run: (input, ctx) => searchConsole(input, ctx.google),
  }),
  define({
    id: 'google.analytics',
    category: 'search',
    requires: ['google-analytics'],
    description:
      'Read GA4 organic-search landing pages with sessions, engaged sessions, and key events.',
    schema: z.strictObject({
      property: z.string().regex(/^\d{1,20}$/),
      startDate: day,
      endDate: day,
      maxRows: z.number().int().min(1).max(10000).optional(),
    }),
    run: (input, ctx) => analytics(input, ctx.google),
  }),
  define({
    id: 'search.opportunities',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Prioritize Search Console rows with average positions 4-20 and a minimum impression threshold. No traffic forecasts.',
    schema: searchInput.extend({
      minImpressions: z.number().int().min(1).max(1000000000).optional(),
    }),
    run: async ({ minImpressions, ...input }, ctx) =>
      searchOpportunities(
        await searchConsole(input, ctx.google),
        minImpressions,
      ),
  }),
]
