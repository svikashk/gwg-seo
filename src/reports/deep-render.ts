import { z } from 'zod'
import { largeId } from './crawl-large.js'
import { renderCompare } from './deep-render-compare.js'
import { aiBotCoverage } from './deep-render-coverage.js'
import { define, type ReportDefinition, url } from './shared.js'

export const reports: ReportDefinition[] = [
  define({
    id: 'site.render-compare',
    category: 'site',
    requires: ['web'],
    description:
      'Compare raw HTML with the browser-rendered DOM (optional Playwright): title, description, canonical, robots, H1, word count, internal links and JSON-LD. Preview a saved crawl by URL template offline before confirming fresh comparisons.',
    schema: z.strictObject({
      url,
      crawlId: largeId
        .optional()
        .describe(
          'Preview a completed site.crawl-large sample offline. Supply its exact start URL and omit urls.',
        ),
      templateOffset: z
        .number()
        .int()
        .min(0)
        .max(999999)
        .optional()
        .describe(
          'For another offline batch, pass nextTemplateOffset from the previous preview with the same crawlId.',
        ),
      confirmSample: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional()
        .describe(
          'Only after reviewing the URLs, repeat the preview inputs with data.sample.digest to fetch and render them.',
        ),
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
    id: 'site.ai-bot-fetches',
    category: 'site',
    requires: ['local-file', 'web'],
    description:
      'Compare exact sitemap addresses with logged GET 200 responses. Separate claimed and verified AI traffic, unsuccessful requests, dates and restrictions under current robots rules. Optional IP verification.',
    schema: z.strictObject({
      file: z.string().min(1).max(4096),
      url,
      readFrom: z
        .enum(['start', 'end'])
        .optional()
        .describe(
          'Read the first or last complete records inside maxBytes. Default start. CloudFront TSV requires its Fields header in the selected window.',
        ),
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
