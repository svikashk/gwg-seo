import { createRequire } from 'node:module'
import { setTimeout as pause } from 'node:timers/promises'

const robotsParser: typeof import('robots-parser').default = createRequire(
  import.meta.url,
)('robots-parser')

import { SaxesParser } from 'saxes'
import { inspectHtml, type Page } from './html.js'
import { failure, GwgError, integer, report, webUrl } from './model.js'
import { Network, type NetworkOptions, type ResponseData } from './network.js'

export type CrawlOptions = NetworkOptions & {
  url: string
  maxPages?: number
  maxDepth?: number
  seedSitemaps?: boolean
  /** Keep visible page text on each Page (programmatic use only). */
  keepText?: boolean
  /** Keep JSON-LD objects, date signals and subheadings (programmatic use only). */
  keepExtras?: boolean
}
// A missing or inaccessible robots file supplies no crawl directives.
// Treat rate limits and transient client failures as a reason to back off.
export function robotsUnavailable(status: number) {
  return status >= 400 && status < 500 && ![408, 425, 429].includes(status)
}

/** Reject successful error pages before an empty parsed policy can be
 * mistaken for evidence of permission. Empty and comment-only files are valid. */
export function robotsBody(response: Pick<ResponseData, 'body' | 'headers'>) {
  const body = response.body
  const type = response.headers['content-type'] ?? ''
  const directives = body
    .split(/\r\n?|\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter(Boolean)
  if (directives.some((line) => line.length > 2048))
    throw new GwgError(
      'ROBOTS_UNAVAILABLE',
      'A robots.txt directive exceeded 2,048 characters. Review the original policy before retrying.',
    )
  if (
    /^(?:text\/html|application\/(?:xhtml\+xml|json))/i.test(type) ||
    /<\s*(?:!doctype|html|body|head)\b/i.test(
      body.slice(0, 1024).replace(/#.*$/gm, ''),
    ) ||
    body.includes(String.fromCharCode(0)) ||
    body.includes('\uFFFD') ||
    (directives.length &&
      !directives.some((line) =>
        /^(?:user-agent|sitemap)\s*:\s*\S+/i.test(line),
      ))
  )
    throw new GwgError(
      'ROBOTS_UNAVAILABLE',
      'The robots.txt response did not contain a usable policy. Check the content type, encoding and body before retrying.',
    )
  return body
}
export class CrawlSession {
  readonly policyNotes = new Set<string>()
  readonly network: Network
  private nextRequestAt = new Map<string, number>()
  private policies = new Map<string, Promise<ReturnType<typeof robotsParser>>>()
  constructor(
    options: NetworkOptions = {},
    network?: Network,
    private readonly sameOriginPolicy = false,
  ) {
    this.network = network ?? new Network(options)
  }
  async policy(url: string) {
    const origin = new URL(url).origin
    let pending = this.policies.get(origin)
    if (!pending) {
      pending = (async () => {
        const endpoint = `${origin}/robots.txt`
        const response = await this.network.get(
          endpoint,
          512_000,
          // Follow robots.txt redirects like major crawlers (bounded to five
          // hops; Network still validates every destination address).
          async (target) =>
            !this.sameOriginPolicy || new URL(target).origin === origin,
        )
        if (robotsUnavailable(response.status)) {
          this.policyNotes.add(
            `robots.txt returned HTTP ${response.status}. No rules were available for this origin.`,
          )
          return robotsParser(endpoint, '')
        }
        if (response.status !== 200)
          throw new GwgError(
            'ROBOTS_UNAVAILABLE',
            `Robots policy returned HTTP ${response.status}; crawling paused for this origin.`,
          )
        return robotsParser(endpoint, robotsBody(response))
      })()
      this.policies.set(origin, pending)
    }
    return pending
  }
  async allowed(url: string) {
    return (await this.policy(url)).isAllowed(url, 'GWG-SEO') !== false
  }
  async beforePage(url: string) {
    const policy = await this.policy(url)
    if (policy.isAllowed(url, 'GWG-SEO') === false)
      throw new GwgError(
        'ROBOTS_DISALLOWED',
        'The URL is disallowed for GWG-SEO in robots.txt.',
      )
    const delay = Math.max(200, (policy.getCrawlDelay('GWG-SEO') ?? 0) * 1000)
    if (!Number.isFinite(delay) || delay > 60000)
      throw new GwgError(
        'CRAWL_DELAY',
        'The declared crawl delay exceeds this session’s 60-second waiting limit.',
      )
    const origin = new URL(url).origin
    const slot = Math.max(Date.now(), this.nextRequestAt.get(origin) ?? 0)
    this.nextRequestAt.set(origin, slot + delay)
    await pause(Math.max(0, slot - Date.now()))
  }
  /** Apply the policy to each discovered sitemap and every redirect as for a page. */
  async sitemap(url: string) {
    await this.beforePage(url)
    return this.network.get(url, 8_000_000, async (target) => {
      await this.beforePage(target)
      return true
    })
  }
  async page(
    url: string,
    origin: string,
    options: { keepText?: boolean; keepExtras?: boolean } = {},
  ) {
    return inspectHtml(await this.html(url, origin), options)
  }
  /**
   * Fetch one HTML document with robots, pacing and same-origin redirect
   * checks, returning the raw response for callers that parse it themselves.
   */
  async html(url: string, origin: string) {
    await this.beforePage(url)
    const response = await this.network.get(url, 2_000_000, async (target) => {
      if (new URL(target).origin !== origin) return false
      try {
        await this.beforePage(target)
        return true
      } catch (error) {
        if (error instanceof GwgError && error.code === 'ROBOTS_DISALLOWED')
          return false
        throw error
      }
    })
    if (
      !/^(text\/html|application\/xhtml\+xml)(;|$)/i.test(
        response.headers['content-type'] ?? '',
      )
    )
      throw new GwgError('NOT_HTML', 'Response was not served as HTML.')
    return response
  }
}
export function incompleteResponse(status: number) {
  return status >= 500 || [206, 401, 403, 408, 425, 429].includes(status)
}
export async function auditPage(options: CrawlOptions) {
  const url = webUrl(options.url)
  const session = new CrawlSession(options)
  const page = await session.page(url, new URL(url).origin)
  return report(
    'page.audit',
    page,
    [
      ...session.policyNotes,
      ...page.truncated,
      ...(incompleteResponse(page.status)
        ? ['The HTTP response may not contain the requested content.']
        : []),
    ],
    page.status === 200
      ? page.findings
      : page.findings.filter((f) => f.code === 'http-error'),
    [
      'Fetched HTML only; JavaScript was not executed.',
      ...(page.status !== 200
        ? [
            'The response describes a non-200 document. Check the HTTP result before reviewing page content.',
          ]
        : []),
    ],
  )
}
export async function crawlSite(options: CrawlOptions) {
  return (await crawlCore(options)).result
}
/** Crawl and also return the sitemap URLs used as seeds (for orphan checks). */
export async function crawlCore(options: CrawlOptions) {
  const start = webUrl(options.url),
    origin = new URL(start).origin
  const maxPages = integer(options.maxPages, 20, 500, 'maxPages')
  const maxDepth = options.maxDepth ?? 3
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > 10)
    throw new GwgError(
      'INVALID_INPUT',
      'maxDepth must be an integer from 0 to 10.',
    )
  const session = new CrawlSession({
    ...options,
    maxRequests: options.maxRequests ?? Math.min(5000, maxPages * 2 + 50),
  })
  const queue = [{ url: start, depth: 0 }],
    discovered = new Set([start]),
    completed = new Set<string>()
  const pages: Page[] = [],
    failures: { url: string; code: string; message: string }[] = []
  const reasons: string[] = []
  const notes = [
    options.seedSitemaps
      ? 'Discovery uses same-origin sitemap seeds and fetched HTML links. JavaScript was not executed.'
      : 'Discovery uses same-origin links in fetched HTML. Unlinked pages and links added by JavaScript can be missed.',
  ]
  let attempted = 0,
    depthExcluded = 0,
    discoveryCapped = false
  const sitemapSeeds = options.seedSitemaps
    ? await seedFromSitemaps(session, start, origin, reasons)
    : { sitemaps: [] as string[], urls: [] as string[] }
  for (const seed of sitemapSeeds.urls)
    if (!discovered.has(seed) && discovered.size < 2000) {
      discovered.add(seed)
      queue.push({ url: seed, depth: 1 })
    }
  while (queue.length && attempted < maxPages) {
    const item = queue.shift()
    if (!item) break
    if (completed.has(item.url)) continue
    attempted++
    try {
      const page = await session.page(item.url, origin, {
        keepText: options.keepText,
        keepExtras: options.keepExtras,
      })
      completed.add(item.url)
      if (completed.has(page.url) && item.url !== page.url) continue
      completed.add(page.url)
      pages.push(page)
      if (incompleteResponse(page.status))
        reasons.push(
          'Some HTTP responses may not contain the requested content. Inspect page status codes.',
        )
      if (page.truncated.length)
        reasons.push('Some page evidence was truncated.')
      for (const link of page.links) {
        if (
          new URL(link.url).origin !== origin ||
          discovered.has(link.url) ||
          link.nofollow
        )
          continue
        if (item.depth >= maxDepth) {
          depthExcluded++
          continue
        }
        if (discovered.size >= 2000) {
          discoveryCapped = true
          continue
        }
        discovered.add(link.url)
        queue.push({ url: link.url, depth: item.depth + 1 })
      }
    } catch (error) {
      failures.push({ url: item.url, ...failure(error) })
      if (
        error instanceof GwgError &&
        (error.code === 'ACQUISITION_LIMIT' ||
          (error.code === 'BODY_LIMIT' &&
            session.network.bytes >= session.network.byteLimit))
      ) {
        reasons.push('Network budget reached.')
        break
      }
    }
  }
  reasons.push(...session.policyNotes)
  if (queue.length)
    reasons.push('Page limit or network budget left URLs unvisited.')
  if (depthExcluded) reasons.push('Depth limit excluded links.')
  if (discoveryCapped) reasons.push('Discovery stopped at 2000 URLs.')
  if (failures.length)
    reasons.push('Some URLs could not be inspected; see failures.')
  const findings = pages.flatMap((p) => p.findings)
  const byTitle = new Map<string, string[]>()
  for (const p of pages)
    if (p.title) byTitle.set(p.title, [...(byTitle.get(p.title) ?? []), p.url])
  for (const [title, urls] of byTitle)
    if (urls.length > 1)
      for (const url of urls)
        findings.push({
          code: 'duplicate-title',
          severity: 'review',
          url,
          observation: `Title shared by ${urls.length} fetched pages: ${title}`,
          verify:
            'Review intent and canonical relationships before changing titles.',
        })
  const result = report(
    'site.crawl',
    {
      start,
      limits: { maxPages, maxDepth },
      sitemapSeeds: {
        sitemaps: sitemapSeeds.sitemaps,
        urls: sitemapSeeds.urls.length,
      },
      attempted,
      discovered: discovered.size,
      remaining: queue.length,
      requests: session.network.requests,
      bytes: session.network.bytes,
      pages,
      failures,
    },
    reasons,
    findings,
    notes,
  )
  if (!pages.length) result.coverage.status = 'unavailable'
  return { result, sitemapUrls: sitemapSeeds.urls, session }
}
export async function inspectRobots(options: CrawlOptions) {
  const url = webUrl(options.url)
  const session = new CrawlSession(options),
    policy = await session.policy(url)
  return report(
    'site.robots',
    {
      url,
      userAgent: 'GWG-SEO',
      allowed: policy.isAllowed(url, 'GWG-SEO') !== false,
      sitemaps: policy.getSitemaps().slice(0, 50),
    },
    [
      ...session.policyNotes,
      ...(policy.getSitemaps().length > 50
        ? ['Only the first 50 declared sitemaps are shown.']
        : []),
    ],
    [],
    [
      'Rules were evaluated for GWG-SEO; other crawlers can receive different rules.',
    ],
  )
}
export class SitemapHttpError extends GwgError {
  constructor(public status: number) {
    super('SITEMAP_HTTP', `Sitemap returned HTTP ${status}.`)
  }
}

export async function inspectSitemap(
  options: CrawlOptions & { maxUrls?: number },
) {
  const url = webUrl(options.url),
    maxUrls = integer(options.maxUrls, 1000, 10000, 'maxUrls')
  const network = new Network(options),
    response = await network.get(url, 4_000_000)
  if (response.status !== 200) throw new SitemapHttpError(response.status)
  const { entries, reasons, total, root, invalidLocations } = parseSitemap(
    response.body,
    maxUrls,
  )
  if (total - invalidLocations > maxUrls)
    reasons.push(`Retained at most ${maxUrls} of ${total} entries.`)
  const notes = ['Listed URLs were not fetched or checked for indexing.']
  if (root === 'sitemapindex')
    notes.push('Child sitemaps are listed, not recursively fetched.')
  return report(
    'site.sitemap',
    { url: response.url, type: root, total, entries, invalidLocations },
    reasons,
    [],
    notes,
  )
}

export function parseSitemap(body: string, maxUrls: number) {
  const entries: { url: string; kind: 'page' | 'sitemap' }[] = [],
    reasons: string[] = []
  const parser = new SaxesParser({ xmlns: true }),
    stack: string[] = []
  let value = '',
    root = '',
    collecting = false,
    invalidLocations = 0,
    total = 0
  parser.on('doctype', () => {
    throw new GwgError(
      'XML_DOCTYPE',
      'Sitemap DOCTYPE declarations are not accepted.',
    )
  })
  parser.on('opentag', (tag) => {
    stack.push(tag.local)
    if (stack.length === 1) root = tag.local
    if (
      stack.length === 2 &&
      ((root === 'urlset' && tag.local === 'sitemap') ||
        (root === 'sitemapindex' && tag.local === 'url'))
    )
      throw new GwgError(
        'SITEMAP_FORMAT',
        `Unexpected <${tag.local}> under <${root}>. Use url entries inside urlset and sitemap entries inside sitemapindex.`,
      )
    collecting = tag.local === 'loc'
    if (collecting) value = ''
  })
  parser.on('text', (text) => {
    if (collecting) value += text
  })
  parser.on('cdata', (text) => {
    if (collecting) value += text
  })
  parser.on('closetag', (tag) => {
    if (
      tag.local === 'loc' &&
      stack.length === 3 &&
      ['url', 'sitemap'].includes(stack[1] ?? '')
    ) {
      total++
      try {
        const url = webUrl(value.trim())
        if (entries.length < maxUrls)
          entries.push({
            url,
            kind: root === 'sitemapindex' ? 'sitemap' : 'page',
          })
      } catch {
        invalidLocations++
      }
    }
    collecting = false
    stack.pop()
  })
  try {
    parser.write(body).close()
  } catch (error) {
    if (error instanceof GwgError) throw error
    throw new GwgError('XML_INVALID', 'The sitemap could not be parsed as XML.')
  }
  if (!['urlset', 'sitemapindex'].includes(root))
    throw new GwgError(
      'SITEMAP_FORMAT',
      'Expected a urlset or sitemapindex root element.',
    )
  if (invalidLocations) reasons.push('Invalid URL entries were omitted.')
  return { entries, reasons, total, root, invalidLocations }
}

/**
 * Collect same-origin page URLs from sitemaps declared in robots.txt (falling
 * back to /sitemap.xml). Follows one level of sitemap index. Bounded to 10
 * sitemap documents and 2000 URLs; gaps are recorded as coverage reasons.
 */
export async function seedFromSitemaps(
  session: CrawlSession,
  start: string,
  origin: string,
  reasons: string[],
) {
  let declared: string[] = []
  try {
    declared = (await session.policy(start)).getSitemaps()
  } catch {
    reasons.push(
      'robots.txt was unavailable, so declared sitemaps were not read.',
    )
  }
  if (declared.length > 10)
    reasons.push(
      `Only the first 10 of ${declared.length} declared sitemaps were queued.`,
    )
  const queue = (declared.length ? declared : [`${origin}/sitemap.xml`])
      .slice(0, 10)
      .map((u) => ({ url: u, level: 0 })),
    fetched: string[] = [],
    urls = new Set<string>()
  let considered = 0
  while (queue.length && considered < 10 && urls.size < 2000) {
    considered++
    const item = queue.shift()
    if (!item) break
    let target: string
    try {
      target = webUrl(item.url)
    } catch {
      reasons.push('A declared sitemap URL was invalid.')
      continue
    }
    try {
      const response = await session.sitemap(target)
      fetched.push(target)
      if (response.status !== 200) {
        reasons.push(`Sitemap ${target} returned HTTP ${response.status}.`)
        continue
      }
      const parsed = parseSitemap(response.body, 5000)
      for (const reason of new Set(parsed.reasons))
        reasons.push(`Sitemap ${target}: ${reason}`)
      for (const entry of parsed.entries) {
        if (entry.kind === 'sitemap') {
          if (item.level === 0) queue.push({ url: entry.url, level: 1 })
          else
            reasons.push(
              'Nested sitemap indexes beyond one level were skipped.',
            )
        } else if (new URL(entry.url).origin === origin && urls.size < 2000)
          urls.add(entry.url)
      }
      if (parsed.total > 5000)
        reasons.push(
          `Sitemap ${target} listed more than 5000 entries; extra entries were skipped.`,
        )
    } catch (error) {
      reasons.push(
        `Sitemap ${target} could not be read (${failure(error).code}).`,
      )
    }
  }
  if (queue.length && considered >= 10)
    reasons.push('Sitemap seeding stopped at 10 documents.')
  if (urls.size >= 2000) reasons.push('Sitemap seeding stopped at 2000 URLs.')
  return { sitemaps: fetched, urls: [...urls] }
}
