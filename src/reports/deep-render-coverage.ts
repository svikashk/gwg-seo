import { CrawlSession, seedFromSitemaps } from '../crawl.js'
import { type Finding, report, webUrl } from '../model.js'
import { crawlerProduct } from './crawler-product.js'
import { responseOutcome, responseUrl } from './crawler-responses.js'
import {
  AI_FAMILIES,
  ClaimTracker,
  ROBOTS_TOKENS,
  readLog,
} from './deep-render-logs.js'
import { verifyCrawlers } from './deep-render-verify.js'
import type { RunContext } from './shared.js'

export type CoverageInput = {
  file: string
  url: string
  maxBytes?: number
  verify?: boolean
  readFrom?: 'start' | 'end'
  maxPages?: number
}

type Hit = { hits: number; lastDay: string; statuses: Map<string, number> }

function requestToken(ua: string, family: string) {
  const product = crawlerProduct(ua)?.product
  return ROBOTS_TOKENS[family]?.find((token) => token.toLowerCase() === product)
}
// Count rejected AI-like labels as unknown, never as attributable traffic.
const possibleAI =
  /gptbot|oai-searchbot|chatgpt-user|claudebot|claude-searchbot|claude-user|anthropic|perplexity|applebot|ccbot|bytespider|meta-external|facebookexternalhit|amazonbot/i

