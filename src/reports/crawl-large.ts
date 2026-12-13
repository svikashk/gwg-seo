import { z } from 'zod'
import {
  LARGE_LIMITS,
  type LargeCrawlInput,
  type LargePage,
  type LargeSummary,
  largeCrawl,
  largeFiles,
  latestLargeCrawl,
  openLargeCrawl,
} from '../large-crawl.js'
import { loadIndex, NODE, pageRank, urlsOf } from '../large-graph.js'
import { jsonLines } from '../large-store.js'
import { type Finding, GwgError, report, webUrl } from '../model.js'
import type { LocalStore } from '../store.js'
import { ClaimTracker, readLog } from './deep-render-logs.js'
import { type Verdict, verifyCrawlers } from './deep-render-verify.js'
import { define, type RunContext, round, url } from './shared.js'
import { storeOf } from './technical-crawl.js'
import { template } from './technical-site.js'

export const largeId = z
  .string()
  .regex(/^large-[a-f0-9]{12}-\d+-[a-z0-9]+$/)
  .describe('Large crawl ID returned by site.crawl-large')
const pathPattern = z.string().min(1).max(300)

/** Resolve a finished large crawl from an id or the latest for a URL. */
async function finished(
  store: LocalStore,
  input: { crawlId?: string; url?: string },
) {
  let id = input.crawlId
  if (!id) {
    if (!input.url)
      throw new GwgError('INVALID_INPUT', 'Provide crawlId or url.')
    id = await latestLargeCrawl(store, input.url)
    if (!id)
      throw new GwgError(
        'SNAPSHOT_MISSING',
        'No large crawl exists for this URL. Run site.crawl-large first.',
      )
  }
  const crawl = await openLargeCrawl(store, id)
  if (input.url && webUrl(input.url) !== crawl.meta.start)
    throw new GwgError(
      'SCOPE_MISMATCH',
      'The crawl ID belongs to a different start URL.',
    )
  if (crawl.state.status === 'running' || crawl.state.status === 'paused')
    throw new GwgError(
      'CRAWL_UNFINISHED',
      'This large crawl has not finished. Resume it with site.crawl-large first.',
    )
  return { id, ...crawl }
}

function summaryFindings(s: LargeSummary, start: string): Finding[] {
  const out: Finding[] = []
  for (const g of s.duplicates.title.examples.slice(0, 20))
    out.push({
      code: 'large-duplicate-titles',
      severity: 'review',
      url: g.urls[0] ?? start,
      observation: `${g.count} pages share the extracted title "${g.value.slice(0, 120)}".`,
      verify:
        'Open pages.csv, filter on this title, and check whether the pages target the same intent or need distinct titles.',
    })
  for (const g of s.duplicates.content.examples.slice(0, 20))
    out.push({
      code: 'large-duplicate-content',
      severity: 'review',
      url: g.urls[0] ?? start,
      observation: `${g.count} pages share a normalized HTML body-text fingerprint (for example ${g.urls.slice(0, 3).join(', ')}).`,
      verify:
        'Compare the pages side by side; consolidate them or point canonicals at one version if they are the same document.',
    })
  for (const url of s.orphans.examples.slice(0, 50))
    out.push({
      code: 'sitemap-orphan',
      severity: 'review',
      url,
      observation:
        'Listed in the sitemap but no crawled page links to it (0 internal inlinks).',
      verify:
        'Search the site navigation and templates for a link to this URL; add one if the page should rank, or drop it from the sitemap.',
    })
  for (const c of s.redirects.examples.slice(0, 50)) {
    const code = c.loop
      ? 'crawl-redirect-loop'
      : c.finalStatus >= 400
        ? 'crawl-redirect-to-error'
        : 'crawl-redirect-chain'
    out.push({
      code,
      severity: c.loop || c.finalStatus >= 400 ? 'error' : 'review',
      url: c.url,
      observation: c.loop
        ? 'Redirects loop back on themselves.'
        : `${c.hops} redirect hops end at ${c.final} (HTTP ${c.finalStatus || 'not fetched'}).`,
      verify:
        'Request the URL with redirects shown (curl -sIL) and point internal links straight at the final URL.',
    })
  }
  return out
}

