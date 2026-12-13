import {
  CrawlSession,
  crawlCore,
  incompleteResponse,
  robotsBody,
  robotsUnavailable,
} from '../crawl.js'
import type { Page } from '../html.js'
import {
  coverageGaps,
  type Finding,
  failure,
  GwgError,
  report,
  webUrl,
} from '../model.js'
import { Network } from '../network.js'
import { pagespeedKey } from '../providers/google-key.js'
import { providerJson } from '../providers/http.js'
import {
  analyzeCrawlerResponses,
  CRAWLERS,
  crawlerPolicy,
  type ResponseSample,
  responseUrl,
} from './crawler-responses.js'
import { template } from './path-template.js'
import type { RunContext } from './shared.js'
import { compactPage } from './technical-crawl.js'

export async function auditUrls(input: { urls: string[] }, ctx: RunContext) {
  const urls = [...new Set(input.urls.map((u) => webUrl(u)))]
  const session = new CrawlSession({
    ...ctx.network,
    maxRequests:
      ctx.network?.maxRequests ??
      6 * (urls.length + new Set(urls.map((u) => new URL(u).origin)).size),
  })
  const pages: (ReturnType<typeof compactPage> & {
      noindex: boolean
      titleLength: number
      descriptionLength: number
      canonicalCount: number
    })[] = [],
    failures: { url: string; code: string; message: string }[] = [],
    findings: Finding[] = []
  const gaps = new Set<string>()
  for (const url of urls) {
    try {
      const page = await session.page(url, new URL(url).origin)
      if (incompleteResponse(page.status))
        gaps.add(
          'Some HTTP responses may not contain the requested content. Inspect page status codes.',
        )
      for (const gap of page.truncated) gaps.add(gap)
      const compact = compactPage(page)
      pages.push({
        ...compact,
        indexable: page.status === 200 && compact.indexable,
        noindex: !compact.indexable,
        titleLength: [...page.title].length,
        descriptionLength: [...page.description].length,
        canonicalCount: page.canonicals.length,
      })
      findings.push(
        ...page.findings.filter(
          (f) => page.status === 200 || f.code === 'http-error',
        ),
      )
    } catch (error) {
      failures.push({ url, ...failure(error) })
    }
  }
  const reasons = [...session.policyNotes, ...gaps]
  if (failures.length)
    reasons.push('Some URLs could not be inspected; see failures.')
  const result = report(
    'site.url-batch',
    {
      pages,
      failures,
      attempted: urls.length,
      duplicateInputs: input.urls.length - urls.length,
    },
    reasons,
    findings,
    ['Fetched HTML only; JavaScript was not executed.'],
  )
  if (!pages.length) result.coverage.status = 'unavailable'
  return result
}

export { CRAWLERS } from './crawler-responses.js'

