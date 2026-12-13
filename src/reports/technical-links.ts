import { setTimeout as pause } from 'node:timers/promises'
import { CrawlSession, crawlCore } from '../crawl.js'
import { searchConsole } from '../google.js'
import type { Page } from '../html.js'
import {
  coverageGaps,
  type Finding,
  failure,
  GwgError,
  report,
  webUrl,
} from '../model.js'
import type { NetworkOptions } from '../network.js'
import { googleNoindex } from '../robots-directives.js'
import { type RunContext, resolveWindow } from './shared.js'

export type ProbeOutcome =
  | 'ok'
  | 'redirect'
  | 'broken'
  | 'blocked'
  | 'error'
  | 'unverified'
export type Probe = {
  target: string
  outcome: ProbeOutcome
  status: number
  location: string
  reason: string
}

/**
 * Status-only prober. Respects robots.txt per origin, paces requests per host,
 * runs a bounded number of concurrent probes, and tries HEAD before GET.
 */
export class Prober {
  readonly session: CrawlSession
  private nextAt = new Map<string, number>()
  constructor(
    options: NetworkOptions,
    readonly paceMs = 400,
  ) {
    this.session = new CrawlSession(options)
  }
  private async slot(url: string) {
    const host = new URL(url).host,
      now = Date.now()
    const at = Math.max(now, this.nextAt.get(host) ?? 0)
    this.nextAt.set(host, at + this.paceMs)
    if (at > now) await pause(at - now)
  }
  /** One hop: status and Location, without following redirects. */
  async hop(url: string): Promise<Probe> {
    const base = { target: url, status: 0, location: '', reason: '' }
    try {
      if (!(await this.session.allowed(url)))
        return { ...base, outcome: 'blocked', reason: 'robots-disallowed' }
    } catch (error) {
      return { ...base, outcome: 'unverified', reason: failure(error).code }
    }
    try {
      await this.slot(url)
      let r = await this.session.network.hop(url, 'HEAD')
      if ([400, 403, 404, 405, 410, 501].includes(r.status)) {
        await this.slot(url)
        r = await this.session.network.hop(url, 'GET')
      }
      let location = ''
      if (r.headers.location)
        try {
          location = webUrl(r.headers.location, url)
        } catch {
          location = ''
        }
      return {
        ...base,
        status: r.status,
        location,
        outcome: classify(r.status),
      }
    } catch (error) {
      const code = failure(error).code
      return {
        ...base,
        outcome: code === 'PRIVATE_ADDRESS' ? 'blocked' : 'unverified',
        reason: code,
      }
    }
  }
  async all(targets: string[], concurrency = 4) {
    const results: Probe[] = new Array(targets.length)
    let next = 0
    const worker = async () => {
      while (next < targets.length) {
        const i = next++
        results[i] = await this.hop(targets[i] as string)
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(concurrency, targets.length) }, worker),
    )
    return results
  }
}
export function classify(status: number): ProbeOutcome {
  if (status >= 200 && status < 300) return 'ok'
  if (status >= 300 && status < 400) return 'redirect'
  if (status === 404 || status === 410) return 'broken'
  if ([401, 403, 407, 429, 451].includes(status)) return 'blocked'
  return 'error'
}

const sameOrigin = (a: string, b: string) =>
  new URL(a).origin === new URL(b).origin

/** Map every crawled alias (pre-redirect URL) to its final page URL. */
function aliasMap(pages: Page[]) {
  const alias = new Map<string, string>()
  for (const p of pages) {
    alias.set(p.url, p.url)
    for (const r of p.redirects) alias.set(r.url, p.url)
  }
  return alias
}

type Opts = { maxPages?: number; seedSitemaps?: boolean; maxDepth?: number }

