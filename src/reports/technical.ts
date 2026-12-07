import { z } from 'zod'
import { crawlSite } from '../crawl.js'
import { GwgError, type Report, report, webUrl } from '../model.js'
import { define, type RunContext, url } from './shared.js'
import {
  type CrawlRecord,
  crawlRecord,
  diffCrawls,
  diffFindings,
  loadCrawl,
  recordIds,
  saveRecord,
} from './technical-crawl.js'
import {
  coveragePlan,
  indexInspect,
  indexWatch,
  setupCheck,
} from './technical-index.js'
import { explainIssue } from './technical-issues.js'
import {
  internalLinks,
  linkCheck,
  linkRecovery,
  redirectTrace,
} from './technical-links.js'
import {
  auditUrls,
  crawlerRules,
  performance,
  pseoAudit,
  serverLogs,
} from './technical-site.js'

const crawlOptions = {
  url,
  maxPages: z.number().int().min(1).max(500).optional(),
  maxDepth: z.number().int().min(0).max(10).optional(),
  seedSitemaps: z
    .boolean()
    .optional()
    .describe('Also queue URLs from sitemaps declared in robots.txt'),
}
const crawlInput = z.strictObject(crawlOptions)
type CrawlInput = z.infer<typeof crawlInput>
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const indexInput = z.strictObject({
  site: z.string().min(1).max(4096).describe('Search Console property'),
  urls: z.array(url).max(100).optional(),
  sitemap: url.optional().describe('Inspect page URLs listed in this sitemap'),
  maxUrls: z.number().int().min(1).max(100).optional(),
})
const snapshotId = z.string().regex(/^crawl-[a-f0-9]{12}-\d+-[a-z0-9]+$/)

async function crawlAndRecord(input: CrawlInput, ctx: RunContext) {
  const crawl = await crawlSite({ ...input, ...ctx.network })
  return { crawl, record: crawlRecord(crawl) }
}
const summary = (r: CrawlRecord) => ({
  start: r.start,
  generatedAt: r.generatedAt,
  pages: r.pages.length,
  failures: r.failures.length,
  findings: r.findings.length,
  coverage: r.coverage.status,
})

async function crawlSnapshot(
  input: CrawlInput,
  ctx: RunContext,
): Promise<Report> {
  const { crawl, record } = await crawlAndRecord(input, ctx)
  const id = record.pages.length
    ? await saveRecord(ctx, 'crawl', record.start, record)
    : null
  const result = report(
    'site.crawl-snapshot',
    { savedAs: id, ...summary(record) },
    id
      ? crawl.coverage.reasons
      : [
          ...crawl.coverage.reasons,
          'Nothing was crawled, so no snapshot was saved.',
        ],
    crawl.findings,
  )
  result.coverage.status = crawl.coverage.status
  return result
}

async function technicalWatch(
  input: CrawlInput,
  ctx: RunContext,
): Promise<Report> {
  const { crawl, record } = await crawlAndRecord(input, ctx)
  const previousId = (await recordIds(ctx, 'crawl', record.start))[0]
  const reasons = [...crawl.coverage.reasons]
  let diff: ReturnType<typeof diffCrawls> | null = null
  if (previousId) diff = diffCrawls(await loadCrawl(ctx, previousId), record)
  else
    reasons.push(
      'No previous crawl for this start URL; this run is the baseline.',
    )
  const id = record.pages.length
    ? await saveRecord(ctx, 'crawl', record.start, record)
    : null
  const result = report(
    'site.technical-watch',
    {
      savedAs: id,
      previous: previousId ?? null,
      current: summary(record),
      diff,
    },
    reasons,
    diff
      ? [
          ...diffFindings(diff),
          ...crawl.findings.filter((f) => f.severity === 'error'),
        ]
      : crawl.findings,
  )
  if (!record.pages.length) result.coverage.status = 'unavailable'
  return result
}