export async function crawlerRules(
  input: {
    url: string
    paths?: string[]
    robotsText?: string
    responseSample?: ResponseSample
  },
  ctx: RunContext,
) {
  const origin = new URL(webUrl(input.url)).origin
  const sample = input.responseSample
  const endpoint = `${origin}/robots.txt`
  const supplied = input.robotsText !== undefined
  const now = ctx.now ?? new Date()
  const paths = (input.paths?.length ? input.paths : ['/']).map((p) => {
    if (!sample) return webUrl(p, origin)
    try {
      const full = /^\/(?!\/)/.test(p) ? origin + p : p
      return responseUrl(full).href
    } catch {
      throw new GwgError(
        'INVALID_INPUT',
        'Use absolute HTTP(S) URLs or paths starting with /. Exclude fragments, credentials, spaces and dot segments.',
      )
    }
  })
  if (paths.some((p) => new URL(p).origin !== origin))
    throw new GwgError(
      'INVALID_INPUT',
      'Each path must share the robots.txt origin. Run site.bot-access separately for another scheme, host or port.',
    )
  function compare(policy?: ReturnType<typeof crawlerPolicy>) {
    if (!sample) return
    try {
      return analyzeCrawlerResponses(
        CRAWLERS.flatMap(([agent]) =>
          paths.map((url) => ({
            agent,
            url,
            allowed: policy?.isAllowed(url, agent) ?? null,
          })),
        ),
        sample,
        now,
      )
    } catch (error) {
      throw new GwgError(
        'INVALID_INPUT',
        error instanceof Error ? error.message : 'Check the HTTP sample.',
      )
    }
  }
  // Validate every observation before acquiring even the public policy.
  const unknown = compare()
  const reasons: string[] = []
  let body = ''
  let robotsStatus: number | null = null
  let usable = false
  try {
    if (input.robotsText !== undefined) {
      if (
        !input.robotsText.trim() ||
        Buffer.byteLength(input.robotsText) > 512000
      )
        throw new GwgError(
          'INVALID_INPUT',
          'Paste a complete nonblank robots.txt of up to 500 KiB.',
        )
      body = robotsBody({ body: input.robotsText, headers: {} })
      usable = true
    } else {
      const network = new Network({ ...ctx.network, maxRequests: 10 })
      const response = await network.get(
        endpoint,
        512000,
        async (t) => new URL(t).origin === origin,
      )
      robotsStatus = response.status
      if (response.status === 200) {
        body = robotsBody(response)
        usable = true
      } else if (robotsUnavailable(response.status)) {
        reasons.push(
          'No robots.txt rules were available (HTTP ' +
            response.status +
            '). ' +
            (sample
              ? 'Permission for supplied responses is unknown.'
              : 'The evaluator assumes no restrictions.'),
        )
      } else
        throw new GwgError(
          'ROBOTS_UNAVAILABLE',
          'robots.txt returned HTTP ' +
            response.status +
            '; crawlers typically pause or assume full disallow.',
        )
    }
  } catch (error) {
    if (!sample) throw error
    reasons.push(
      'No usable robots.txt policy. Permission is unknown. Check the origin and supply a complete copy to compare the recorded responses.',
    )
  }
  const policy = usable || !sample ? crawlerPolicy(endpoint, body) : undefined
  const http = policy ? compare(policy) : unknown
  const groups = new Set(
    [...body.matchAll(/^\s*user-agent\s*:\s*(\S+)/gim)].map((m) =>
      (m[1] ?? '').toLowerCase(),
    ),
  )
  const crawlers = CRAWLERS.map(([agent, purpose]) => ({
    agent,
    purpose,
    specificGroup: groups.has(agent.toLowerCase()),
    paths: paths.map((u) => ({
      url: u,
      allowed: policy?.isAllowed(u, agent) ?? null,
      line: policy?.getMatchingLineNumber(u, agent) ?? 0,
    })),
  }))
  const findings: Finding[] = []
  for (const c of crawlers)
    for (const p of c.paths)
      if (p.allowed === false && c.purpose !== 'ai-training')
        findings.push({
          code:
            c.purpose === 'search'
              ? 'search-crawler-blocked'
              : 'ai-crawler-blocked',
          severity: c.purpose === 'search' ? 'error' : 'review',
          url: p.url,
          observation: `${c.agent} (${c.purpose}) is disallowed${p.line > 0 ? ` by robots.txt line ${p.line}` : ''}.`,
          verify:
            'Confirm the intended policy for this path. Check actual fetches, indexing and citations separately.',
        })
  const sitemaps = policy?.getSitemaps() ?? []
  if (sitemaps.length > 50)
    reasons.push('Only the first 50 declared sitemaps are shown.')
  const notes = [
    'robots.txt is advisory. The selected rules describe policy for each token. They cannot establish identity, indexing or citation.',
  ]
  if (supplied)
    notes.push(
      'Evaluated the supplied policy copy locally. No live policy or page request was made.',
    )
  if (http) {
    notes.push(
      'Compare recorded GET responses against the selected policy. It may differ from the policy at request time. Each token and exact URL defines a pair.',
      'Denials include HTTP 401, 403 and 451. Rate limits, redirects and server errors are separate. Mixed pairs have both a 2xx and a denial.',
      http.source === 'fixture'
        ? 'Fictional responses for an exercise only. No real crawler activity is established.'
        : http.source === 'log'
          ? 'Supplied log rows contain unverified crawler claims. Use site.ai-bot-fetches with verify enabled for verified coverage.'
          : 'Probe responses describe the test client only. Real crawler access remains unknown.',
    )
    const first = http.rows.find((r) => r.allowedButDenied)
    if (first)
      findings.push({
        code: 'crawler-response-denied',
        severity: 'review',
        url: `${origin}/`,
        observation: `${http.source} sample: ${http.summary.allowedButDenied} denial(s) on ${http.summary.allowedButDeniedPairs} allowed crawler and URL pair(s). Source row ${first.index + 1} reported HTTP ${first.status} for ${first.agent}.`,
        verify:
          'Check the original row, identity, policy date and intended access. Compare server and CDN responses for this exact URL before editing robots.txt.',
      })
    if (http.summary.mixedPairs)
      notes.push(
        'Some pairs have both successful and denied responses. Review their timestamps before inferring a persistent problem.',
      )
  } else
    notes.push(
      'No HTTP observations for the requested paths. Actual crawler access remains unknown.',
    )
  return report(
    'site.bot-access',
    {
      robots: endpoint,
      robotsStatus,
      policySource: supplied ? 'supplied' : 'web',
      policyAvailable: usable,
      ...(http ? { http } : {}),
      declaredGroups: [...groups].sort(),
      sitemaps: sitemaps.slice(0, 50),
      crawlers,
    },
    reasons,
    findings,
    notes,
  )
}