export async function linkCheck(
  input: Opts & {
    url: string
    maxTargets?: number
    includeExternal?: boolean
    includeImages?: boolean
  },
  ctx: RunContext,
) {
  const crawl = await crawlCore({
    url: input.url,
    maxPages: input.maxPages ?? 25,
    maxDepth: input.maxDepth,
    seedSitemaps: input.seedSitemaps,
    ...ctx.network,
  })
  const data = crawl.result.data as { start: string; pages: Page[] }
  const start = data.start,
    reasons = coverageGaps(crawl.result.coverage)
  const known = new Map<string, number>()
  for (const p of data.pages)
    if (!p.redirects.length) known.set(p.url, p.status)
  const sources = new Map<
    string,
    { kind: 'link' | 'image'; from: Set<string> }
  >()
  for (const p of data.pages) {
    const add = (target: string, kind: 'link' | 'image') => {
      if (input.includeExternal === false)
        if (!sameOrigin(target, start)) return
      const entry = sources.get(target) ?? { kind, from: new Set<string>() }
      entry.from.add(p.url)
      sources.set(target, entry)
    }
    for (const l of p.links) add(l.url, 'link')
    if (input.includeImages !== false)
      for (const i of p.imageSources) add(i, 'image')
  }
  const all = [...sources.keys()].sort((a, b) => {
    const ia = sameOrigin(a, start) ? 0 : 1,
      ib = sameOrigin(b, start) ? 0 : 1
    return ia - ib || a.localeCompare(b)
  })
  const toProbe = all.filter((t) => !known.has(t))
  const maxTargets = input.maxTargets ?? 500
  const probing = toProbe.slice(0, maxTargets)
  if (toProbe.length > probing.length)
    reasons.push(
      `Attempted ${probing.length} of ${toProbe.length} unique targets; raise maxTargets to check the rest.`,
    )
  const hosts = new Set(probing.map((t) => new URL(t).host)).size
  const prober = new Prober({
    ...ctx.network,
    maxRequests: Math.min(5000, probing.length * 2 + hosts + 20),
    maxBytes: 50_000_000,
  })
  const probes = await prober.all(probing)
  for (const t of all)
    if (known.has(t)) {
      const status = known.get(t) as number
      probes.push({
        target: t,
        status,
        location: '',
        reason: 'crawled',
        outcome: classify(status),
      })
    }
  probes.sort((a, b) => a.target.localeCompare(b.target))
  const counts: Record<ProbeOutcome, number> = {
    ok: 0,
    redirect: 0,
    broken: 0,
    blocked: 0,
    error: 0,
    unverified: 0,
  }
  const findings: Finding[] = [],
    issues: (Probe & {
      kind: string
      internal: boolean
      linkedFrom: string[]
      inbound: number
    })[] = []
  for (const p of probes) {
    counts[p.outcome]++
    if (p.outcome === 'ok') continue
    const src = sources.get(p.target)
    const from = [...(src?.from ?? [])].sort()
    const internal = sameOrigin(p.target, start)
    if (issues.length < 1500)
      issues.push({
        ...p,
        kind: src?.kind ?? 'link',
        internal,
        linkedFrom: from.slice(0, 3),
        inbound: from.length,
      })
    if (p.outcome === 'broken')
      findings.push({
        code: src?.kind === 'image' ? 'broken-image' : 'broken-link',
        severity: 'error',
        url: p.target,
        observation: `HTTP ${p.status}; referenced from ${from.length} page(s), e.g. ${from[0] ?? 'unknown'}.`,
        verify:
          'Request the target directly, then update or remove the reference, or redirect the target if it moved.',
      })
    else if (p.outcome === 'redirect' && internal)
      findings.push({
        code: 'redirected-link',
        severity: 'review',
        url: p.target,
        observation: `Internal reference redirects (HTTP ${p.status}) to ${p.location || 'an unspecified location'}.`,
        verify:
          'Point internal links straight at the final URL after confirming it is correct.',
      })
    else if (p.outcome === 'error')
      findings.push({
        code: 'link-error-status',
        severity: 'review',
        url: p.target,
        observation: `Target returned HTTP ${p.status}.`,
        verify:
          'Retry later; persistent 5xx or 4xx responses need a fix at the target.',
      })
  }
  if (issues.length >= 1500)
    reasons.push('Issue list capped at 1500 targets; counts remain complete.')
  if (counts.blocked || counts.unverified)
    reasons.push(
      `${counts.blocked + counts.unverified} targets were blocked or unverifiable (robots, access controls, rate limits, timeouts). They are not proven broken.`,
    )
  const result = report(
    'site.link-check',
    {
      start,
      pagesCrawled: data.pages.length,
      uniqueTargets: all.length,
      attempted: probes.length,
      unattempted: all.length - probes.length,
      verified: probes.length - counts.blocked - counts.unverified,
      counts,
      requests: prober.session.network.requests,
      issues,
    },
    reasons,
    findings,
    crawl.result.coverage.notes,
  )
  if (!data.pages.length) result.coverage.status = 'unavailable'
  return result
}

