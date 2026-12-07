import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { CrawlSession, crawlCore } from '../crawl.js'
import type { Page } from '../html.js'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import { Network } from '../network.js'
import { credential, providerJson } from '../providers/http.js'
import type { RunContext } from './shared.js'
import { compactPage } from './technical-crawl.js'

const robotsParser: typeof import('robots-parser').default = createRequire(
  import.meta.url,
)('robots-parser')

export async function auditUrls(input: { urls: string[] }, ctx: RunContext) {
  const urls = [...new Set(input.urls.map((u) => webUrl(u)))]
  const session = new CrawlSession({
    ...ctx.network,
    maxRequests: Math.min(5000, urls.length * 3 + 20),
  })
  const pages: ReturnType<typeof compactPage>[] = [],
    failures: { url: string; code: string; message: string }[] = [],
    findings: Finding[] = []
  for (const url of urls) {
    try {
      const page = await session.page(url, new URL(url).origin)
      pages.push(compactPage(page))
      findings.push(...page.findings)
    } catch (error) {
      failures.push({ url, ...failure(error) })
    }
  }
  const reasons = ['Fetched HTML only; JavaScript was not executed.']
  if (failures.length)
    reasons.push('Some URLs could not be inspected; see failures.')
  const result = report(
    'site.audit-urls',
    { pages, failures },
    reasons,
    findings,
  )
  if (!pages.length) result.coverage.status = 'unavailable'
  return result
}

export const CRAWLERS = [
  ['Googlebot', 'search'],
  ['Bingbot', 'search'],
  ['Applebot', 'search'],
  ['GPTBot', 'ai-training'],
  ['OAI-SearchBot', 'ai-search'],
  ['ChatGPT-User', 'ai-user'],
  ['ClaudeBot', 'ai-training'],
  ['Claude-SearchBot', 'ai-search'],
  ['Claude-User', 'ai-user'],
  ['PerplexityBot', 'ai-search'],
  ['Perplexity-User', 'ai-user'],
  ['Google-Extended', 'ai-training'],
  ['Applebot-Extended', 'ai-training'],
  ['CCBot', 'ai-training'],
  ['Bytespider', 'ai-training'],
  ['meta-externalagent', 'ai-training'],
  ['Amazonbot', 'ai-search'],
] as const

export async function crawlerRules(
  input: { url: string; paths?: string[] },
  ctx: RunContext,
) {
  const origin = new URL(webUrl(input.url)).origin
  const endpoint = `${origin}/robots.txt`
  const network = new Network({ ...ctx.network, maxRequests: 10 })
  const response = await network.get(
    endpoint,
    512_000,
    async (t) => new URL(t).origin === origin,
  )
  const reasons: string[] = []
  let body = ''
  if (response.status === 200) body = response.body
  else if (response.status === 404 || response.status === 410)
    reasons.push(
      'No robots.txt (HTTP 404/410): every crawler is allowed by default.',
    )
  else
    throw new GwgError(
      'ROBOTS_UNAVAILABLE',
      `robots.txt returned HTTP ${response.status}; crawlers typically pause or assume full disallow.`,
    )
  const policy = robotsParser(endpoint, body)
  const groups = new Set(
    [...body.matchAll(/^\s*user-agent\s*:\s*(\S+)/gim)].map((m) =>
      (m[1] ?? '').toLowerCase(),
    ),
  )
  const paths = (input.paths?.length ? input.paths : ['/']).map((p) =>
    webUrl(p, origin),
  )
  const crawlers = CRAWLERS.map(([agent, purpose]) => ({
    agent,
    purpose,
    specificGroup: groups.has(agent.toLowerCase()),
    paths: paths.map((u) => ({
      url: u,
      allowed: policy.isAllowed(u, agent) !== false,
      line: policy.getMatchingLineNumber(u, agent),
    })),
  }))
  const findings: Finding[] = []
  for (const c of crawlers)
    for (const p of c.paths)
      if (!p.allowed && c.purpose !== 'ai-training')
        findings.push({
          code:
            c.purpose === 'search'
              ? 'search-crawler-blocked'
              : 'ai-crawler-blocked',
          severity: c.purpose === 'search' ? 'error' : 'review',
          url: p.url,
          observation: `${c.agent} (${c.purpose}) is disallowed${p.line > 0 ? ` by robots.txt line ${p.line}` : ''}.`,
          verify:
            'Confirm this is an intentional policy; blocking search or answer-engine fetchers removes the page from those results.',
        })
  reasons.push(
    'robots.txt is advisory. User-agent tokens are evaluated as published; real crawler behaviour and CDN/WAF blocks are not observed here.',
  )
  return report(
    'site.crawler-rules',
    {
      robots: endpoint,
      declaredGroups: [...groups].sort(),
      sitemaps: policy.getSitemaps().slice(0, 50),
      crawlers,
    },
    reasons,
    findings,
  )
}

