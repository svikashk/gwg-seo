import { z } from 'zod'
import { crawlSite } from '../crawl.js'
import { openLargeCrawl } from '../large-crawl.js'
import { diffLarge } from '../large-graph.js'
import {
  coverageGaps,
  encoded,
  failure,
  GwgError,
  type Report,
  report,
  webUrl,
} from '../model.js'
import { largeId } from './crawl-large.js'
import { define, type RunContext, url } from './shared.js'
import {
  type CrawlRecord,
  crawlRecord,
  diffCrawls,
  diffFindings,
  loadCrawl,
  recordIds,
  saveRecord,
  scopeKey,
  storeOf,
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
  cursor: z
    .string()
    .regex(/^[a-f0-9]{64}-[1-9][0-9]{0,4}$/)
    .optional()
    .describe(
      'Use selection.nextCursor with the unchanged URL list or sitemap. Retry failed URLs separately.',
    ),
  site: z.string().min(1).max(4096).describe('Search Console property'),
  urls: z.array(url).max(100).optional(),
  sitemap: url.optional().describe('Inspect page URLs listed in this sitemap'),
  maxUrls: z.number().int().min(1).max(100).optional(),
})
const snapshotId = z.string().regex(/^crawl-[a-f0-9]{12}-\d+-[a-z0-9]+$/)

async function compareLarge(
  input: { before?: string; after?: string; url?: string },
  ctx: RunContext,
) {
  const store = storeOf(ctx)
  let before = input.before,
    after = input.after
  if (!(before && after)) {
    if (!input.url)
      throw new GwgError(
        'INVALID_INPUT',
        'Provide before and after IDs, or a url.',
      )
    const start = webUrl(input.url)
    const ids = (await store.crawlIds(`large-${scopeKey(start)}-`)).sort(
      (a, b) => Number(b.split('-')[2]) - Number(a.split('-')[2]),
    )
    const done: string[] = []
    for (const id of ids) {
      const c = await openLargeCrawl(store, id)
      if (c.state.status === 'complete' || c.state.status === 'stopped')
        done.push(id)
      if (done.length === 2) break
    }
    if (done.length < 2)
      throw new GwgError(
        'SNAPSHOT_MISSING',
        'Fewer than two finished large crawls exist for this URL.',
      )
    after = done[0]
    before = done[1]
  }
  if (!before?.startsWith('large-') || !after?.startsWith('large-'))
    throw new GwgError(
      'SCOPE_MISMATCH',
      'Compare two large crawls, or two saved crawl snapshots, not one of each.',
    )
  const a = await openLargeCrawl(store, before),
    b = await openLargeCrawl(store, after)
  if ([a, b].some((c) => ['running', 'paused'].includes(c.state.status)))
    throw new GwgError(
      'CRAWL_UNFINISHED',
      'Resume the two crawls before comparing their results.',
    )
  if (
    a.meta.start !== b.meta.start ||
    (input.url && webUrl(input.url) !== a.meta.start)
  )
    throw new GwgError(
      'SCOPE_MISMATCH',
      'Compare crawls with the same start URL.',
    )
  const diff = diffLarge(
    { dir: a.dir, meta: a.meta, generatedAt: a.state.updatedAt },
    { dir: b.dir, meta: b.meta, generatedAt: b.state.updatedAt },
  )
  const reasons: string[] = [
    'Large crawls are compared page by page; finding-level differences are not tracked for them.',
  ]
  if (
    a.state.status !== 'complete' ||
    b.state.status !== 'complete' ||
    a.state.frontierRemaining ||
    b.state.frontierRemaining
  )
    reasons.push(
      'At least one crawl was partial; differences may reflect coverage, not site changes.',
    )
  if (
    diff.totals.added > diff.addedPages.length ||
    diff.totals.removed > diff.removedPages.length ||
    diff.totals.changes > diff.changes.length
  )
    reasons.push(
      'Lists are limited to 500 entries each; totals count everything.',
    )
  const { noindexAdded, ...comparison } = diff
  return report(
    'site.crawl-compare',
    { beforeId: before, afterId: after, ...comparison },
    reasons,
    diffFindings(diff).filter(
      (f) => f.code !== 'noindex-added' || noindexAdded.has(f.url),
    ),
  )
}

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