export async function internalLinks(
  input: Opts & { url: string },
  ctx: RunContext,
) {
  const crawl = await crawlCore({
    url: input.url,
    maxPages: input.maxPages ?? 100,
    maxDepth: input.maxDepth ?? 5,
    seedSitemaps: input.seedSitemaps ?? true,
    ...ctx.network,
  })
  const data = crawl.result.data as {
    start: string
    pages: Page[]
    remaining: number
  }
  const reasons = coverageGaps(crawl.result.coverage)
  const alias = aliasMap(data.pages)
  const resolve = (u: string) => alias.get(u) ?? u
  const inlinks = new Map<string, Set<string>>(),
    outlinks = new Map<string, Set<string>>(),
    anchors = new Map<string, Map<string, number>>()
  let emptyAnchors = 0,
    genericAnchors = 0,
    totalLinks = 0
  const generic =
    /^(click here|here|read more|learn more|more|this|link|go|details|continue)$/i
  for (const p of data.pages) {
    const outs = new Set<string>()
    for (const l of p.links) {
      if (!sameOrigin(l.url, data.start)) continue
      const target = resolve(l.url)
      if (target === p.url) continue
      totalLinks++
      outs.add(target)
      const set = inlinks.get(target) ?? new Set<string>()
      set.add(p.url)
      inlinks.set(target, set)
      const text = l.text.toLowerCase()
      if (!text) emptyAnchors++
      else if (generic.test(text)) genericAnchors++
      const m = anchors.get(target) ?? new Map<string, number>()
      if (text) m.set(text, (m.get(text) ?? 0) + 1)
      anchors.set(target, m)
    }
    outlinks.set(p.url, outs)
  }
  const crawled = new Set(data.pages.map((p) => p.url))
  const startFinal = resolve(webUrl(data.start))
  const depth = new Map<string, number>([[startFinal, 0]])
  const queue = [startFinal]
  while (queue.length) {
    const u = queue.shift() as string
    for (const t of outlinks.get(u) ?? [])
      if (!depth.has(t) && crawled.has(t)) {
        depth.set(t, (depth.get(u) ?? 0) + 1)
        queue.push(t)
      }
  }
  const rows = data.pages
    .map((p) => ({
      url: p.url,
      depth: depth.get(p.url) ?? null,
      inlinks: inlinks.get(p.url)?.size ?? 0,
      outlinks: outlinks.get(p.url)?.size ?? 0,
      topAnchors: [...(anchors.get(p.url) ?? new Map<string, number>())]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([text, count]) => ({ text: text.slice(0, 80), count })),
    }))
    .sort((a, b) => b.inlinks - a.inlinks || a.url.localeCompare(b.url))
  const orphanSet = new Set<string>()
  const dead = new Set(
    data.pages
      .filter((page) => page.status === 404 || page.status === 410)
      .map((page) => page.url),
  )
  for (const s of crawl.sitemapUrls) {
    const u = resolve(s)
    if (u !== startFinal && !dead.has(u) && !inlinks.get(u)?.size)
      orphanSet.add(u)
  }
  for (const r of rows)
    if (r.url !== startFinal && !dead.has(r.url) && r.inlinks === 0)
      orphanSet.add(r.url)
  const orphans = [...orphanSet].sort()
  const findings: Finding[] = []
  // Zero inlinks only means "orphan" when every discovered page was crawled;
  // in a sampled crawl the linking page may simply not have been visited.
  const exhaustive =
    crawl.result.coverage.status === 'complete' &&
    data.remaining === 0 &&
    crawl.sitemapUrls.every((url) => crawled.has(resolve(url)))
  if (orphans.length > 500)
    reasons.push('Only the first 500 URLs without observed inlinks are shown.')
  if (!exhaustive && orphans.length)
    reasons.push(
      'Crawl was not exhaustive, so URLs without observed inlinks are listed as orphan candidates without findings. Check missing sitemap URLs, failed requests, and depth or page limits before retrying.',
    )
  for (const u of exhaustive ? orphans.slice(0, 500) : [])
    findings.push({
      code: 'orphan-page',
      severity: 'review',
      url: u,
      observation:
        'No internal links to this URL were found among crawled pages.',
      verify:
        'Search the site for links to it (navigation rendered by JavaScript is not seen); add contextual links if the page matters.',
    })
  for (const r of rows) {
    if (r.depth !== null && r.depth > 3)
      findings.push({
        code: 'deep-page',
        severity: 'review',
        url: r.url,
        observation: `Shortest click path from the start URL is ${r.depth} links.`,
        verify:
          'Decide whether this page deserves a link from a hub or navigation page.',
      })
    if (r.outlinks === 0)
      findings.push({
        code: 'dead-end-page',
        severity: 'review',
        url: r.url,
        observation: 'No internal links leave this page.',
        verify:
          'Check the rendered page; add related links if readers have nowhere to go.',
      })
  }
  if (crawl.sitemapUrls.some((url) => !crawled.has(resolve(url))))
    reasons.push(
      'Not every sitemap URL was crawled; inlink counts only include links found on crawled pages.',
    )
  if (rows.length > 500) reasons.push('Page table capped at 500 rows.')
  const result = report(
    'site.internal-links',
    {
      start: data.start,
      summary: {
        pages: data.pages.length,
        internalLinks: totalLinks,
        averageInlinks: rows.length
          ? Math.round(
              (rows.reduce((a, r) => a + r.inlinks, 0) / rows.length) * 10,
            ) / 10
          : 0,
        maxDepth: Math.max(0, ...[...depth.values()]),
        unreachable: rows.filter((r) => r.depth === null).length,
        emptyAnchors,
        genericAnchors,
        sitemapUrls: crawl.sitemapUrls.length,
      },
      pages: rows.slice(0, 500),
      orphansConfirmed: exhaustive,
      orphans: orphans.slice(0, 500),
    },
    reasons,
    findings,
    crawl.result.coverage.notes,
  )
  if (!data.pages.length) result.coverage.status = 'unavailable'
  return result
}