async function crawlLargeReport(
  input: LargeCrawlInput & { url?: string },
  ctx: RunContext,
) {
  const run = await largeCrawl(input, storeOf(ctx), ctx.network ?? {})
  const { meta, state, summary } = run
  const files = largeFiles(run.dir)
  const reasons = [
    'Fetched HTML only; JavaScript was not executed. Only same-origin links were followed.',
    ...state.notes,
  ]
  if (state.status === 'paused')
    reasons.push(
      'This run stopped at its runLimit. Resume with resume: true and the crawlId to continue.',
    )
  if (state.status === 'stopped')
    reasons.push(
      'The crawl stopped before finishing. Resume with a larger budget to continue.',
    )
  const pagesPerSecond = run.thisRun.ms
    ? round(run.thisRun.records / (run.thisRun.ms / 1000), 1)
    : 0
  if (summary?.indexability.error)
    reasons.push(
      `${summary.indexability.error} page requests failed. Inspect the error column in pages.csv.`,
    )
  const result = report(
    'site.crawl-large',
    {
      crawlId: run.id,
      directory: run.dir,
      start: meta.start,
      status: state.status,
      resumed: run.resumed,
      limits: meta.params,
      totals: {
        records: state.records,
        discovered: state.discovered,
        requests: state.requests,
        bytes: state.bytes,
        elapsedMs: state.elapsedMs,
        runs: state.runs,
        sitemapUrls: state.sitemapUrls,
      },
      thisRun: { ...run.thisRun, pagesPerSecond },
      summary: summary ?? null,
      exports: summary
        ? {
            pagesCsv: files.pagesCsv,
            pagesJsonl: files.pagesJsonl,
            summaryJson: files.summary,
            summaryMarkdown: files.summaryMd,
            summaryCsv: files.summaryCsv,
          }
        : null,
    },
    reasons,
    summary ? summaryFindings(summary, meta.start) : [],
  )
  if (
    !state.records ||
    (summary &&
      state.records ===
        (summary.indexability.error ?? 0) + (summary.indexability.blocked ?? 0))
  )
    result.coverage.status = 'unavailable'
  return result
}

async function linkEquity(
  input: {
    crawlId?: string
    url?: string
    importantUrls?: string[]
    damping?: number
    limit?: number
    thinWords?: number
  },
  ctx: RunContext,
) {
  const crawl = await finished(storeOf(ctx), input)
  const index = loadIndex(crawl.dir, crawl.state.records)
  const pr = pageRank(crawl.dir, index, { damping: input.damping ?? 0.85 })
  const n = index.n,
    limit = input.limit ?? 50,
    thin = input.thinWords ?? 150
  const reasons = [
    'Link equity is a model: PageRank over followed same-origin links and redirects in this crawl, damping as stated, rank from pages without links spread evenly. It ignores external links, link position and JavaScript links.',
    ...crawl.state.notes,
    'Short pages are review candidates. Check intent before moving any links.',
  ]
  if (pr.delta >= 1e-9)
    reasons.push('Rank iteration reached the limit before convergence.')
  if (!n || !pr.edges) {
    const empty = report(
      'site.link-equity',
      { crawlId: crawl.id, nodes: n, edges: pr.edges },
      [...reasons, 'The crawl has no internal links to score.'],
    )
    empty.coverage.status = 'unavailable'
    return empty
  }
  const sorted = Array.from(pr.rank)
    .map((r, i) => [r, i] as [number, number])
    .sort((a, b) => b[0] - a[0] || a[1] - b[1])
  const position = new Int32Array(n)
  sorted.forEach(([score, i], k) => {
    const prev = sorted[k - 1]
    position[i] =
      prev && Math.abs(score - prev[0]) < 1e-12
        ? (position[prev[1]] as number)
        : k
  })
  const score = (i: number) => round((pr.rank[i] as number) * n, 3)
  const percentile = (i: number) =>
    round(100 * (1 - (position[i] as number) / n), 1)
  const value = (i: number) => {
    const bits = index.bits[i] as number,
      reasonsLow: string[] = []
    if (index.status[i] !== 200) reasonsLow.push(`HTTP ${index.status[i]}`)
    if (bits & NODE.noindex) reasonsLow.push('noindex')
    if (bits & NODE.canonicalized) reasonsLow.push('canonicalized elsewhere')
    if (index.status[i] === 200 && (index.words[i] as number) < thin)
      reasonsLow.push(`${index.words[i]} words`)
    return reasonsLow
  }
  const topIds = sorted.slice(0, limit).map(([, i]) => i)
  const decile = Math.max(1, Math.floor(n / 10))
  const lowValue = sorted
    .slice(0, decile)
    .map(([, i]) => i)
    .filter((i) => value(i).length)
    .slice(0, limit)
  const important: number[] = []
  const missing: string[] = []
  for (const u of input.importantUrls ?? []) {
    const node = index.nodeOf(u)
    if (node >= 0) important.push(node)
    else missing.push(u)
  }
  const urls = urlsOf(crawl.dir, [...topIds, ...lowValue, ...important])
  const row = (i: number) => ({
    url: urls.get(i) ?? '',
    score: score(i),
    percentile: percentile(i),
    inlinks: pr.indeg[i] as number,
    outlinks: pr.outdeg[i] as number,
    status: index.status[i] as number,
    depth: index.depth[i] as number,
  })
  const findings: Finding[] = []
  const low = lowValue.map((i) => ({ ...row(i), lowValue: value(i) }))
  for (const p of low.slice(0, 30))
    findings.push({
      code: 'equity-on-low-value-page',
      severity: 'review',
      url: p.url,
      observation: `In the top 10% for internal link equity (score ${p.score}, ${p.inlinks} inlinks) but ${p.lowValue.join(', ')}.`,
      verify:
        'Find which templates link here (pages.csv inlinks, site navigation) and point those links at a page you want to rank instead.',
    })
  const importantRows = important.map(row)
  for (const p of importantRows)
    if (p.percentile < 50)
      findings.push({
        code: 'important-page-low-equity',
        severity: 'review',
        url: p.url,
        observation: `Below the median for internal link equity (percentile ${p.percentile}, ${p.inlinks} inlinks).`,
        verify:
          'Add links to this page from high-equity hubs listed in topPages, then rerun the crawl and this report.',
      })
  if (missing.length)
    reasons.push(`${missing.length} important URLs were not in the crawl.`)
  return report(
    'site.link-equity',
    {
      crawlId: crawl.id,
      start: crawl.meta.start,
      method: {
        damping: pr.damping,
        iterations: pr.iterations,
        residual: pr.delta,
        nodes: n,
        edges: pr.edges,
        scoreMeaning: 'score 1.0 = average page; 10 = ten times the average',
      },
      topPages: topIds.map(row),
      highEquityLowValue: low,
      importantPages: importantRows,
      importantMissing: missing.slice(0, 100),
    },
    reasons,
    findings,
  )
}