function assertSnapshot(r: CrawlRecord, start?: string) {
  if (
    r.version !== 1 ||
    typeof r.start !== 'string' ||
    (start !== undefined && start !== r.start) ||
    !Number.isFinite(Date.parse(r.generatedAt)) ||
    !Array.isArray(r.failures) ||
    !Array.isArray(r.findings) ||
    !Array.isArray(r.coverage?.reasons) ||
    !['complete', 'partial', 'unavailable'].includes(r.coverage.status) ||
    (r.coverage.notes !== undefined && !Array.isArray(r.coverage.notes)) ||
    !r.coverage.reasons.every((v) => typeof v === 'string') ||
    !(r.coverage.notes ?? []).every((v) => typeof v === 'string') ||
    !r.pages.every(
      (v) => typeof v?.url === 'string' && Number.isInteger(v.status),
    ) ||
    !r.failures.every(
      (v) => typeof v?.url === 'string' && typeof v.code === 'string',
    ) ||
    !r.findings.every(
      (v) =>
        typeof v?.url === 'string' &&
        typeof v.code === 'string' &&
        typeof v.observation === 'string' &&
        ['error', 'review'].includes(v.severity),
    )
  )
    throw new GwgError(
      'STORE_FORMAT',
      'Invalid saved crawl. Check the scope and choose a readable snapshot from site.crawl-list.',
    )
}

async function crawlSnapshot(
  input: CrawlInput,
  ctx: RunContext,
): Promise<Report> {
  const { crawl, record } = await crawlAndRecord(input, ctx)
  let id: string | null = null
  if (record.pages.length) {
    try {
      id = await saveRecord(ctx, 'crawl', record.start, record)
    } catch (error) {
      if (error instanceof GwgError && error.code === 'OUTPUT_LIMIT')
        throw new GwgError(
          'OUTPUT_LIMIT',
          'Snapshot exceeds the 2 MB local record limit. No snapshot was saved. Reduce maxPages or maxDepth, or use site.crawl-large for a disk-backed crawl.',
        )
      throw error
    }
  }
  const result = report(
    'site.crawl-save',
    { savedAs: id, ...summary(record) },
    id
      ? coverageGaps(crawl.coverage)
      : [
          ...coverageGaps(crawl.coverage),
          'Nothing was crawled, so no snapshot was saved.',
        ],
    crawl.findings,
    crawl.coverage.notes,
  )
  result.coverage.status = crawl.coverage.status
  // A compact record can fit even when full verification text is too large.
  // Keep the saved ID visible rather than failing after a successful write.
  try {
    encoded(result)
  } catch (error) {
    if (!(error instanceof GwgError) || error.code !== 'OUTPUT_LIMIT')
      throw error
    result.findings = []
    result.coverage.status = 'partial'
    result.coverage.reasons.push(
      'The full findings exceed the 2 MB output limit. Use site.finding-urls with the saved ID and a finding code to inspect each group.',
    )
  }
  return result
}

async function technicalWatch(
  input: CrawlInput,
  ctx: RunContext,
): Promise<Report> {
  const { crawl, record } = await crawlAndRecord(input, ctx)
  const previousId = (await recordIds(ctx, 'crawl', record.start))[0]
  const reasons = [...coverageGaps(crawl.coverage)]
  let diff: ReturnType<typeof diffCrawls> | null = null
  if (previousId) {
    const previous = await loadCrawl(ctx, previousId)
    if (previous.coverage.status !== 'complete')
      reasons.push(
        'The previous crawl was incomplete. Check its scope before interpreting changes.',
      )
    diff = diffCrawls(previous, record)
  } else
    reasons.push(
      'No previous crawl for this start URL; this run is the baseline.',
    )
  const id = record.pages.length
    ? await saveRecord(ctx, 'crawl', record.start, record)
    : null
  const result = report(
    'site.crawl-watch',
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
    crawl.coverage.notes,
  )
  if (!record.pages.length) result.coverage.status = 'unavailable'
  return result
}