const tokens = (value: string) =>
  new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length > 1 && !/^(www|html?|php|aspx?|index)$/.test(t)),
  )
function jaccard(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const x of a) if (b.has(x)) shared++
  return shared / (a.size + b.size - shared)
}

export async function linkRecovery(
  input: Opts & {
    url: string
    site?: string
    startDate?: string
    endDate?: string
    maxSearchPages?: number
  },
  ctx: RunContext,
) {
  const crawl = await crawlCore({
    url: input.url,
    maxPages: input.maxPages ?? 50,
    maxDepth: input.maxDepth,
    seedSitemaps: input.seedSitemaps ?? true,
    ...ctx.network,
  })
  const data = crawl.result.data as {
    start: string
    pages: Page[]
    failures: { url: string; code: string }[]
  }
  const reasons = coverageGaps(crawl.result.coverage)
  const notes = [...(crawl.result.coverage.notes ?? [])]
  const live = data.pages.filter(
    (p) => p.status === 200 && !googleNoindex(p.robots),
  )
  const liveSet = new Set(live.map((p) => p.url))
  for (const p of data.pages) for (const r of p.redirects) liveSet.add(r.url)
  const candidates = new Map<
    string,
    { status: number; source: string[]; clicks: number; impressions: number }
  >()
  const note = (u: string, source: string) => {
    const c = candidates.get(u) ?? {
      status: 0,
      source: [],
      clicks: 0,
      impressions: 0,
    }
    if (!c.source.includes(source)) c.source.push(source)
    candidates.set(u, c)
    return c
  }
  for (const p of data.pages)
    if (p.status >= 400) note(p.url, 'crawl').status = p.status
  for (const f of data.failures) note(f.url, 'crawl')
  const crawledUrls = new Set(data.pages.map((p) => p.url))
  let linkCandidates = 0
  for (const p of data.pages)
    for (const l of p.links)
      if (
        sameOrigin(l.url, data.start) &&
        !crawledUrls.has(l.url) &&
        !liveSet.has(l.url) &&
        !candidates.has(l.url)
      ) {
        if (linkCandidates++ >= 500) break
        note(l.url, 'internal-link')
      }
  if (linkCandidates > 500)
    reasons.push('Only 500 uncrawled internal link targets were checked.')
  let searchRows = 0,
    outsideOrigin = 0,
    invalidRows = 0
  if (input.site) {
    const w = resolveWindow(input, ctx, 90)
    try {
      const sc = await searchConsole(
        {
          site: input.site,
          startDate: w.startDate,
          endDate: w.endDate,
          dimensions: ['page'],
          maxRows: input.maxSearchPages ?? 100,
        },
        ctx.google,
      )
      reasons.push(...coverageGaps(sc.coverage))
      notes.push(...(sc.coverage.notes ?? []))
      for (const r of sc.data.rows) {
        let u: string
        try {
          u = webUrl(r.keys[0] ?? '')
          if (!sameOrigin(u, data.start)) {
            outsideOrigin++
            continue
          }
          if (liveSet.has(u) || r.impressions <= 0) continue
        } catch {
          invalidRows++
          continue
        }
        searchRows++
        const c = note(u, 'search-console')
        c.clicks += r.clicks
        c.impressions += r.impressions
      }
    } catch (error) {
      reasons.push(
        `Search Console pages were not checked (${failure(error).code}).`,
      )
    }
  }
  if (outsideOrigin || invalidRows)
    reasons.push(
      `${String(outsideOrigin)} Search Console rows outside the crawl origin and ${invalidRows} invalid URLs were excluded. Check scheme and host variants separately.`,
    )
  const unknown = [...candidates]
    .filter(([, c]) => !c.status)
    .map(([u]) => u)
    .sort()
  const prober = new Prober({
    ...ctx.network,
    maxRequests: Math.min(5000, unknown.length * 2 + 20),
  })
  const probeFailures = new Map<string, string>()
  for (const p of await prober.all(unknown)) {
    if (p.reason) probeFailures.set(p.target, p.reason)
    const c = candidates.get(p.target)
    if (c) c.status = p.status
  }
  const inlinks = new Map<string, string[]>()
  for (const p of data.pages)
    for (const l of p.links)
      if (candidates.has(l.url)) {
        const list = inlinks.get(l.url) ?? []
        if (!list.includes(p.url)) list.push(p.url)
        inlinks.set(l.url, list)
      }
  const liveTokens = live.map((p) => ({
    url: p.url,
    path: tokens(new URL(p.url).pathname),
    title: tokens(p.title),
  }))
  const broken = [...candidates]
    .filter(([, c]) => c.status === 404 || c.status === 410)
    .map(([u, c]) => {
      const want = tokens(new URL(u).pathname)
      const suggestions = liveTokens
        .map((l) => ({
          url: l.url,
          score:
            Math.round(
              (jaccard(want, l.path) * 0.7 + jaccard(want, l.title) * 0.3) *
                100,
            ) / 100,
        }))
        .filter((s) => s.score >= 0.2)
        .sort((a, b) => b.score - a.score || a.url.localeCompare(b.url))
        .slice(0, 3)
      return {
        url: u,
        status: c.status,
        tiedTopSuggestion: Boolean(
          suggestions[0] &&
            suggestions[1] &&
            suggestions[0].score === suggestions[1].score,
        ),
        evidence: c.source.sort(),
        clicks: c.source.includes('search-console') ? c.clicks : null,
        impressions: c.source.includes('search-console') ? c.impressions : null,
        referrerCount: inlinks.get(u)?.length ?? 0,
        linkedFrom: (inlinks.get(u) ?? []).sort().slice(0, 5),
        suggestions,
      }
    })
    .sort(
      (a, b) =>
        (b.impressions ?? -1) - (a.impressions ?? -1) ||
        b.referrerCount - a.referrerCount ||
        a.url.localeCompare(b.url),
    )
  const unresolved = [...candidates]
    .filter(
      ([, c]) =>
        !(c.status === 404 || c.status === 410) &&
        !(c.status >= 200 && c.status < 400),
    )
    .map(([u, c]) => ({
      url: u,
      status: c.status,
      reason:
        probeFailures.get(u) ?? (c.status ? `HTTP_${c.status}` : 'UNVERIFIED'),
    }))
    .sort((a, b) => a.url.localeCompare(b.url))
  if (unresolved.length)
    reasons.push(
      `${unresolved.length} candidate URLs returned other errors or could not be verified; they are listed separately.`,
    )
  const findings: Finding[] = broken.map((b) => ({
    code: 'broken-url-recoverable',
    severity: 'error',
    url: b.url,
    observation: `HTTP ${b.status}; ${b.referrerCount} internal referrers. ${b.impressions === null ? 'No matched Search Console observation.' : `${b.impressions} Search Console impressions.`}${b.tiedTopSuggestion ? ' Multiple suggestions tied for the highest overlap. Review their intent before choosing.' : b.suggestions[0] ? ` Closest live page: ${b.suggestions[0].url}.` : ''}`,
    verify:
      'Confirm a suggested page serves the same intent before adding a 301; otherwise fix or remove the internal links.',
  }))
  if (broken.length > 500 || unresolved.length > 500)
    reasons.push(
      'The broken and unresolved tables each show at most 500 candidates.',
    )
  const result = report(
    'site.broken-url-redirects',
    {
      start: data.start,
      pagesCrawled: data.pages.length,
      livePages: live.length,
      searchConsoleCandidates: searchRows,
      outsideOrigin,
      invalidRows,
      brokenCount: broken.length,
      unresolvedCount: unresolved.length,
      broken: broken.slice(0, 500),
      unresolved: unresolved.slice(0, 500),
    },
    reasons,
    findings,
    [
      ...notes,
      'Suggestions use URL and title word overlap only. They are leads, not verified equivalents.',
    ],
  )
  if (!data.pages.length && !broken.length)
    result.coverage.status = 'unavailable'
  return result
}