export { serverLogs } from './deep-render-logs.js'

const words = (text: string) => text.toLowerCase().split(/\W+/).filter(Boolean)
function shingles(text: string) {
  const w = words(text),
    out = new Set<string>()
  for (let i = 0; i + 5 <= w.length && out.size < 3000; i++)
    out.add(w.slice(i, i + 5).join(' '))
  return out
}
function similarity(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const x of a) if (b.has(x)) shared++
  return shared / (a.size + b.size - shared)
}

export { template }

export async function pseoAudit(
  input: {
    url: string
    maxPages?: number
    maxDepth?: number
    seedSitemaps?: boolean
    minGroup?: number
    thinWords?: number
  },
  ctx: RunContext,
) {
  const crawl = await crawlCore({
    url: input.url,
    maxPages: input.maxPages ?? 60,
    maxDepth: input.maxDepth,
    seedSitemaps: input.seedSitemaps ?? true,
    keepText: true,
    ...ctx.network,
  })
  const data = crawl.result.data as { start: string; pages: Page[] }
  const reasons = coverageGaps(crawl.result.coverage)
  const minGroup = input.minGroup ?? 3,
    thin = input.thinWords ?? 200
  const groups = new Map<string, Page[]>()
  for (const p of data.pages)
    if (p.status === 200) {
      const t = template(p.url)
      groups.set(t, [...(groups.get(t) ?? []), p])
    }
  const findings: Finding[] = []
  const templates = [...groups]
    .filter(([, pages]) => pages.length >= minGroup)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([pattern, pages]) => {
      pages.sort((a, b) => a.url.localeCompare(b.url))
      const sets = pages.map((p) => shingles(p.text ?? ''))
      const pairs: { a: string; b: string; similarity: number }[] = []
      for (let i = 0; i < pages.length; i++)
        for (let j = i + 1; j < pages.length; j++) {
          const s = similarity(sets[i] as Set<string>, sets[j] as Set<string>)
          if (s >= 0.8)
            pairs.push({
              a: (pages[i] as Page).url,
              b: (pages[j] as Page).url,
              similarity: Math.round(s * 100) / 100,
            })
        }
      pairs.sort(
        (x, y) => y.similarity - x.similarity || x.a.localeCompare(y.a),
      )
      for (const p of pairs.slice(0, 50))
        findings.push({
          code: 'near-duplicate',
          severity: 'review',
          url: p.b,
          observation: `${Math.round(p.similarity * 100)}% of 5-word sequences match ${p.a}.`,
          verify:
            'Compare the two pages; add unique data per page or consolidate with a canonical/redirect.',
        })
      const dupes = (key: 'title' | 'description') => {
        const m = new Map<string, string[]>()
        for (const p of pages)
          if (p[key]) m.set(p[key], [...(m.get(p[key]) ?? []), p.url])
        return [...m.values()].filter((u) => u.length > 1)
      }
      const dupTitles = dupes('title'),
        dupDescriptions = dupes('description')
      for (const urls of dupDescriptions)
        for (const u of urls)
          findings.push({
            code: 'duplicate-description',
            severity: 'review',
            url: u,
            observation: `Meta description shared by ${urls.length} pages in ${pattern}.`,
            verify:
              'Generate the description from page-specific fields in the template.',
          })
      const thinPages = pages.filter((p) => p.wordCount < thin)
      for (const p of thinPages)
        findings.push({
          code: 'thin-page',
          severity: 'review',
          url: p.url,
          observation: `${p.wordCount} visible words in fetched HTML (threshold ${thin}).`,
          verify:
            'Check the rendered page; if it is genuinely thin, add unique content or noindex it.',
        })
      const noCanonical = pages.filter((p) => !p.canonicals.length)
      for (const p of noCanonical)
        findings.push({
          code: 'canonical-missing',
          severity: 'review',
          url: p.url,
          observation: 'Templated page declares no canonical URL.',
          verify:
            'Add a self-referencing canonical in the template unless a different canonical is intended.',
        })
      const words = pages.map((p) => p.wordCount).sort((a, b) => a - b)
      return {
        pattern,
        pages: pages.length,
        medianWords: words[Math.floor(words.length / 2)] ?? 0,
        nearDuplicatePairs: pairs.length,
        duplicateTitleGroups: dupTitles.length,
        duplicateDescriptionGroups: dupDescriptions.length,
        thinPages: thinPages.length,
        missingCanonical: noCanonical.length,
        examples: pages.slice(0, 3).map((p) => p.url),
      }
    })
  for (const p of data.pages) delete p.text
  if (!templates.length)
    reasons.push(
      `No URL pattern had ${minGroup} or more crawled pages. Increase maxPages or seed from sitemaps.`,
    )
  const notes = [
    ...(crawl.result.coverage.notes ?? []),
    'Templates are inferred from URL paths. Similarity uses fetched HTML text, including shared navigation and footer text.',
  ]
  const result = report(
    'site.template-audit',
    { start: data.start, pagesCrawled: data.pages.length, templates },
    reasons,
    findings,
    notes,
  )
  if (!data.pages.length) result.coverage.status = 'unavailable'
  return result
}

