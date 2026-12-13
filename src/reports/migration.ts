import { z } from 'zod'
import { inspectHtml } from '../html.js'
import { type Finding, failure, GwgError, report } from '../model.js'
import { readCsvFile } from './aeo.js'
import { isNoindex, sortFindings } from './deep-site-lib.js'
import {
  type PlanEntry,
  parseRedirectMap,
  planRedirects,
  type RedirectRow,
  sameUrl,
  topicOverlap,
} from './migration-analysis.js'
import { finding } from './search-lib.js'
import { define, type RunContext, url } from './shared.js'
import { type CrawlRecord, loadCrawl } from './technical-crawl.js'
import { classify, Prober } from './technical-links.js'

/*
 * Site migration reports. migration-check verifies a redirect map against the
 * live site; migration-plan proposes a map from URL lists. Neither changes
 * anything on the site.
 */

const crawlId = z
  .string()
  .min(1)
  .max(200)
  .describe('Saved pre-migration crawl ID (from site.crawl-list)')

type Hop = { url: string; status: number; location: string }
type RowResult = {
  oldUrl: string
  newUrl: string
  hops: Hop[]
  finalUrl: string
  finalStatus: number
  outcome: 'ok' | 'issues' | 'unverified'
  htmlUrl: string
  htmlStatus: number | null
  indexable: boolean | null
  canonical: string
  title: string
  h1: string
  topicOverlap: number | null
  issues: string[]
  reason: string
}