export async function aiBotCoverage(input: CoverageInput, ctx: RunContext) {
  const start = webUrl(input.url),
    origin = new URL(start).origin
  const reasons: string[] = []
  // Read the log first: it fails fast on permissions and bad files.
  const tracker = new ClaimTracker()
  const raw: {
    family: string
    ip: string
    path: string
    query: string
    token: string
    method?: string
    day: string
    status: string
  }[] = []
  let rawCapped = false,
    truncated = 0,
    unknownToken = 0,
    outsideHost = 0,
    missingHost = 0,
    unknownMethod = 0
  const read = await readLog(
    input.file,
    input.maxBytes,
    ctx,
    (e) => {
      if (!e.family || !AI_FAMILIES.includes(e.family)) {
        if (
          (!e.family || e.family === 'Other bots') &&
          possibleAI.test(e.agent)
        )
          unknownToken++
        return
      }
      if (e.host && e.host !== new URL(origin).host) {
        outsideHost++
        return
      }
      if (!e.host) missingHost++
      if (!e.method) unknownMethod++
      if (e.truncated) {
        truncated++
        return
      }
      const token = requestToken(e.agent, e.family)
      if (!token) {
        unknownToken++
        return
      }
      if (raw.length >= 2_000_000) {
        rawCapped = true
        return
      }
      raw.push({
        family: e.family,
        ip: e.ip,
        path: e.path,
        query: e.query,
        method: e.method,
        token,
        day: e.day,
        status: e.status,
      })
      if (input.verify) tracker.add(e.family, e.ip)
    },
    input.readFrom,
  )
  reasons.push(...read.reasons)
  if (unknownToken)
    reasons.push(
      `${unknownToken} entries lacked a single recognized AI request token. Ambiguous claims, embedded labels and usage controls do not count as fetches.`,
    )
  if (outsideHost)
    reasons.push(
      `${String(outsideHost)} AI requests for another host were excluded.`,
    )
  if (missingHost)
    reasons.push(
      `${String(missingHost)} AI requests have no host field. Use a single-host log for this report.`,
    )
  if (unknownMethod)
    reasons.push(
      `${String(unknownMethod)} AI requests had no method and cannot establish a successful GET.`,
    )
  if (tracker.capped)
    reasons.push('Verification was limited to 20,000 addresses per family.')
  if (truncated)
    reasons.push(
      `Skipped ${truncated} requests with long targets to avoid joining on a truncated path.`,
    )
  if (rawCapped)
    reasons.push('Only the first 2,000,000 AI-crawler requests were analyzed.')
  let verdicts: Map<string, Map<string, string>> | undefined
  if (input.verify) {
    const v = await verifyCrawlers(tracker.claims, { fetch: ctx.fetch })
    verdicts = v.verdicts
    reasons.push(
      ...v.reasons,
      'Only verified requests count as fetches. Families with no published ranges or reverse-DNS domain (for example Anthropic, Common Crawl, Meta, ByteDance) cannot be verified and are excluded; rerun without verify to include their claimed requests.',
    )
  } else
    reasons.push(
      'User agents were not verified; spoofed requests may be counted. Use verify: true for verified-only coverage.',
    )
  const session = new CrawlSession(ctx.network)
  const seeds = await seedFromSitemaps(session, start, origin, reasons)
  const maxPages = input.maxPages ?? 2000
  const sitemapPaths = new Map<string, string>()
  for (const u of seeds.urls.slice(0, maxPages)) {
    const parsed = new URL(u)
    if (parsed.origin === origin)
      sitemapPaths.set(parsed.pathname + parsed.search, u)
  }
  if (seeds.urls.length > maxPages)
    reasons.push(`Compared the first ${maxPages} sitemap URLs.`)
  let policy: Awaited<ReturnType<CrawlSession['policy']>> | undefined
  try {
    policy = await session.policy(start)
    if (session.policyNotes.size) {
      policy = undefined
      reasons.push(
        'No published robots policy was available. Denials cannot be matched to an allowance.',
      )
    }
  } catch {
    reasons.push(
      'robots.txt could not be read, so robots comparisons are omitted.',
    )
  }
  const byFamily = new Map<
    string,
    {
      requests: number
      pages: Map<string, Hit>
      attempted: Set<string>
      statuses: Map<string, number>
      lastDay: string
      disallowedHits: number
      disallowedSample: Set<string>
    }
  >()
  // Count only exact, in-sitemap GET targets. Keep verification failures
  // out of both the HTTP comparison and the fetch numerator.
  const policyRows = new Map<
    string,
    {
      agent: string
      url: string
      allowed: boolean | null
      requests: number
      denied: number
      rateLimited: number
      ok200: number
      lastDeniedDay: string
    }
  >()
  let counted = 0,
    excluded = 0
  for (const r of raw) {
    if (verdicts && verdicts.get(r.family)?.get(r.ip) !== 'verified') {
      excluded++
      continue
    }
    counted++
    const f = byFamily.get(r.family) ?? {
      requests: 0,
      pages: new Map(),
      attempted: new Set<string>(),
      statuses: new Map(),
      lastDay: '',
      disallowedHits: 0,
      disallowedSample: new Set<string>(),
    }
    f.requests++
    f.statuses.set(r.status, (f.statuses.get(r.status) ?? 0) + 1)
    if (r.day > f.lastDay) f.lastDay = r.day
    const key = r.path + (r.query ? `?${r.query}` : '')
    if (sitemapPaths.has(key)) f.attempted.add(key)
    if (sitemapPaths.has(key) && r.method === 'GET' && r.status === '200') {
      const h = f.pages.get(key) ?? {
        hits: 0,
        lastDay: '',
        statuses: new Map(),
      }
      h.hits++
      if (r.day > h.lastDay) h.lastDay = r.day
      h.statuses.set(r.status, (h.statuses.get(r.status) ?? 0) + 1)
      f.pages.set(key, h)
    }
    if (
      r.method === 'GET' &&
      sitemapPaths.has(key) &&
      Number(r.status) >= 200
    ) {
      const url = sitemapPaths.get(key) as string
      const id = `${r.token} ${key}`
      const row = policyRows.get(id) ?? {
        agent: r.token,
        url,
        allowed: policy?.isAllowed(url, r.token) ?? null,
        requests: 0,
        denied: 0,
        rateLimited: 0,
        ok200: 0,
        lastDeniedDay: '',
      }
      row.requests++
      const outcome = responseOutcome(Number(r.status))
      if (outcome === 'denied') {
        row.denied++
        if (r.day > row.lastDeniedDay) row.lastDeniedDay = r.day
      }
      if (outcome === 'rateLimited') row.rateLimited++
      if (r.status === '200') row.ok200++
      policyRows.set(id, row)
    }
    if (policy) {
      let target: string | undefined
      try {
        if (key.startsWith('/') && !key.startsWith('//'))
          target = responseUrl(origin + key).href
      } catch {}
      if (target && policy.isAllowed(target, r.token) === false) {
        f.disallowedHits++
        if (f.disallowedSample.size < 10) f.disallowedSample.add(r.path)
      }
    }
    byFamily.set(r.family, f)
  }
  if (verdicts && excluded)
    reasons.push(
      `${excluded} AI-crawler requests were excluded because they were spoofed or unverifiable.`,
    )
  const findings: Finding[] = []
  const compared = [...policyRows.values()]
  const deniedOnAllowed = compared.filter(
    (row) => row.allowed === true && row.denied > 0,
  )
  const httpEvidence = {
    requests: compared.reduce((n, r) => n + r.requests, 0),
    pairs: compared.length,
    unknownPolicy: compared
      .filter((row) => row.allowed === null)
      .reduce((n, r) => n + r.requests, 0),
    denied: compared.reduce((n, r) => n + r.denied, 0),
    rateLimited: compared.reduce((n, r) => n + r.rateLimited, 0),
    allowedButDenied: policy
      ? deniedOnAllowed.reduce((n, r) => n + r.denied, 0)
      : null,
    allowedButDeniedPairs: policy ? deniedOnAllowed.length : null,
    alsoFetched: policy
      ? deniedOnAllowed.filter((row) => row.ok200 > 0).length
      : null,
    sample: deniedOnAllowed
      .sort(
        (a, b) =>
          b.denied - a.denied ||
          a.agent.localeCompare(b.agent) ||
          a.url.localeCompare(b.url),
      )
      .slice(0, 50),
  }
  if (deniedOnAllowed.length > 50)
    reasons.push(
      'First 50 denied pairs on allowed paths shown, by denial count.',
    )
  if (deniedOnAllowed.length)
    findings.push({
      code: 'crawler-response-denied',
      severity: 'review',
      url: start,
      observation: `${httpEvidence.allowedButDenied} denied GETs on ${deniedOnAllowed.length} allowed crawler and sitemap URL pairs in the ${input.verify ? 'verified' : 'unverified'} sample. ${httpEvidence.alsoFetched} pairs also recorded HTTP 200.`,
      verify:
        'Inspect httpEvidence.sample, compare request dates with the policy in force and verify the client before changing access.',
    })
  const families = AI_FAMILIES.map((family) => {
    const f = byFamily.get(family)
    const tokens = ROBOTS_TOKENS[family] ?? []
    const robots = policy
      ? Object.fromEntries(
          tokens.map((t) => [
            t,
            policy?.isAllowed(start, t) !== false ? 'allowed' : 'disallowed',
          ]),
        )
      : {}
    if (!f)
      return {
        family,
        requests: 0,
        sitemapPagesFetched: 0,
        sitemapPagesRequested: 0,
        coverage: sitemapPaths.size && counted ? 0 : null,
        lastDay: '',
        statuses: {},
        robotsForStart: robots,
      }
    const errors = [...f.statuses]
      .filter(([s]) => s === '401' || s === '403' || s === '429' || s >= '500')
      .reduce((a, [, n]) => a + n, 0)
    const coverage = sitemapPaths.size ? f.pages.size / sitemapPaths.size : 0
    if (f.requests >= 5 && errors / f.requests >= 0.2)
      findings.push({
        code: 'ai-bot-errors',
        severity: 'error',
        url: start,
        observation: `${errors} of ${f.requests} ${family} requests got 401/403/429/5xx responses.`,
        verify:
          'Check CDN, firewall and bot-protection rules for this crawler; decide whether the block is intended.',
      })
    if (f.disallowedHits)
      findings.push({
        code: 'ai-bot-ignores-robots',
        severity: 'review',
        url: start,
        observation: `${f.disallowedHits} ${family} requests matched a restriction for their own crawler token in the current robots.txt (e.g. ${[...f.disallowedSample].slice(0, 3).join(', ')}).`,
        verify:
          'Confirm the requests are verified (rerun with verify: true), that robots.txt was in place at the time, and that the path rules match; then report or block at the CDN.',
      })
    return {
      family,
      requests: f.requests,
      sitemapPagesFetched: f.pages.size,
      sitemapPagesRequested: f.attempted.size,
      coverage: sitemapPaths.size ? Math.round(coverage * 1000) / 1000 : null,
      lastDay: f.lastDay,
      statuses: Object.fromEntries(
        [...f.statuses].sort((a, b) => b[1] - a[1]).slice(0, 10),
      ),
      robotsForStart: robots,
      disallowedHits: f.disallowedHits,
    }
  })
  const pages = [...sitemapPaths]
    .map(([key, url]) => {
      const fetchedBy = AI_FAMILIES.flatMap((family) => {
        const h = byFamily.get(family)?.pages.get(key)
        return h
          ? [
              {
                family,
                hits: h.hits,
                lastDay: h.lastDay,
                statuses: Object.fromEntries(h.statuses),
              },
            ]
          : []
      })
      return { url, fetchedBy }
    })
    .sort(
      (a, b) =>
        a.fetchedBy.length - b.fetchedBy.length || a.url.localeCompare(b.url),
    )
  const never = pages.filter((p) => !p.fetchedBy.length)
  if (sitemapPaths.size && never.length && counted)
    findings.push({
      code: 'ai-bot-never-fetched',
      severity: 'review',
      url: start,
      observation: `${never.length} of ${sitemapPaths.size} sitemap URLs have no matching HTTP 200 GET from an included AI crawler token in this log (e.g. ${never
        .slice(0, 3)
        .map((p) => p.url)
        .join(', ')}).`,
      verify:
        'Check the log covers enough days, that these pages are linked and allowed in robots.txt, and that they render without JavaScript.',
    })
  const result = report(
    'site.ai-bot-fetches',
    {
      start,
      log: {
        lines: read.lines,
        parsed: read.parsed,
        aiRequests: raw.length,
        counted,
        excluded,
        outsideHost,
        unknownMethod,
        unknownToken,
        missingHost,
        missingUserAgent: read.missingAgent,
        readFrom: read.readFrom,
        clipped: read.clipped,
      },
      httpEvidence,
      verified: input.verify === true,
      evidence: input.verify ? 'verified-request' : 'user-agent-claim',
      fetchDefinition:
        'GET with status 200, a recognized AI crawler token and an exact sitemap path and query. A log entry alone cannot establish that a crawler read, indexed or cited a page.',
      sitemap: { sitemaps: seeds.sitemaps, pages: sitemapPaths.size },
      families,
      neverFetched: {
        count: counted ? never.length : null,
        sample: counted ? never.slice(0, 200).map((p) => p.url) : [],
      },
      pages: pages.filter((p) => p.fetchedBy.length).slice(0, 500),
    },
    [
      'A log only shows requests that reached this server; CDN-cached or edge-blocked requests may be missing.',
      ...reasons,
    ],
    findings,
    [
      'HTTP evidence uses GET responses for exact sitemap URLs and one recognized product token per request. Current policy may differ from the policy on the logged day. Only status 200 counts as a fetch.',
    ],
  )
  if (!counted)
    result.coverage.reasons.push(
      'No eligible AI requests remained. The log cannot establish fetch coverage.',
    )
  if (!counted || !sitemapPaths.size) result.coverage.status = 'unavailable'
  if (pages.filter((p) => p.fetchedBy.length).length > 500)
    result.coverage.reasons.push('Page table capped at 500 fetched pages.')
  return result
}