const FAMILIES: [RegExp, string][] = [
  [/googlebot|google-inspectiontool|googleother|adsbot-google/i, 'Google'],
  [/google-extended/i, 'Google-Extended'],
  [/bingbot|bingpreview/i, 'Bing'],
  [/gptbot/i, 'OpenAI GPTBot'],
  [/oai-searchbot/i, 'OpenAI SearchBot'],
  [/chatgpt-user/i, 'OpenAI ChatGPT-User'],
  [/claudebot|claude-searchbot|claude-user|anthropic/i, 'Anthropic'],
  [/perplexity/i, 'Perplexity'],
  [/applebot/i, 'Apple'],
  [/ccbot/i, 'Common Crawl'],
  [/bytespider/i, 'ByteDance'],
  [/meta-externalagent|facebookexternalhit/i, 'Meta'],
  [/amazonbot/i, 'Amazon'],
  [/duckduckbot/i, 'DuckDuckGo'],
  [/yandex/i, 'Yandex'],
  [/baiduspider/i, 'Baidu'],
  [/ahrefsbot|semrushbot|mj12bot|dotbot/i, 'SEO tools'],
  [/bot|crawler|spider|slurp/i, 'Other bots'],
]
const LINE =
  /^(\S+) \S+ \S+ \[([^\]]+)\] "(?:(\S+) (\S+)[^"]*|[^"]*)" (\d{3}) (\S+)(?: "[^"]*" "([^"]*)")?/
const MONTHS: Record<string, string> = {
  Jan: '01',
  Feb: '02',
  Mar: '03',
  Apr: '04',
  May: '05',
  Jun: '06',
  Jul: '07',
  Aug: '08',
  Sep: '09',
  Oct: '10',
  Nov: '11',
  Dec: '12',
}

export async function serverLogs(
  input: { file: string; maxBytes?: number },
  ctx: RunContext,
) {
  if (ctx.allowFiles !== true)
    throw new GwgError(
      'FILES_NOT_ALLOWED',
      'Reading local files is disabled for this caller. Use the CLI, or start the MCP server with --allow-files.',
    )
  const cap = input.maxBytes ?? 100_000_000
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(input.file, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    throw new GwgError(
      'FILE_READ',
      'Cannot open the log file (missing, unreadable, or a symbolic link).',
    )
  }
  const reasons = [
    'User-agent strings are self-declared. Verify important crawlers by reverse DNS or published IP ranges before acting.',
  ]
  const families = new Map<
    string,
    {
      hits: number
      statuses: Map<string, number>
      paths: Map<string, number>
      days: Map<string, number>
    }
  >()
  let lines = 0,
    parsed = 0,
    total = 0
  try {
    const stat = await handle.stat()
    if (!stat.isFile())
      throw new GwgError('FILE_READ', 'Provide a regular log file.')
    if (stat.size > cap)
      reasons.push(`Read the first ${cap} of ${stat.size} bytes.`)
    const stream = handle.createReadStream({
      start: 0,
      end: Math.max(0, cap - 1),
      autoClose: false,
    })
    for await (const line of createInterface({
      input: stream,
      crlfDelay: Number.POSITIVE_INFINITY,
    })) {
      lines++
      const m = LINE.exec(line.slice(0, 8192))
      if (!m) continue
      parsed++
      const agent = m[7] ?? ''
      const family = FAMILIES.find(([re]) => re.test(agent))?.[1]
      total++
      if (!family) continue
      const f = families.get(family) ?? {
        hits: 0,
        statuses: new Map(),
        paths: new Map(),
        days: new Map(),
      }
      f.hits++
      const status = m[5] ?? '000'
      f.statuses.set(status, (f.statuses.get(status) ?? 0) + 1)
      const path = (m[4] ?? '-').split('?')[0]?.slice(0, 300) ?? '-'
      if (f.paths.size < 50_000 || f.paths.has(path))
        f.paths.set(path, (f.paths.get(path) ?? 0) + 1)
      const d = /^(\d{2})\/(\w{3})\/(\d{4})/.exec(m[2] ?? '')
      if (d) {
        const day = `${d[3]}-${MONTHS[d[2] ?? ''] ?? '00'}-${d[1]}`
        f.days.set(day, (f.days.get(day) ?? 0) + 1)
      }
      families.set(family, f)
    }
  } finally {
    await handle.close()
  }
  if (lines && parsed < lines)
    reasons.push(
      `${lines - parsed} of ${lines} lines did not match common/combined log format and were skipped.`,
    )
  const top = (m: Map<string, number>, n: number) =>
    [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n)
  const rows = [...families]
    .map(([family, f]) => {
      const days = [...f.days].sort((a, b) => a[0].localeCompare(b[0]))
      return {
        family,
        hits: f.hits,
        statuses: Object.fromEntries(top(f.statuses, 20)),
        errorShare:
          Math.round(
            ([...f.statuses]
              .filter(([s]) => s >= '400')
              .reduce((a, [, n]) => a + n, 0) /
              f.hits) *
              1000,
          ) / 1000,
        topPaths: top(f.paths, 20).map(([path, hits]) => ({ path, hits })),
        days: days.length,
        hitsPerDay: days.length
          ? Math.round((f.hits / days.length) * 10) / 10
          : f.hits,
        firstDay: days[0]?.[0] ?? '',
        lastDay: days.at(-1)?.[0] ?? '',
      }
    })
    .sort((a, b) => b.hits - a.hits || a.family.localeCompare(b.family))
  const findings: Finding[] = rows
    .filter((r) => r.hits >= 20 && r.errorShare >= 0.2)
    .map((r) => ({
      code: 'crawler-errors',
      severity: 'review' as const,
      url: input.file,
      observation: `${Math.round(r.errorShare * 100)}% of ${r.family} requests returned 4xx/5xx.`,
      verify:
        'List the failing paths for this crawler in the log and check whether they are linked or listed in sitemaps.',
    }))
  const result = report(
    'site.server-logs',
    { lines, parsed, requests: total, crawlers: rows },
    reasons,
    findings,
  )
  if (!parsed) result.coverage.status = 'unavailable'
  return result
}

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
export function template(url: string) {
  const parts = new URL(url).pathname.split('/').filter(Boolean)
  if (!parts.length) return '/'
  return `/${[...parts.slice(0, -1), '*'].join('/')}`
}

export async function pseoAudit(
  input: {
    url: string
    maxPages?: number
    seedSitemaps?: boolean
    minGroup?: number
    thinWords?: number
  },
  ctx: RunContext,
) {
  const crawl = await crawlCore({
    url: input.url,
    maxPages: input.maxPages ?? 60,
    seedSitemaps: input.seedSitemaps ?? true,
    keepText: true,
    ...ctx.network,
  })
  const data = crawl.result.data as { start: string; pages: Page[] }
  const reasons = [...crawl.result.coverage.reasons]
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
  reasons.push(
    'Templates are inferred from URL paths. Similarity uses fetched HTML text, including shared navigation and footer text.',
  )
  const result = report(
    'site.pseo-audit',
    { start: data.start, pagesCrawled: data.pages.length, templates },
    reasons,
    findings,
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
  let key = ''
  try {
    key = credential(ctx.env, 'PAGESPEED_API_KEY', '')
  } catch {}
  const reasons: string[] = key
    ? []
    : [
        'No PAGESPEED_API_KEY set; keyless PageSpeed Insights quota is small and may refuse requests.',
      ]
  const findings: Finding[] = []
  const results: unknown[] = []
  for (const raw of input.urls) {
    const url = webUrl(raw)
    for (const strategy of input.strategies ?? ['mobile', 'desktop']) {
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
          categories?: { performance?: { score?: number } }
          audits?: Record<string, { numericValue?: number }>
        }
        const lab: Record<string, number | null> = {}
        for (const [audit, name] of LAB) {
          const v = lh.audits?.[audit]?.numericValue
          lab[name] = typeof v === 'number' ? Math.round(v * 1000) / 1000 : null
        }
        const le = (data.loadingExperience ?? {}) as {
          metrics?: Record<string, { percentile?: number; category?: string }>
          origin_fallback?: boolean
        }
        const field: Record<string, { p75: number; category: string } | null> =
          {}
        for (const [metric, name, good, poor] of FIELD) {
          const m = le.metrics?.[metric]
          if (typeof m?.percentile !== 'number') {
            field[name] = null
            continue
          }
          const p75 = name === 'cls' ? m.percentile / 100 : m.percentile
          field[name] = { p75, category: String(m.category ?? '') }
          if (p75 > good)
            findings.push({
              code: 'cwv-field',
              severity: p75 > poor ? 'error' : 'review',
              url,
              observation: `${strategy} field ${name} p75 is ${p75} (${p75 > poor ? 'poor' : 'needs improvement'}; good is <= ${good}).${le.origin_fallback ? ' Origin-level data.' : ''}`,
              verify:
                'Reproduce with the PageSpeed Insights diagnostics for this URL and fix the largest contributors first.',
            })
        }
        const hasField = Object.values(field).some(Boolean)
        if (!hasField)
          reasons.push(
            `No Chrome UX Report field data for ${url} (${strategy}); only lab metrics are shown.`,
          )
        const score = lh.categories?.performance?.score
        results.push({
          url,
          strategy,
          score: typeof score === 'number' ? Math.round(score * 100) : null,
          lab,
          field,
          fieldScope: hasField
            ? le.origin_fallback
              ? 'origin'
              : 'url'
            : 'none',
        })
      } catch (error) {
        results.push({ url, strategy, error: failure(error) })
        reasons.push(`PageSpeed Insights failed for ${url} (${strategy}).`)
      }
    }
  }
  reasons.push(
    'Lab results come from one simulated load and vary run to run; field data is the 28-day Chrome UX Report p75.',
  )
  const result = report('site.performance', { results }, reasons, findings)
  if (results.every((r) => (r as { error?: unknown }).error))
    result.coverage.status = 'unavailable'
  return result
}