async function checkRow(
  row: RedirectRow,
  prober: Prober,
  snapshot: Map<string, string>,
  minOverlap: number,
): Promise<{ result: RowResult; findings: Finding[] }> {
  const findings: Finding[] = []
  const result: RowResult = {
    oldUrl: row.oldUrl,
    newUrl: row.newUrl,
    hops: [],
    finalUrl: row.oldUrl,
    finalStatus: 0,
    outcome: 'ok',
    htmlUrl: '',
    htmlStatus: null,
    indexable: null,
    canonical: '',
    title: '',
    h1: '',
    topicOverlap: null,
    issues: [],
    reason: '',
  }
  const flag = (
    code: string,
    severity: Finding['severity'],
    observation: string,
    verify: string,
  ) => {
    result.issues.push(code)
    if (result.outcome === 'ok') result.outcome = 'issues'
    findings.push(finding(code, row.oldUrl, observation, verify, severity))
  }
  const seen = new Set<string>()
  let current = row.oldUrl
  for (let n = 0; n <= 10; n++) {
    seen.add(current)
    const p = await prober.hop(current)
    result.finalStatus = p.status
    if (p.outcome === 'unverified' || p.outcome === 'blocked') {
      result.outcome = 'unverified'
      result.reason = p.reason || `HTTP_${p.status}`
      break
    }
    if (p.outcome !== 'redirect') break
    result.hops.push({ url: current, status: p.status, location: p.location })
    if (!p.location || seen.has(p.location) || n === 10) {
      result.outcome = 'unverified'
      result.reason = !p.location
        ? 'REDIRECT_WITHOUT_LOCATION'
        : seen.has(p.location)
          ? 'REDIRECT_LOOP'
          : 'REDIRECT_LIMIT'
      break
    }
    current = p.location
  }
  result.finalUrl = current
  if (result.outcome === 'unverified') {
    flag(
      'migration-unverified',
      'review',
      `Could not follow the redirect from the old URL (${result.reason}).`,
      'Request the old URL with curl -I and follow each Location header by hand.',
    )
    return { result, findings }
  }
  const first = result.hops[0]
  if (!first) {
    flag(
      'migration-not-redirected',
      'error',
      `The old URL answered HTTP ${result.finalStatus} without redirecting.`,
      'Request the old URL with curl -I and confirm the redirect rule is deployed for this exact path.',
    )
    return { result, findings }
  }
  const landsOnTarget = sameUrl(result.finalUrl, row.newUrl)
  if (!landsOnTarget)
    flag(
      'migration-wrong-target',
      'error',
      `Redirects end at ${result.finalUrl}, not the mapped ${row.newUrl}.`,
      'Compare the deployed redirect rule with the map row and fix whichever is wrong.',
    )
  if (result.hops.length > 1)
    flag(
      'migration-chain',
      'review',
      `${result.hops.length} redirect hops before the final URL; the map expects one.`,
      'Point the old URL straight at the final destination in the redirect rules.',
    )
  if (result.hops.some((h) => ![301, 308].includes(h.status)))
    flag(
      'migration-temporary-redirect',
      'review',
      `Redirect statuses ${result.hops.map((h) => h.status).join(', ')}; a permanent move should use 301 or 308.`,
      'Check the redirect rule type in the server, CDN or platform settings.',
    )
  if (result.finalStatus !== 200) {
    flag(
      'migration-target-error',
      'error',
      `The destination answered HTTP ${result.finalStatus}.`,
      'Open the destination URL and confirm the new page is published.',
    )
    return { result, findings }
  }
  try {
    const response = await prober.session.html(
      result.finalUrl,
      new URL(result.finalUrl).origin,
    )
    result.htmlUrl = response.url
    result.htmlStatus = response.status
    if (
      response.url !== result.finalUrl ||
      response.redirects.length ||
      classify(response.status) === 'blocked'
    ) {
      result.outcome = 'unverified'
      result.reason =
        classify(response.status) === 'blocked'
          ? `HTTP_${response.status}`
          : 'GET_REDIRECT'
      flag(
        'migration-unverified',
        'review',
        `Fetching the document returned HTTP ${response.status} at ${response.url}. The destination HTML could not be verified.`,
        'Check the full GET path from the old URL and compare it with HEAD.',
      )
      return { result, findings }
    }
    if (response.status !== 200) {
      flag(
        'migration-target-error',
        'error',
        `The destination returned HTTP ${response.status} when fetching the document.`,
        'Request the destination with GET and compare the response with HEAD.',
      )
      return { result, findings }
    }
    const page = inspectHtml(response)
    result.indexable = !isNoindex(page)
    result.canonical = page.canonicals[0] ?? ''
    result.title = page.title
    result.h1 = page.headings[0] ?? ''
    if (!result.indexable)
      flag(
        'migration-target-noindex',
        'error',
        'The destination carries a noindex directive.',
        'View the destination source and HTTP headers for robots meta or X-Robots-Tag.',
      )
    if (result.indexable && page.canonicals.length !== 1)
      flag(
        'migration-canonical-count',
        'review',
        `The destination declares ${page.canonicals.length} usable HTML canonical links.`,
        'Confirm the intended destination and check for a single self-canonical link in the HTML or an equivalent HTTP header.',
      )
    if (result.canonical && !sameUrl(result.canonical, page.url))
      flag(
        'migration-canonical-elsewhere',
        'review',
        `The destination's canonical points to ${result.canonical}.`,
        'Decide which URL should rank and make the redirect target and canonical agree.',
      )
    const before = snapshot.get(row.oldUrl)
    if (before) {
      result.topicOverlap = topicOverlap(before, `${result.title} ${result.h1}`)
      if (result.topicOverlap !== null && result.topicOverlap < minOverlap)
        flag(
          'migration-lost-topic',
          'review',
          `Only ${Math.round(result.topicOverlap * 100)}% of the old title's words ("${before.slice(0, 120)}") appear in the new title or H1.`,
          'Read both pages and confirm the destination covers the same topic; otherwise map the old URL to a closer page.',
        )
    }
  } catch (error) {
    result.reason = failure(error).code
    findings.push(
      finding(
        'migration-unverified',
        row.oldUrl,
        `Redirects were checked but the destination HTML could not be inspected (${result.reason}).`,
        'Open the destination in a browser and check its robots directives and canonical by hand.',
      ),
    )
    result.issues.push('migration-unverified')
    result.outcome = 'unverified'
  }
  return { result, findings }
}