export const reports = [
  define({
    id: 'site.url-batch',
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
    id: 'site.broken-url-redirects',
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
    id: 'site.redirects',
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
    id: 'site.crawl-save',
    category: 'site',
    requires: ['web', 'snapshots'],
    description:
      'Crawl a site and save a compact local snapshot for later comparison with site.crawl-compare.',
    schema: crawlInput,
    run: crawlSnapshot,
  }),
  define({
    id: 'site.crawl-list',
    category: 'site',
    requires: ['snapshots'],
    description:
      'List saved crawl snapshots for a start URL, newest first. With large=true, include disk-backed crawls and their resume status.',
    schema: z.strictObject({
      url,
      limit: z.number().int().min(1).max(100).optional(),
      large: z.boolean().optional(),
    }),
    run: async (input, ctx) => {
      const start = webUrl(input.url)
      const store = storeOf(ctx)
      const ids = input.large
        ? (await store.crawlIds(`large-${scopeKey(start)}-`)).sort(
            (a, b) => Number(b.split('-')[2]) - Number(a.split('-')[2]),
          )
        : await recordIds(ctx, 'crawl', start)
      const selected = ids.slice(0, input.limit ?? 20)
      const crawls = []
      const skipped: { id: string; code: string }[] = []
      for (const id of selected) {
        try {
          if (input.large) {
            const { state, meta } = await openLargeCrawl(store, id)
            if (
              meta.start !== start ||
              !['running', 'paused', 'complete', 'stopped'].includes(
                state.status,
              ) ||
              !Number.isSafeInteger(state.records) ||
              state.records < 0 ||
              !Number.isFinite(Date.parse(state.updatedAt)) ||
              typeof state.frontierRemaining !== 'boolean'
            )
              throw new GwgError(
                'STORE_FORMAT',
                'Invalid large crawl metadata.',
              )
            crawls.push({
              id,
              status: state.status,
              records: state.records,
              updatedAt: state.updatedAt,
              frontierRemaining: state.frontierRemaining,
            })
          } else {
            const record = await loadCrawl(ctx, id)
            assertSnapshot(record, start)
            crawls.push({ id, ...summary(record) })
          }
        } catch (error) {
          if (error instanceof GwgError && error.code === 'UNSAFE_STORE')
            throw error
          if (!(error instanceof SyntaxError || error instanceof GwgError))
            throw error
          skipped.push({
            id,
            code:
              error instanceof SyntaxError
                ? 'STORE_FORMAT'
                : failure(error).code,
          })
        }
      }
      const reasons = skipped.length
        ? [
            `Skipped ${skipped.length} unreadable crawl records. Check local storage and choose a readable ID before comparing.`,
          ]
        : !ids.length
          ? [
              input.large
                ? 'No saved large crawls for this start URL. Run site.crawl-large first.'
                : 'No saved crawls for this start URL. Run site.crawl-save first.',
            ]
          : []
      const result = report(
        'site.crawl-list',
        {
          start,
          crawls,
          total: ids.length,
          inspected: selected.length,
          skippedCount: skipped.length,
          skipped,
        },
        reasons,
        [],
        selected.length < ids.length
          ? [
              `Inspected the newest ${selected.length} of ${ids.length} records. The limit applies before checking readability.`,
            ]
          : [],
      )
      if (skipped.length && !crawls.length)
        result.coverage.status = 'unavailable'
      return result
    },
  }),
  define({
    id: 'site.crawl-compare',
    category: 'site',
    requires: ['snapshots'],
    description:
      'Compare two saved crawls: added/removed pages, status, title, canonical, and indexing changes, plus new and absent findings. Pass two IDs, or a url to compare its latest two. Large crawls are compared by streaming from disk.',
    schema: z.strictObject({
      before: z.union([snapshotId, largeId]).optional(),
      after: z.union([snapshotId, largeId]).optional(),
      url: url.optional(),
      large: z
        .boolean()
        .optional()
        .describe('With url: compare the latest two large crawls'),
    }),
    run: async (input, ctx) => {
      if ((input.before === undefined) !== (input.after === undefined))
        throw new GwgError(
          'INVALID_INPUT',
          'Supply both before and after IDs. To use the latest two crawls, remove both IDs and supply the start URL.',
        )
      if (
        input.large ||
        input.before?.startsWith('large-') ||
        input.after?.startsWith('large-')
      )
        return compareLarge(input, ctx)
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
      if (a.start !== b.start || (input.url && webUrl(input.url) !== a.start))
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
        'site.crawl-compare',
        { beforeId: before, afterId: after, ...diff },
        reasons,
        diffFindings(diff),
      )
    },
  }),
  define({
    id: 'site.finding-urls',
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
      let notes: string[] | undefined
      let unavailable = false
      const reasons: string[] = []
      if (input.snapshot) {
        const r = await loadCrawl(ctx, input.snapshot)
        assertSnapshot(r)
        unavailable = r.coverage.status === 'unavailable'
        if (input.url && webUrl(input.url) !== r.start)
          throw new GwgError(
            'SCOPE_MISMATCH',
            'The saved crawl has a different start URL. Check site.crawl-list before choosing a snapshot.',
          )
        notes = r.coverage.notes
        findings = r.findings
        source = input.snapshot
        if (r.coverage.status !== 'complete')
          reasons.push(
            unavailable
              ? 'The saved crawl was unavailable.'
              : 'The saved crawl was partial.',
            ...coverageGaps(r.coverage),
          )
      } else if (input.url) {
        const crawl = await crawlSite({
          url: input.url,
          maxPages: input.maxPages,
          maxDepth: input.maxDepth,
          seedSitemaps: input.seedSitemaps,
          ...ctx.network,
        })
        notes = crawl.coverage.notes
        unavailable = crawl.coverage.status === 'unavailable'
        findings = crawl.findings
        source = 'fresh crawl'
        reasons.push(...coverageGaps(crawl.coverage))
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
      const result = report(
        'site.finding-urls',
        {
          code: input.code,
          source,
          total: urls.length,
          urls: urls.slice(0, 2000),
        },
        reasons,
        [],
        notes,
      )
      if (unavailable) result.coverage.status = 'unavailable'
      return result
    },
  }),
  define({
    id: 'site.finding-guide',
    category: 'site',
    requires: [],
    description:
      'Explain a finding code: what it means, why it matters, how to verify it, and common false positives. Omit code to list all.',
    schema: z.strictObject({ code: z.string().min(1).max(80).optional() }),
    run: explainIssue,
  }),
  define({
    id: 'site.crawl-watch',
    category: 'site',
    requires: ['web', 'snapshots'],
    description:
      'Crawl, compare with the latest saved crawl of the same start URL (status regressions, new noindex, canonical changes, new findings), and save the new crawl.',
    schema: crawlInput,
    run: technicalWatch,
  }),
  define({
    id: 'site.bot-access',
    category: 'site',
    requires: ['web'],
    description:
      'Evaluate robots.txt for search and AI crawlers. Compare optional dated GET responses with the policy. Supply robotsText for offline analysis. A claimed crawler name does not verify identity.',
    schema: z.strictObject({
      url,
      robotsText: z
        .string()
        .max(512000)
        .optional()
        .describe(
          'A complete plain-text robots.txt copy for this origin. No requests are made if supplied.',
        ),
      responseSample: z
        .strictObject({
          source: z
            .enum(['log', 'probe', 'fixture'])
            .describe(
              'One unverified log export, a separate probe or fictional data. Never mix these.',
            ),
          rows: z
            .array(
              z.strictObject({
                agent: z
                  .string()
                  .min(1)
                  .max(60)
                  .describe(
                    'An HTTP crawler token, such as GPTBot. Exclude Extended policy tokens.',
                  ),
                url: z
                  .string()
                  .min(1)
                  .max(2048)
                  .describe(
                    'Absolute URL matching a selected path, including query. Exclude credentials and fragments.',
                  ),
                status: z.number().int().min(200).max(599),
                observedAt: z
                  .string()
                  .min(20)
                  .max(24)
                  .describe(
                    'UTC timestamp ending in Z. Include seconds and optional milliseconds.',
                  ),
              }),
            )
            .min(1)
            .max(500),
        })
        .optional()
        .describe(
          'One row per GET response. Each token, URL and timestamp combination must be unique. No IPs or headers.',
        ),
      paths: z.array(z.string().min(1).max(2048)).max(50).optional(),
    }),
    run: crawlerRules,
  }),
  define({
    id: 'site.access-logs',
    category: 'site',
    requires: ['local-file'],
    description:
      'Summarize a local common/combined, CloudFront standard TSV or Cloudflare HTTP NDJSON access log by crawler family: hits, status codes, top paths, and crawl frequency. With verify, checks claimed crawlers against published IP ranges and reverse DNS and counts spoofed requests.',
    schema: z.strictObject({
      file: z.string().min(1).max(4096),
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
          'Verify crawler IPs (fetches vendor IP range files and does reverse DNS)',
        ),
    }),
    run: serverLogs,
  }),
  define({
    id: 'site.template-audit',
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
    id: 'site.pagespeed',
    category: 'site',
    requires: ['pagespeed'],
    description:
      'PageSpeed Insights lab metrics and Chrome UX Report field Core Web Vitals for up to 5 URLs, mobile and desktop. Optional PAGESPEED_API_KEY (falls back to GOOGLE_API_KEY).',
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
    id: 'index.action-plan',
    category: 'index',
    requires: ['google-search-console'],
    description:
      'Inspect URLs and bucket them into concrete actions: blocked, noindex, fetch failures, canonical mismatch, crawled or discovered not indexed, unknown to Google.',
    schema: indexInput,
    run: coveragePlan,
  }),
  define({
    id: 'index.changes',
    category: 'index',
    requires: ['google-search-console', 'snapshots'],
    description:
      'Compare verdicts, coverage and canonical URLs with the last usable observation per URL across up to 100 local property snapshots.',
    schema: indexInput,
    run: indexWatch,
  }),
  define({
    id: 'setup.status',
    category: 'site',
    requires: [],
    description:
      'Check Google access, project, robots.txt, sitemap and provider credential presence. Set localOnly to true for a private offline check of saved settings, the weekly GA4 choice and separate organic checkpoint approval.',
    schema: z.strictObject({
      project: z.string().min(1).max(80).optional(),
      url: url.optional(),
      site: z.string().min(1).max(4096).optional(),
      checkGoogle: z
        .boolean()
        .optional()
        .describe(
          'Set false to skip Google. A URL or saved project still triggers public website checks unless localOnly is true.',
        ),
      localOnly: z
        .boolean()
        .optional()
        .describe(
          'Read only credential presence and optional saved project settings. Skip Google, robots.txt, sitemap and usage reporting. Omit checkGoogle or set it to false. URL and site overrides are ignored.',
        ),
    }),
    run: setupCheck,
  }),
]