type FamilyStats = {
  hits: number
  unverified: number
  statuses: Map<string, number>
  templates: Map<string, number>
  depth: Map<string, number>
  waste: {
    redirects: number
    errors: number
    noindex: number
    canonicalized: number
    parameters: number
    notInCrawl: number
    any: number
  }
}

async function crawlBudget(
  input: {
    crawlId?: string
    url?: string
    file: string
    maxBytes?: number
    verify?: boolean
    families?: ('Google' | 'Bing')[]
    importantUrls?: string[]
  },
  ctx: RunContext,
) {
  const crawl = await finished(storeOf(ctx), input)
  const index = loadIndex(crawl.dir, crawl.state.records)
  const origin = crawl.meta.origin
  const families = [...new Set(input.families ?? ['Google', 'Bing'])]
  const evidence = input.verify === false ? 'self-declared' : 'verified'
  const reasons: string[] = [
    ...crawl.state.notes,
    'Use one origin per log. Fetched counts any request. Successful GET counts unique URLs with a direct 2xx GET, including 204 and 206. It cannot establish full content delivery or indexing. Retries can put a URL in several status classes.',
  ]
  let verdicts: Map<string, Map<string, Verdict>> | undefined
  if (input.verify !== false) {
    const tracker = new ClaimTracker()
    await readLog(input.file, input.maxBytes, ctx, (e) => {
      if (e.family && families.includes(e.family as 'Google'))
        tracker.add(e.family, e.ip)
    })
    const v = await verifyCrawlers(tracker.claims, { fetch: ctx.fetch })
    verdicts = v.verdicts
    reasons.push(
      'Only requests from IPs verified against the vendor’s published ranges or reverse DNS are counted.',
      ...v.reasons,
    )
    if (tracker.capped)
      reasons.push('Unique IP tracking was capped at 20000 per family.')
  } else
    reasons.push(
      'Verification was off, so counts include anyone claiming to be these crawlers.',
    )
  // Important pages: given URLs, or every indexable page in the crawl.
  const important = new Uint8Array(index.n)
  let importantTotal = 0
  const missing: string[] = []
  if (input.importantUrls?.length) {
    for (const u of input.importantUrls) {
      const node = index.nodeOf(u)
      if (node >= 0 && !important[node]) {
        important[node] = 1
        importantTotal++
      } else if (node < 0) missing.push(u)
    }
    if (missing.length)
      reasons.push(`${missing.length} important URLs were not in the crawl.`)
  } else {
    for (let i = 0; i < index.n; i++)
      if ((index.bits[i] as number) & NODE.indexable) {
        important[i] = 1
        importantTotal++
      }
    reasons.push(
      'Important pages default to every indexable page in the crawl.',
    )
  }
  // Distinct URLs can appear in multiple classes after a retry. Keep one
  // bitset per node so request counts and coverage stay separate at scale.
  const getFlags = { '2xx': 2, '3xx': 4, '4xx': 8, '5xx': 16, other: 32 }
  const getClasses = Object.keys(getFlags) as (keyof typeof getFlags)[]
  const getRequestsByStatus = {
    '2xx': 0,
    '3xx': 0,
    '4xx': 0,
    '5xx': 0,
    other: 0,
  }
  const getUrlsByStatus = { ...getRequestsByStatus }
  let unknownMethodRequests = 0
  let knownMethods = 0
  const stats = new Map<string, FamilyStats>()
  const fetched = new Uint8Array(index.n)
  const bump = (m: Map<string, number>, k: string, cap = 5000) => {
    if (m.size < cap || m.has(k)) m.set(k, (m.get(k) ?? 0) + 1)
  }
  let unmatched = 0
  const read = await readLog(input.file, input.maxBytes, ctx, (e) => {
    if (!e.family || !families.includes(e.family as 'Google')) return
    const f: FamilyStats = stats.get(e.family) ?? {
      hits: 0,
      unverified: 0,
      statuses: new Map(),
      templates: new Map(),
      depth: new Map(),
      waste: {
        redirects: 0,
        errors: 0,
        noindex: 0,
        canonicalized: 0,
        parameters: 0,
        notInCrawl: 0,
        any: 0,
      },
    }
    stats.set(e.family, f)
    if (verdicts && verdicts.get(e.family)?.get(e.ip) !== 'verified') {
      f.unverified++
      return
    }
    if (!e.path.startsWith('/') || e.truncated) {
      unmatched++
      return
    }
    let target: string
    try {
      target = webUrl(`${origin}${e.path}${e.query ? `?${e.query}` : ''}`)
    } catch {
      unmatched++
      return
    }
    f.hits++
    bump(f.statuses, e.status, 100)
    bump(f.templates, template(target))
    const node = index.nodeOf(target)
    const bits = node >= 0 ? (index.bits[node] as number) : 0
    bump(
      f.depth,
      node >= 0
        ? (index.depth[node] as number) < 0
          ? 'sitemap-only'
          : String(index.depth[node])
        : 'not-in-crawl',
    )
    const status = Number(e.status)
    if (node >= 0 && important[node]) {
      let flags = 1
      if (!e.method) unknownMethodRequests++
      else {
        knownMethods++
        if (e.method === 'GET') {
          const group =
            status >= 200 && status < 300
              ? '2xx'
              : status >= 300 && status < 400
                ? '3xx'
                : status >= 400 && status < 500
                  ? '4xx'
                  : status >= 500 && status < 600
                    ? '5xx'
                    : 'other'
          flags |= getFlags[group]
          getRequestsByStatus[group]++
        }
      }
      fetched[node] = (fetched[node] as number) | flags
    }
    const w = {
      redirects: [301, 302, 303, 307, 308].includes(status),
      errors: status >= 400,
      noindex: (bits & NODE.noindex) !== 0,
      canonicalized: (bits & NODE.canonicalized) !== 0,
      parameters: e.query !== '',
      notInCrawl: node < 0,
    }
    for (const [k, v] of Object.entries(w))
      if (v) f.waste[k as keyof typeof w]++
    if (Object.values(w).some(Boolean)) f.waste.any++
  })
  reasons.push(...read.reasons)
  if (unmatched)
    reasons.push(
      `Skipped ${unmatched} crawler requests with invalid, truncated or non-origin-form targets.`,
    )
  if (unknownMethodRequests)
    reasons.push(
      `${unknownMethodRequests} requests for important URLs have no method. GET counts exclude these requests and are lower bounds. With no known methods, GET coverage is unknown.`,
    )
  let importantFetched = 0
  const byDepth = new Map<
    string,
    { pages: number; fetched: number; successfulGet: number }
  >()
  for (let i = 0; i < index.n; i++) {
    if (!important[i]) continue
    const d =
      (index.depth[i] as number) < 0 ? 'sitemap-only' : String(index.depth[i])
    const row = byDepth.get(d) ?? { pages: 0, fetched: 0, successfulGet: 0 }
    row.pages++
    const flags = fetched[i] as number
    if (flags) {
      row.fetched++
      importantFetched++
      for (const key of getClasses)
        if (flags & getFlags[key]) getUrlsByStatus[key]++
      if (flags & getFlags['2xx']) row.successfulGet++
    }
    byDepth.set(d, row)
  }
  const unfetchedTemplates = new Map<string, number>()
  const examples: string[] = []
  if (importantFetched < importantTotal)
    for (const r of jsonLines<LargePage>(largeFiles(crawl.dir).records))
      if (important[r.i] && !fetched[r.i]) {
        bump(unfetchedTemplates, template(r.url))
        if (examples.length < 100) examples.push(r.url)
      }
  const top = (m: Map<string, number>, n: number) =>
    [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n)
  const depthOrder = (s: string) =>
    Number.isFinite(Number(s)) ? Number(s) : 1e9
  const rows = families.map((family) => {
    const f = stats.get(family)
    if (!f) return { family, hits: 0, unverifiedHits: 0 }
    return {
      family,
      hits: f.hits,
      unverifiedHits: f.unverified,
      statuses: Object.fromEntries(top(f.statuses, 20)),
      byTemplate: top(f.templates, 30).map(([t, hits]) => ({
        template: t,
        hits,
      })),
      byDepth: [...f.depth]
        .sort(
          (a, b) =>
            depthOrder(a[0]) - depthOrder(b[0]) || a[0].localeCompare(b[0]),
        )
        .map(([depth, hits]) => ({ depth, hits })),
      wasted: {
        ...f.waste,
        share: f.hits ? round(f.waste.any / f.hits, 3) : 0,
      },
    }
  })
  const findings: Finding[] = []
  for (const r of rows)
    if (
      'wasted' in r &&
      r.wasted &&
      r.hits >= 50 &&
      r.wasted.any / r.hits >= 0.2
    )
      findings.push({
        code: 'bot-budget-waste',
        severity: 'review',
        url: crawl.meta.start,
        observation: `${Math.round(r.wasted.share * 100)}% of ${r.hits} ${evidence} ${r.family} requests involved redirects, errors, noindex or canonicalized pages, parameter URLs, or URLs the crawl never found.`,
        verify:
          'Filter the access log for this crawler and the listed templates; fix internal links to redirects and errors, and keep parameter URLs out of links and sitemaps.',
      })
  const eligible = rows.reduce((total, row) => total + row.hits, 0)
  const methodCoverage =
    eligible > 0 && (knownMethods > 0 || unknownMethodRequests === 0)
  const excluded = rows.reduce((total, row) => total + row.unverifiedHits, 0)
  if (excluded)
    reasons.push(`Excluded ${excluded} unverified crawler requests.`)
  if (!eligible)
    reasons.push(`No usable ${evidence} crawler requests. Coverage is unknown.`)
  if (eligible)
    for (const url of examples.slice(0, 20))
      findings.push({
        code: 'important-page-unfetched',
        severity: 'review',
        url,
        observation: `No ${evidence} ${families.join(' or ')} request for this page in the supplied log sample.`,
        verify:
          'Check the page in Search Console URL Inspection (last crawl date) and add internal links from frequently crawled templates.',
      })
  const result = report(
    'site.crawl-budget',
    {
      crawlId: crawl.id,
      start: crawl.meta.start,
      log: { lines: read.lines, parsed: read.parsed },
      verified: input.verify !== false,
      crawlers: rows,
      important: {
        total: importantTotal,
        fetched: eligible ? importantFetched : null,
        notFetched: eligible ? importantTotal - importantFetched : null,
        successfulGet: methodCoverage ? getUrlsByStatus['2xx'] : null,
        getUrlsByStatus: methodCoverage ? getUrlsByStatus : null,
        getRequestsByStatus: methodCoverage ? getRequestsByStatus : null,
        unknownMethodRequests: eligible ? unknownMethodRequests : null,
        byDepth: !eligible
          ? []
          : [...byDepth]
              .sort((a, b) => depthOrder(a[0]) - depthOrder(b[0]))
              .map(([depth, v]) => ({
                depth,
                ...v,
                successfulGet: methodCoverage ? v.successfulGet : null,
              })),
        unfetchedByTemplate: !eligible
          ? []
          : top(unfetchedTemplates, 30).map(([t, pages]) => ({
              template: t,
              pages,
            })),
        unfetchedExamples: eligible ? examples : [],
        missing: missing.slice(0, 100),
      },
    },
    reasons,
    findings,
  )
  if (!eligible) result.coverage.status = 'unavailable'
  return result
}