function variants(url: string) {
  const u = new URL(url)
  const host = u.hostname
  const hosts =
    /^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.')
      ? [u.host]
      : host.startsWith('www.')
        ? [u.host, u.host.slice(4)]
        : [u.host, `www.${u.host}`]
  const paths =
    u.pathname === '/'
      ? [u.pathname]
      : [
          u.pathname,
          u.pathname.endsWith('/') ? u.pathname.slice(0, -1) : `${u.pathname}/`,
        ]
  const out = new Set<string>([webUrl(url)])
  for (const protocol of ['https:', 'http:'])
    for (const h of hosts)
      for (const p of paths) out.add(`${protocol}//${h}${p}${u.search}`)
  return [...out].slice(0, 8)
}

export async function redirectTrace(
  input: { urls: string[]; variants?: boolean; maxHops?: number },
  ctx: RunContext,
) {
  const maxHops = input.maxHops ?? 10
  const prober = new Prober({ ...ctx.network, maxRequests: 2000 })
  const traces: {
    input: string
    variantOf: string
    hops: { url: string; status: number; location: string }[]
    final: { url: string; status: number }
    outcome: 'direct' | 'redirected' | 'loop' | 'too-long' | 'error' | 'blocked'
    temporary: boolean
    reason: string
  }[] = []
  const findings: Finding[] = []
  for (const raw of input.urls) {
    const origin = webUrl(raw)
    const list = input.variants === false ? [origin] : variants(origin)
    for (const start of list) {
      const hops: { url: string; status: number; location: string }[] = []
      const seen = new Set<string>()
      let current = start,
        outcome: (typeof traces)[number]['outcome'] = 'direct',
        reason = '',
        status = 0
      while (true) {
        seen.add(current)
        const p = await prober.hop(current)
        status = p.status
        if (p.outcome === 'unverified' || p.outcome === 'blocked') {
          outcome = p.outcome === 'blocked' ? 'blocked' : 'error'
          reason = p.reason || `HTTP_${p.status}`
          break
        }
        if (p.outcome !== 'redirect') {
          if (hops.length) outcome = 'redirected'
          break
        }
        hops.push({ url: current, status: p.status, location: p.location })
        if (!p.location) {
          outcome = 'error'
          reason = 'REDIRECT_WITHOUT_LOCATION'
          break
        }
        if (seen.has(p.location)) {
          outcome = 'loop'
          break
        }
        if (hops.length > maxHops) {
          reason = 'MAX_HOPS'
          outcome = 'too-long'
          break
        }
        current = p.location
      }
      const temporary = hops.some((h) => [302, 303, 307].includes(h.status))
      traces.push({
        input: start,
        variantOf: origin,
        hops,
        final: { url: current, status },
        outcome,
        temporary,
        reason,
      })
      const add = (
        code: string,
        severity: Finding['severity'],
        observation: string,
        verify: string,
      ) => findings.push({ code, severity, url: start, observation, verify })
      if (outcome === 'loop')
        add(
          'redirect-loop',
          'error',
          `Redirects loop after ${hops.length} hops.`,
          'Fix the redirect rules so the chain ends at a 200 page.',
        )
      if (outcome === 'too-long' || hops.length >= 3)
        add(
          'redirect-chain',
          'review',
          outcome === 'too-long'
            ? `Observed ${hops.length} redirect responses. Stopped before following more than ${maxHops} hops.`
            : `${hops.length} redirect hops before the final URL.`,
          'Redirect the first URL directly to the final destination.',
        )
      if (temporary && outcome === 'redirected')
        add(
          'temporary-redirect',
          'review',
          'Chain includes a temporary (302/303/307) redirect.',
          'Use 301/308 if the move is permanent.',
        )
      if (outcome === 'redirected' && status >= 400)
        add(
          'redirect-to-error',
          'error',
          `Chain ends at HTTP ${status}.`,
          'Point the redirect at a live page.',
        )
    }
    const group = traces.filter((t) => t.variantOf === origin)
    const finals = new Set(
      group.filter((t) => t.final.status === 200).map((t) => t.final.url),
    )
    if (finals.size > 1)
      findings.push({
        code: 'variants-not-consolidated',
        severity: 'review',
        url: origin,
        observation: `${finals.size} protocol/host/slash variants serve 200 at different URLs.`,
        verify:
          'Redirect duplicate variants to one preferred URL, or confirm canonicals consolidate them.',
      })
  }
  const reasons: string[] = []
  if (traces.some((t) => t.outcome === 'too-long'))
    reasons.push(
      'At least one trace reached the redirect limit before a terminal response. The final field is the last observed response.',
    )
  if (traces.some((t) => t.outcome === 'error' || t.outcome === 'blocked'))
    reasons.push(
      'Some variants could not be fetched (no TLS, DNS, robots, or access rules); those chains are unverified.',
    )
  if (!traces.length)
    throw new GwgError('INVALID_INPUT', 'Provide at least one URL.')
  return report('site.redirects', { traces }, reasons, findings)
}
