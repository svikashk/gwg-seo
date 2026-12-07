import { z } from 'zod'
import { renderCompare } from './deep-render-compare.js'
import { aiBotCoverage } from './deep-render-coverage.js'
import { define, type ReportDefinition, url } from './shared.js'

export const reports: ReportDefinition[] = [
  define({
    id: 'site.render-compare',
    category: 'site',
    requires: ['web'],
    description:
      'Compare raw HTML with the browser-rendered DOM (optional Playwright): title, description, canonical, robots, H1, word count, internal links and JSON-LD. Flags content and links that only exist after JavaScript runs.',
    schema: z.strictObject({
      url,
      urls: z
        .array(url)
        .min(1)
        .max(25)
        .optional()
        .describe(
          'Pages to compare; defaults to the start URL plus links from it',
        ),
      maxPages: z.number().int().min(1).max(25).optional(),
      timeoutMs: z.number().int().min(5000).max(60000).optional(),
    }),
    run: renderCompare,
  }),
  define({
    id: 'site.ai-bot-coverage',
    category: 'site',
    requires: ['local-file', 'web'],
    description:
      'From a local access log and the site sitemap: which pages each AI crawler actually fetched, pages no AI crawler fetched, recency, error statuses served to AI bots, and fetches of robots-disallowed paths. Optional IP verification.',
    schema: z.strictObject({
      file: z.string().min(1).max(4096),
      url,
      maxBytes: z.number().int().min(1000).max(1_000_000_000).optional(),
      verify: z
        .boolean()
        .optional()
        .describe(
          'Count only requests verified by published IP ranges or reverse DNS',
        ),
      maxPages: z.number().int().min(1).max(2000).optional(),
    }),
    run: aiBotCoverage,
  }),
]