const LAB = [
  ['first-contentful-paint', 'fcpMs'],
  ['largest-contentful-paint', 'lcpMs'],
  ['total-blocking-time', 'tbtMs'],
  ['cumulative-layout-shift', 'cls'],
  ['speed-index', 'speedIndexMs'],
  ['server-response-time', 'ttfbMs'],
] as const
const FIELD = [
  ['LARGEST_CONTENTFUL_PAINT_MS', 'lcpMs', 2500, 4000],
  ['INTERACTION_TO_NEXT_PAINT', 'inpMs', 200, 500],
  ['CUMULATIVE_LAYOUT_SHIFT_SCORE', 'cls', 0.1, 0.25],
  ['FIRST_CONTENTFUL_PAINT_MS', 'fcpMs', 1800, 3000],
  ['EXPERIMENTAL_TIME_TO_FIRST_BYTE', 'ttfbMs', 800, 1800],
] as const

export async function performance(
  input: { urls: string[]; strategies?: ('mobile' | 'desktop')[] },
  ctx: RunContext,
) {
  const key = pagespeedKey(ctx.env)
  const reasons: string[] = key
    ? []
    : [
        'No PAGESPEED_API_KEY or GOOGLE_API_KEY set; keyless PageSpeed Insights quota is small and may refuse requests.',
      ]
  const findings: Finding[] = []
  const results: unknown[] = []
  const usable = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n >= 0
  const strategies = new Set(input.strategies ?? ['mobile', 'desktop'])
  let observed = 0
  for (const url of new Set(input.urls.map((raw) => webUrl(raw)))) {
    for (const strategy of strategies) {
      const q = new URLSearchParams({ url, strategy, category: 'performance' })
      if (key) q.set('key', key)
      try {
        const data = await providerJson({
          provider: 'PageSpeed Insights',
          url: `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${q}`,
          fetch: ctx.fetch,
          maxBytes: 20_000_000,
          timeoutMs: 120000,
        })
        const lh = (data.lighthouseResult ?? {}) as {
          runtimeError?: unknown
          categories?: { performance?: { score?: number } }
          audits?: Record<string, { numericValue?: number }>
        }
        const lab: Record<string, number | null> = {}
        for (const [audit, name] of LAB) {
          const v = lh.audits?.[audit]?.numericValue
          lab[name] =
            !lh.runtimeError && usable(v) ? Math.round(v * 1000) / 1000 : null
        }
        type Experience = {
          metrics?: Record<string, { percentile?: number; category?: string }>
          origin_fallback?: boolean
          originFallback?: boolean
        }
        const page = (data.loadingExperience ?? {}) as Experience
        const origin = (data.originLoadingExperience ?? {}) as Experience
        const hasSample = (v: Experience) =>
          FIELD.some(([k]) => usable(v.metrics?.[k]?.percentile))
        const useOrigin = !hasSample(page) && hasSample(origin)
        const le = useOrigin ? origin : page
        const fallback =
          useOrigin || le.origin_fallback === true || le.originFallback === true
        if (fallback)
          reasons.push(
            `Only origin-level field data is available for ${url} (${strategy}).`,
          )
        const field: Record<string, { p75: number; category: string } | null> =
          {}
        for (const [metric, name, good, poor] of FIELD) {
          const m = le.metrics?.[metric]
          if (!usable(m?.percentile)) {
            field[name] = null
            continue
          }
          const p75 = name === 'cls' ? m.percentile / 100 : m.percentile
          field[name] = { p75, category: String(m.category ?? '') }
          if (p75 > good)
            findings.push({
              code: 'cwv-field',
              severity: p75 > poor ? 'error' : 'review',
              url: fallback ? new URL(url).origin : url,
              observation: `${strategy} field ${name} p75 is ${p75} (${p75 > poor ? 'poor' : 'needs improvement'}; good is <= ${good}).${fallback ? ' Origin-level data.' : ''}`,
              verify:
                'Reproduce with the PageSpeed Insights diagnostics for this URL and fix the largest contributors first.',
            })
        }
        const hasField = Object.values(field).some(Boolean)
        const rawScore = lh.categories?.performance?.score
        const score =
          !lh.runtimeError && usable(rawScore) && rawScore <= 1
            ? Math.round(rawScore * 100)
            : null
        const hasLab =
          score !== null || Object.values(lab).some((v) => v !== null)
        if (hasField || hasLab) observed++
        if (!hasLab)
          reasons.push(`No usable Lighthouse results for ${url} (${strategy}).`)
        if (hasField && (!field.lcpMs || !field.inpMs || !field.cls))
          reasons.push(
            `At least one core field metric is missing for ${url} (${strategy}).`,
          )
        if (!hasField)
          reasons.push(
            `No Chrome UX Report field data for ${url} (${strategy}).`,
          )
        results.push({
          url,
          strategy,
          score,
          lab,
          field,
          fieldScope: hasField ? (fallback ? 'origin' : 'url') : 'none',
        })
      } catch (error) {
        results.push({ url, strategy, error: failure(error) })
        reasons.push(`PageSpeed Insights failed for ${url} (${strategy}).`)
      }
    }
  }
  const result = report(
    'site.pagespeed',
    { results, observed },
    reasons,
    findings,
    [
      'Lab results describe one simulated load. Field data describes the 28-day Chrome UX Report p75. An origin fallback cannot establish the performance of a single URL.',
    ],
  )
  if (!observed) result.coverage.status = 'unavailable'
  return result
}