async function migrationCheck(
  input: {
    csv?: string
    file?: string
    crawlId?: string
    maxRows?: number
    concurrency?: number
    minTopicOverlap?: number
  },
  ctx: RunContext,
) {
  const text = input.csv ?? (await readCsvFile(input.file ?? '', ctx))
  const maxRows = input.maxRows ?? 200
  const map = parseRedirectMap(text, maxRows)
  const reasons = [
    'Fetched HTML only; JavaScript was not executed. Nothing was changed on the site.',
    'Old URLs and destinations are checked with robots.txt rules and per-host pacing; private addresses are refused unless the operator allows them.',
  ]
  if (map.truncated)
    reasons.push(`Checked the first ${maxRows} rows of the redirect map.`)
  if (map.rejected.length)
    reasons.push(`${map.rejected.length} map rows were rejected; see rejected.`)
  let crawl: CrawlRecord | undefined
  const snapshot = new Map<string, string>()
  if (input.crawlId) {
    crawl = await loadCrawl(ctx, input.crawlId)
    for (const p of crawl.pages) {
      snapshot.set(p.url, p.title)
      if (p.redirectedFrom && !snapshot.has(p.redirectedFrom))
        snapshot.set(p.redirectedFrom, p.title)
    }
  } else
    reasons.push(
      'No pre-migration crawl was given, so topic loss and unmapped URLs were not checked.',
    )
  const prober = new Prober({
    ...ctx.network,
    maxRequests: Math.min(5000, map.rows.length * 8 + 20),
  })
  const results: RowResult[] = new Array(map.rows.length)
  const findings: Finding[] = []
  let next = 0
  const worker = async () => {
    while (next < map.rows.length) {
      const i = next++
      const out = await checkRow(
        map.rows[i] as RedirectRow,
        prober,
        snapshot,
        input.minTopicOverlap ?? 0.3,
      )
      results[i] = out.result
      findings.push(...out.findings)
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.min(input.concurrency ?? 4, map.rows.length) },
      worker,
    ),
  )
  let unmapped: string[] = []
  const unmappedChecked = !!crawl && !map.truncated && !map.rejected.length
  if (crawl && !unmappedChecked)
    reasons.push(
      'Map was truncated or included rejected rows. Unmapped pages were not checked.',
    )
  if (crawl && unmappedChecked) {
    const mapped = map.rows.map((r) => r.oldUrl)
    unmapped = crawl.pages
      .filter(
        (p) =>
          p.status >= 200 &&
          p.status < 300 &&
          p.indexable &&
          !mapped.some((m) => sameUrl(m, p.url)),
      )
      .map((p) => p.url)
      .sort()
    for (const u of unmapped.slice(0, 200))
      findings.push(
        finding(
          'migration-unmapped-url',
          u,
          'This indexable page from the pre-migration crawl has no row in the redirect map.',
          'Decide whether the URL keeps working at the same address or needs a redirect row.',
        ),
      )
    if (unmapped.length > 200)
      reasons.push(
        `${unmapped.length} unmapped URLs; findings list the first 200.`,
      )
  }
  const count = (o: RowResult['outcome']) =>
    results.filter((r) => r.outcome === o).length
  const issueCounts: Record<string, number> = {}
  for (const r of results)
    for (const c of r.issues) issueCounts[c] = (issueCounts[c] ?? 0) + 1
  const r = report(
    'site.migration-check',
    {
      rows: map.rows.length,
      summary: {
        ok: count('ok'),
        withIssues: count('issues'),
        unverified: count('unverified'),
        unmappedChecked,
        unmappedOldUrls: unmappedChecked ? unmapped.length : null,
        issues: issueCounts,
      },
      results,
      rejected: map.rejected.slice(0, 200),
      unmapped: unmapped.slice(0, 500),
    },
    [
      ...reasons,
      ...(count('unverified') ? ['Some rows could not be verified.'] : []),
    ],
    sortFindings(findings),
  )
  if (!map.rows.length) {
    r.coverage.status = 'unavailable'
    r.coverage.reasons.push('No valid rows in the redirect map.')
  }
  return r
}

const entry = z.union([
  url,
  z.strictObject({ url, title: z.string().max(500).optional() }),
])

