import { SaxesParser } from 'saxes'
import { CrawlSession, crawlCore } from '../crawl.js'
import type { Page } from '../html.js'
import { type Finding, failure, GwgError, webUrl } from '../model.js'
import { googleNoindex } from '../robots-directives.js'

import type { RunContext } from './shared.js'

export type SitemapEntry = {
  loc: string
  lastmod: string
  alternatesIncomplete?: boolean
  alternates: { hreflang: string; href: string }[]
}

/**
 * Parse a sitemap keeping lastmod and xhtml:link alternates, which the core
 * parser drops. Child sitemaps of an index are returned in `children`.
 */
export function parseSitemapDetailed(body: string, maxUrls: number) {
  const entries: SitemapEntry[] = [],
    children: string[] = [],
    reasons: string[] = []
  const parser = new SaxesParser({ xmlns: true }),
    stack: string[] = []
  let root = '',
    total = 0,
    text = '',
    current: SitemapEntry | undefined
  parser.on('doctype', () => {
    throw new GwgError(
      'XML_DOCTYPE',
      'Sitemap DOCTYPE declarations are not accepted.',
    )
  })
  parser.on('opentag', (tag) => {
    stack.push(tag.local)
    text = ''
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
    if (stack.length === 2 && (tag.local === 'url' || tag.local === 'sitemap'))
      current = { loc: '', lastmod: '', alternates: [] }
    if (
      stack.length === 3 &&
      tag.local === 'link' &&
      current &&
      tag.attributes.hreflang
    ) {
      const language = tag.attributes.hreflang.value.trim()
      const rel = tag.attributes.rel?.value.toLowerCase().split(/\s+/)
      const omit = () => {
        if (current) current.alternatesIncomplete = true
        const reason =
          'Invalid, non-XHTML or excess sitemap hreflang declarations were omitted. The limit is 100 per entry.'
        if (!reasons.includes(reason)) reasons.push(reason)
      }
      if (
        tag.uri !== 'http://www.w3.org/1999/xhtml' ||
        !rel?.includes('alternate') ||
        !language ||
        language.length > 40 ||
        current.alternates.length >= 100
      )
        omit()
      else
        try {
          current.alternates.push({
            hreflang: language,
            href: webUrl(tag.attributes.href?.value.trim() ?? ''),
          })
        } catch {
          omit()
        }
    }
  })
  parser.on('text', (t) => {
    text += t
  })
  parser.on('cdata', (t) => {
    text += t
  })
  parser.on('closetag', (tag) => {
    if (stack.length === 3 && current) {
      if (tag.local === 'loc') current.loc = text.trim()
      if (tag.local === 'lastmod') current.lastmod = text.trim().slice(0, 40)
    }
    if (stack.length === 2 && current) {
      total++
      try {
        const loc = webUrl(current.loc)
        if (root === 'sitemapindex') {
          if (children.length < 50) children.push(loc)
        } else if (entries.length < maxUrls) entries.push({ ...current, loc })
      } catch {
        if (!reasons.includes('Invalid sitemap URL entries were omitted.'))
          reasons.push('Invalid sitemap URL entries were omitted.')
      }
      current = undefined
    }
    stack.pop()
    text = ''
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
  if (root === 'sitemapindex' && total > 50)
    reasons.push(
      'Only the first 50 valid child sitemap locations were retained.',
    )
  if (root === 'urlset' && total > maxUrls)
    reasons.push(`Retained ${maxUrls} of ${total} sitemap entries.`)
  return { root, entries, children, total, reasons }
}

/**
 * Read sitemaps declared in robots.txt (or /sitemap.xml, or an explicit one),
 * following one level of index. Bounded to 10 documents and `maxUrls` entries.
 */
export async function readSitemaps(
  session: CrawlSession,
  start: string,
  reasons: string[],
  explicit?: string,
  maxUrls = 5000,
) {
  const origin = new URL(start).origin
  let declared: string[] = []
  if (explicit) declared = [explicit]
  else
    try {
      declared = (await session.policy(start)).getSitemaps()
    } catch {
      reasons.push('robots.txt was unavailable; declared sitemaps unknown.')
    }
  const queue = (declared.length ? declared : [`${origin}/sitemap.xml`])
    .slice(0, 10)
    .map((url) => ({ url, level: 0 }))
  const entries: SitemapEntry[] = [],
    fetched: string[] = []
  if (declared.length > 10)
    reasons.push(
      `Only the first 10 of ${declared.length} declared sitemaps were queued.`,
    )
  let considered = 0
  while (queue.length && considered < 10 && entries.length < maxUrls) {
    considered++
    const item = queue.shift()
    if (!item) break
    try {
      const target = webUrl(item.url)
      const response = await session.sitemap(target)
      fetched.push(target)
      if (response.status !== 200) {
        reasons.push(`Sitemap ${target} returned HTTP ${response.status}.`)
        continue
      }
      const parsed = parseSitemapDetailed(
        response.body,
        maxUrls - entries.length,
      )
      reasons.push(...parsed.reasons)
      entries.push(...parsed.entries)
      for (const child of parsed.children)
        if (item.level === 0) queue.push({ url: child, level: 1 })
        else reasons.push('Nested sitemap indexes beyond one level skipped.')
    } catch (error) {
      reasons.push(
        `Sitemap ${item.url} could not be read (${failure(error).code}).`,
      )
    }
  }
  if (queue.length)
    reasons.push(
      considered >= 10
        ? 'Sitemap reading stopped at 10 documents.'
        : `Sitemap reading stopped at ${maxUrls} entries.`,
    )
  if (!fetched.length && !explicit)
    reasons.push('No sitemap could be read for this site.')
  return { entries, fetched }
}

export type AcquireInput = {
  url?: string
  urls?: string[]
  maxPages?: number
  maxDepth?: number
  seedSitemaps?: boolean
}

/**
 * Get pages either from an explicit URL list (each fetched once with robots and
 * pacing) or a same-origin crawl. Returns pages plus coverage reasons.
 */
export async function acquire(
  input: AcquireInput,
  ctx: RunContext,
  keep: { keepText?: boolean; keepExtras?: boolean },
) {
  const reasons: string[] = []
  const notes = ['Fetched HTML only; JavaScript was not executed.']
  const failures: { url: string; code: string; message: string }[] = []
  if (input.urls?.length) {
    const session = new CrawlSession({
      ...ctx.network,
      maxRequests:
        ctx.network?.maxRequests ?? Math.min(5000, 12 * input.urls.length),
    })
    const pages: Page[] = []
    for (const raw of [...new Set(input.urls)].slice(0, 100)) {
      try {
        const u = webUrl(raw)
        pages.push(await session.page(u, new URL(u).origin, keep))
      } catch (error) {
        failures.push({ url: raw, ...failure(error) })
      }
    }
    if (failures.length)
      reasons.push('Some listed URLs could not be inspected; see failures.')
    reasons.push(...notes)
    return {
      start: input.urls[0] ?? '',
      pages,
      failures,
      reasons,
      notes,
      remaining: 0,
      session,
      complete: false,
    }
  }
  if (!input.url)
    throw new GwgError('INVALID_INPUT', 'Provide url (to crawl) or urls.')
  const crawl = await crawlCore({
    url: input.url,
    maxPages: input.maxPages ?? 30,
    maxDepth: input.maxDepth,
    seedSitemaps: input.seedSitemaps ?? true,
    ...ctx.network,
    ...keep,
  })
  const data = crawl.result.data as {
    start: string
    pages: Page[]
    remaining: number
    failures: { url: string; code: string; message: string }[]
  }
  reasons.push(...crawl.result.coverage.reasons)
  reasons.push(...notes)
  return {
    start: data.start,
    pages: data.pages,
    failures: data.failures,
    reasons,
    notes: [...notes, ...(crawl.result.coverage.notes ?? [])],
    remaining: data.remaining,
    session: crawl.session,
    complete: data.remaining === 0 && !data.failures.length,
  }
}

/** Every URL a page answered for (final URL plus redirected aliases). */
export function aliases(pages: Page[]) {
  const map = new Map<string, Page>()
  for (const p of pages) {
    map.set(p.url, p)
    for (const r of p.redirects) map.set(r.url, p)
  }
  return map
}

export const isNoindex = (p: Page) => googleNoindex(p.robots)

export function finding(
  code: string,
  url: string,
  observation: string,
  verify: string,
  severity: Finding['severity'] = 'review',
): Finding {
  return { code, severity, url, observation, verify }
}

export const sortFindings = (findings: Finding[]) =>
  findings.sort(
    (a, b) =>
      (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1) ||
      a.code.localeCompare(b.code) ||
      a.url.localeCompare(b.url) ||
      a.observation.localeCompare(b.observation),
  )

/** Parse an ISO 8601-ish date; returns epoch ms or NaN. */
export function parseDate(value: string): number {
  const v = value.trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) {
    const date = v.slice(0, 10)
    if (
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date
    )
      return Number.NaN
  }
  if (!/^\d{4}-\d{2}(-\d{2})?([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(v))
    return Number.isFinite(Date.parse(v)) && /\d{4}/.test(v)
      ? Date.parse(v)
      : Number.NaN
  return Date.parse(v.length === 7 ? `${v}-01` : v)
}

const STOP = new Set(
  'the and for are but not you all any can had her was one our out his has how its may new now see two who did get got him let put say she too use with that this from they will would there their what about which when your into than then them these some more also just like been were have does each very over only most such here where while other could after should because through between being those many much both well upon onto per via yet nor off own same why few able etc'.split(
    ' ',
  ),
)
/** Lowercase word tokens (3+ chars, no stopwords) with light suffix folding. */
export function tokens(text: string): string[] {
  const out: string[] = []
  for (const raw of text.toLowerCase().match(/[a-z0-9][a-z0-9'-]*/g) ?? []) {
    let w = raw.replace(/'s$/, '').replace(/^-+|-+$/g, '')
    if (w.length < 3 || STOP.has(w) || /^\d+$/.test(w)) continue
    if (w.length > 5 && w.endsWith('ies')) w = `${w.slice(0, -3)}y`
    else if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss'))
      w = w.slice(0, -1)
    out.push(w)
  }
  return out
}

export const httpSafe = (u: string) => {
  try {
    return webUrl(u)
  } catch {
    return undefined
  }
}