export const reports = [
  define({
    id: 'site.crawl-large',
    category: 'site',
    requires: ['web', 'snapshots'],
    description:
      'Crawl up to 1,000,000 same-origin pages to local disk with checkpoints and resume. Exports every page to CSV and JSONL and summarizes status codes, indexability, depth, duplicate titles, descriptions and content, sitemap orphans, redirect chains, slow pages and URL templates.',
    schema: z.strictObject({
      url: url.optional(),
      crawlId: largeId.optional(),
      resume: z
        .boolean()
        .optional()
        .describe(
          'Continue an unfinished crawl (crawlId, or the latest for url)',
        ),
      maxPages: z.number().int().min(1).max(LARGE_LIMITS.maxPages).optional(),
      maxDepth: z.number().int().min(0).max(LARGE_LIMITS.maxDepth).optional(),
      concurrency: z
        .number()
        .int()
        .min(1)
        .max(LARGE_LIMITS.concurrency)
        .optional()
        .describe('Requests in flight to the origin (default 4)'),
      requestsPerSecond: z
        .number()
        .min(1 / 60)
        .max(LARGE_LIMITS.requestsPerSecondPrivate)
        .optional()
        .describe(
          'Request starts per second (default 5, max 50 on public hosts)',
        ),
      seedSitemaps: z
        .boolean()
        .optional()
        .describe('Read sitemaps first (default true)'),
      include: z
        .array(pathPattern)
        .max(20)
        .optional()
        .describe('Only crawl paths matching these patterns, e.g. /blog/*'),
      exclude: z
        .array(pathPattern)
        .max(20)
        .optional()
        .describe('Skip paths matching these patterns, e.g. /search*'),
      maxBytes: z
        .number()
        .int()
        .min(1_000_000)
        .max(LARGE_LIMITS.maxBytes)
        .optional(),
      checkpointEvery: z.number().int().min(1).max(100_000).optional(),
      runLimit: z
        .number()
        .int()
        .min(1)
        .max(LARGE_LIMITS.maxPages)
        .optional()
        .describe('Pause after this many pages in this run; resume later'),
    }),
    run: crawlLargeReport,
  }),
  define({
    id: 'site.link-equity',
    category: 'site',
    requires: ['snapshots'],
    description:
      'Internal PageRank from a saved large crawl: the pages that collect the most internal link equity, high-equity pages with low value (noindex, errors, canonicalized, thin), and how your important URLs rank.',
    schema: z.strictObject({
      crawlId: largeId.optional(),
      url: url
        .optional()
        .describe('Use the latest large crawl of this start URL'),
      importantUrls: z
        .array(url)
        .max(1000)
        .optional()
        .describe('Conversion or money pages to score'),
      damping: z
        .number()
        .min(0.5)
        .max(0.95)
        .optional()
        .describe('Default 0.85'),
      limit: z.number().int().min(1).max(500).optional(),
      thinWords: z.number().int().min(1).max(5000).optional(),
    }),
    run: linkEquity,
  }),
  define({
    id: 'site.crawl-budget',
    category: 'site',
    requires: ['local-file', 'snapshots', 'web'],
    description:
      'Join a saved large crawl with a local access log: verified Google and Bing crawler requests by URL template and depth, important URLs attempted and served a direct 2xx GET, separate 3xx/4xx/5xx counts, and requests for noindex and parameter URLs.',
    schema: z.strictObject({
      crawlId: largeId.optional(),
      url: url
        .optional()
        .describe('Use the latest large crawl of this start URL'),
      file: z.string().min(1).max(4096),
      maxBytes: z.number().int().min(1000).max(5_000_000_000).optional(),
      verify: z
        .boolean()
        .optional()
        .describe(
          'Verify crawler IPs (default true; fetches vendor IP ranges, reverse DNS)',
        ),
      families: z
        .array(z.enum(['Google', 'Bing']))
        .min(1)
        .max(2)
        .optional(),
      importantUrls: z.array(url).max(5000).optional(),
    }),
    run: crawlBudget,
  }),
]