async function migrationPlan(
  input: {
    oldUrls?: (string | PlanEntry)[]
    newUrls?: (string | PlanEntry)[]
    oldCrawlId?: string
    newCrawlId?: string
    minScore?: number
    limit?: number
  },
  ctx: RunContext,
) {
  const fromCrawl = async (id: string) =>
    (await loadCrawl(ctx, id)).pages
      .filter((p) => p.status >= 200 && p.status < 300)
      .map((p) => ({ url: p.url, title: p.title }))
  const list = (v: (string | PlanEntry)[] | undefined) =>
    (v ?? []).map((e) => (typeof e === 'string' ? { url: e } : e))
  const olds = input.oldCrawlId
      ? await fromCrawl(input.oldCrawlId)
      : list(input.oldUrls),
    news = input.newCrawlId
      ? await fromCrawl(input.newCrawlId)
      : list(input.newUrls)
  if (!olds.length || !news.length)
    throw new GwgError(
      'INVALID_INPUT',
      'Provide old URLs (oldUrls or oldCrawlId) and new URLs (newUrls or newCrawlId).',
    )
  const cap = 2000
  const reasons = [
    'A proposal only: review every pair before adding it to redirect rules. Nothing was applied.',
    'Identical old and new URLs appear in unchanged and are excluded from the proposed redirects.',
    'Scores combine URL path word overlap and, when both titles are known, title word overlap. Many old URLs may share one target.',
  ]
  if (olds.length > cap || news.length > cap)
    reasons.push(`Lists were capped at ${cap} URLs each.`)
  const titled = [...olds, ...news].some((e) => e.title)
  if (!titled)
    reasons.push(
      'No titles were supplied, so matching used URL paths only. Pass saved crawl IDs or titles for better matches.',
    )
  const plan = planRedirects(olds.slice(0, cap), news.slice(0, cap), {
    minScore: input.minScore,
  })
  const limit = input.limit ?? 500
  if (plan.pairs.length > limit)
    reasons.push(
      `Showing ${limit} of ${plan.pairs.length} pairs; the csv field has all of them.`,
    )
  const findings: Finding[] = plan.unmatchedOld
    .slice(0, 100)
    .map((u) =>
      finding(
        'migration-no-match',
        u.url,
        u.ambiguous
          ? `Multiple destinations tied at ${u.bestScore}. Check the host, path, query and page intent.`
          : `No new URL scored at least ${input.minScore ?? 0.35} (best ${u.bestScore}).`,
        'Pick a destination by hand, or decide the page is retired and should return 410.',
      ),
    )
  return report(
    'site.migration-plan',
    {
      oldCount: Math.min(cap, olds.length),
      newCount: Math.min(cap, news.length),
      counts: plan.counts,
      unchanged: plan.unchanged,
      pairs: plan.pairs.slice(0, limit),
      unmatchedOld: plan.unmatchedOld,
      unmatchedNew: plan.unmatchedNew.slice(0, 1000),
      csv: plan.csv,
    },
    reasons,
    findings,
  )
}

export const reports = [
  define({
    id: 'site.migration-check',
    category: 'site',
    requires: ['web', 'local-file', 'snapshots'],
    description:
      'Check a redirect map (old URL, new URL) against the live site: each old URL should 301 or 308 in one hop to its mapped page, which must answer 200, be indexable and self-canonical, and keep the old title topic. Flags wrong targets, chains, temporary redirects, broken or noindex targets, and pages from a saved pre-migration crawl missing from the map. The file and crawl are optional.',
    schema: z
      .strictObject({
        csv: z
          .string()
          .min(1)
          .max(2_000_000)
          .optional()
          .describe('Redirect map CSV text: old_url,new_url per line'),
        file: z
          .string()
          .min(1)
          .max(4096)
          .optional()
          .describe('Path to the redirect map CSV (CLI or --allow-files only)'),
        crawlId: crawlId.optional(),
        maxRows: z.number().int().min(1).max(500).optional(),
        concurrency: z.number().int().min(1).max(8).optional(),
        minTopicOverlap: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe(
            'Share of old title words the new title or H1 must keep (default 0.3)',
          ),
      })
      .refine((v) => !!v.file !== !!v.csv, {
        message: 'Provide exactly one of file or csv.',
      }),
    run: migrationCheck,
  }),
  define({
    id: 'site.migration-plan',
    category: 'site',
    requires: ['snapshots'],
    description:
      'Propose a redirect map from old and new URL lists (or two saved crawls) by URL path and title similarity, with a confidence per pair and lists of old and new URLs left unmatched. A proposal only; nothing is applied. Saved crawls are optional.',
    schema: z
      .strictObject({
        oldUrls: z.array(entry).max(5000).optional(),
        newUrls: z.array(entry).max(5000).optional(),
        oldCrawlId: crawlId.optional(),
        newCrawlId: crawlId.optional(),
        minScore: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe('Lowest score kept as a pair (default 0.35)'),
        limit: z.number().int().min(1).max(5000).optional(),
      })
      .refine((v) => !!v.oldUrls?.length !== !!v.oldCrawlId, {
        message: 'Provide exactly one of oldUrls or oldCrawlId.',
      })
      .refine((v) => !!v.newUrls?.length !== !!v.newCrawlId, {
        message: 'Provide exactly one of newUrls or newCrawlId.',
      }),
    run: migrationPlan,
  }),
]