export const reports = [
  define({
    id: 'site.audit-urls',
    category: 'site',
    requires: ['web'],
    description:
      'Audit a list of up to 100 URLs (titles, canonicals, directives, headings, images, JSON-LD) with robots and per-host pacing. Fetched HTML only.',
    schema: z.strictObject({ urls: z.array(url).min(1).max(100) }),
    run: auditUrls,
  }),
  define({
    id: 'site.internal-links',
    category: 'site',
    requires: ['web'],
    description:
      'Map the internal link graph: inlinks per page, click depth, orphan sitemap URLs, dead ends, and anchor text summary.',
    schema: crawlInput,
    run: internalLinks,
  }),
  define({
    id: 'site.link-check',
    category: 'site',
    requires: ['web'],
    description:
      'Verify every internal and external link and image target found in a crawl. Separates broken (404/410) from redirected, erroring, and blocked or unverifiable targets.',
    schema: z.strictObject({
      ...crawlOptions,
      maxPages: z.number().int().min(1).max(200).optional(),
      maxTargets: z.number().int().min(1).max(2000).optional(),
      includeExternal: z.boolean().optional(),
      includeImages: z.boolean().optional(),
    }),
    run: linkCheck,
  }),
  define({
    id: 'site.link-recovery',
    category: 'site',
    requires: ['web'],
    description:
      'Find broken internal URLs (from a crawl and, optionally, Search Console pages with impressions) and suggest redirect targets among live pages.',
    schema: z.strictObject({
      ...crawlOptions,
      maxPages: z.number().int().min(1).max(300).optional(),
      site: z
        .string()
        .min(1)
        .max(4096)
        .optional()
        .describe('Optional Search Console property'),
      startDate: day.optional(),
      endDate: day.optional(),
      maxSearchPages: z.number().int().min(1).max(500).optional(),
    }),
    run: linkRecovery,
  }),
  define({
    id: 'site.redirect-trace',
    category: 'site',
    requires: ['web'],
    description:
      'Trace redirect chains for URLs and their http/https, www/non-www, and trailing-slash variants. Flags loops, long chains, temporary redirects, and unconsolidated variants.',
    schema: z.strictObject({
      urls: z.array(url).min(1).max(20),
      variants: z.boolean().optional(),
      maxHops: z.number().int().min(1).max(20).optional(),
    }),
    run: redirectTrace,
  }),
  define({
    id: 'site.crawl-snapshot',
    category: 'site',
    requires: ['web', 'snapshots'],
    description:
      'Crawl a site and save a compact local snapshot for later comparison with site.crawl-diff.',
    schema: crawlInput,
    run: crawlSnapshot,
  }),
  define({
    id: 'site.crawl-history',
    category: 'site',
    requires: ['snapshots'],
    description: 'List saved crawl snapshots for a start URL, newest first.',
    schema: z.strictObject({
      url,
      limit: z.number().int().min(1).max(100).optional(),
    }),
    run: async (input, ctx) => {
      const start = webUrl(input.url)
      const ids = (await recordIds(ctx, 'crawl', start)).slice(
        0,
        input.limit ?? 20,
      )
      const crawls = []
      for (const id of ids)
        crawls.push({ id, ...summary(await loadCrawl(ctx, id)) })
      return report(
        'site.crawl-history',
        { start, crawls },
        crawls.length
          ? []
          : [
              'No saved crawls for this start URL. Run site.crawl-snapshot first.',
            ],
      )
    },
  }),
  define({
    id: 'site.crawl-diff',
    category: 'site',
    requires: ['snapshots'],
    description:
      'Compare two saved crawls: added/removed pages, status, title, canonical, and indexing changes, plus new and absent findings. Pass two IDs, or a url to compare its latest two.',
    schema: z.strictObject({
      before: snapshotId.optional(),
      after: snapshotId.optional(),
      url: url.optional(),
    }),
    run: async (input, ctx) => {
      let before = input.before,
        after = input.after
      if (!(before && after)) {
        if (!input.url)
          throw new GwgError(
            'INVALID_INPUT',
            'Provide before and after IDs, or a url.',
          )
        const ids = await recordIds(ctx, 'crawl', webUrl(input.url))
        if (ids.length < 2)
          throw new GwgError(
            'SNAPSHOT_MISSING',
            'Fewer than two saved crawls exist for this URL.',
          )
        after = ids[0]
        before = ids[1]
      }
      const a = await loadCrawl(ctx, before as string),
        b = await loadCrawl(ctx, after as string)
      if (a.start !== b.start)
        throw new GwgError(
          'SCOPE_MISMATCH',
          'Compare crawls with the same start URL.',
        )
      const diff = diffCrawls(a, b)
      const reasons: string[] = []
      if (a.coverage.status !== 'complete' || b.coverage.status !== 'complete')
        reasons.push(
          'At least one crawl was partial; differences may reflect coverage, not site changes.',
        )
      return report(
        'site.crawl-diff',
        { beforeId: before, afterId: after, ...diff },
        reasons,
        diffFindings(diff),
      )
    },
  }),
  define({
    id: 'site.affected-urls',
    category: 'site',
    requires: ['web', 'snapshots'],
    description:
      'List the exact URLs behind one finding code, from a saved crawl snapshot or a fresh crawl.',
    schema: z.strictObject({
      ...crawlOptions,
      code: z.string().min(1).max(80),
      snapshot: snapshotId.optional(),
      url: url.optional(),
    }),
    run: async (input, ctx) => {
      let findings: {
        code: string
        url: string
        observation: string
        severity: string
      }[]
      let source: string
      const reasons: string[] = []
      if (input.snapshot) {
        const r = await loadCrawl(ctx, input.snapshot)
        findings = r.findings
        source = input.snapshot
        if (r.coverage.status !== 'complete')
          reasons.push('The saved crawl was partial.')
      } else if (input.url) {
        const crawl = await crawlSite({
          url: input.url,
          maxPages: input.maxPages,
          maxDepth: input.maxDepth,
          seedSitemaps: input.seedSitemaps,
          ...ctx.network,
        })
        findings = crawl.findings
        source = 'fresh crawl'
        reasons.push(...crawl.coverage.reasons)
      } else throw new GwgError('INVALID_INPUT', 'Provide snapshot or url.')
      const urls = findings
        .filter((f) => f.code === input.code)
        .map((f) => ({
          url: f.url,
          severity: f.severity,
          observation: f.observation,
        }))
        .sort((a, b) => a.url.localeCompare(b.url))
      if (urls.length > 2000) reasons.push('URL list capped at 2000.')
      return report(
        'site.affected-urls',
        {
          code: input.code,
          source,
          total: urls.length,
          urls: urls.slice(0, 2000),
        },
        reasons,
      )
    },
  }),
  define({
    id: 'site.explain-issue',
    category: 'site',
    requires: [],
    description:
      'Explain a finding code: what it means, why it matters, how to verify it, and common false positives. Omit code to list all.',
    schema: z.strictObject({ code: z.string().min(1).max(80).optional() }),
    run: explainIssue,
  }),
  define({
    id: 'site.technical-watch',
    category: 'site',
    requires: ['web', 'snapshots'],
    description:
      'Crawl, compare with the latest saved crawl of the same start URL (status regressions, new noindex, canonical changes, new findings), and save the new crawl.',
    schema: crawlInput,
    run: technicalWatch,
  }),
  define({
    id: 'site.crawler-rules',
    category: 'site',
    requires: ['web'],
    description:
      'Evaluate robots.txt for major search and AI crawlers (Googlebot, Bingbot, GPTBot, OAI-SearchBot, ClaudeBot, PerplexityBot, Google-Extended, and more) across chosen paths.',
    schema: z.strictObject({
      url,
      paths: z.array(z.string().min(1).max(2048)).max(50).optional(),
    }),
    run: crawlerRules,
  }),
  define({
    id: 'site.server-logs',
    category: 'site',
    requires: ['local-file'],
    description:
      'Summarize a local common/combined access log by crawler family: hits, status codes, top paths, and crawl frequency. With verify, checks claimed crawlers against published IP ranges and reverse DNS and counts spoofed requests.',
    schema: z.strictObject({
      file: z.string().min(1).max(4096),
      maxBytes: z.number().int().min(1000).max(1_000_000_000).optional(),
      verify: z
        .boolean()
        .optional()
        .describe(
          'Verify crawler IPs (fetches vendor IP range files and does reverse DNS)',
        ),
    }),
    run: serverLogs,
  }),
  define({
    id: 'site.pseo-audit',
    category: 'site',
    requires: ['web'],
    description:
      'Audit programmatic (templated) pages: group by URL template, detect near-duplicate text, thin pages, duplicate descriptions, and missing canonicals.',
    schema: z.strictObject({
      ...crawlOptions,
      maxPages: z.number().int().min(1).max(200).optional(),
      minGroup: z.number().int().min(2).max(100).optional(),
      thinWords: z.number().int().min(1).max(5000).optional(),
    }),
    run: pseoAudit,
  }),
  define({
    id: 'site.performance',
    category: 'site',
    requires: ['pagespeed'],
    description:
      'PageSpeed Insights lab metrics and Chrome UX Report field Core Web Vitals for up to 5 URLs, mobile and desktop. Optional PAGESPEED_API_KEY.',
    schema: z.strictObject({
      urls: z.array(url).min(1).max(5),
      strategies: z
        .array(z.enum(['mobile', 'desktop']))
        .min(1)
        .max(2)
        .optional(),
    }),
    run: performance,
  }),
  define({
    id: 'index.inspect',
    category: 'index',
    requires: ['google-search-console'],
    description:
      'Google URL Inspection for up to 100 URLs (listed or from a sitemap): verdict, coverage state, canonicals, last crawl.',
    schema: indexInput,
    run: indexInspect,
  }),
  define({
    id: 'index.coverage-plan',
    category: 'index',
    requires: ['google-search-console'],
    description:
      'Inspect URLs and bucket them into concrete actions: blocked, noindex, fetch failures, canonical mismatch, crawled or discovered not indexed, unknown to Google.',
    schema: indexInput,
    run: coveragePlan,
  }),
  define({
    id: 'index.watch',
    category: 'index',
    requires: ['google-search-console', 'snapshots'],
    description:
      'Inspect URLs, save the results locally, and report verdict, coverage, and canonical changes since the previous run for the same property.',
    schema: indexInput,
    run: indexWatch,
  }),
  define({
    id: 'setup.check',
    category: 'site',
    requires: [],
    description:
      'Check setup: Google access and property, saved project, robots.txt and sitemap reachability, and which provider credentials are present (presence only).',
    schema: z.strictObject({
      project: z.string().min(1).max(80).optional(),
      url: url.optional(),
      site: z.string().min(1).max(4096).optional(),
      checkGoogle: z.boolean().optional(),
    }),
    run: setupCheck,
  }),
]
