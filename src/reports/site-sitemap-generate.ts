import { crawlCore } from '../crawl.js'
import type { Page } from '../html.js'
import { report } from '../model.js'
import { googleNoindex } from '../robots-directives.js'
import type { RunContext } from './shared.js'

const W3C_DATE =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/

/**
 * A page's own last-modified date, from markup or JSON-LD dateModified only
 * (never the crawl time or a Last-Modified header, which many servers set to
 * the request time). Returns a W3C Datetime string or null. Pure.
 */
export function pageModifiedDate(page: Pick<Page, 'extras'>): string | null {
  const candidates: string[] = []
  for (const d of page.extras?.dates ?? [])
    if (d.source === 'meta:modified') candidates.push(d.value)
  const queue: unknown[] = [...(page.extras?.jsonLd ?? [])]
  let visited = 0
  while (queue.length && visited++ < 500) {
    const v = queue.shift()
    if (Array.isArray(v)) queue.push(...v.slice(0, 50))
    else if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>
      if (typeof o.dateModified === 'string') candidates.push(o.dateModified)
      if (o['@graph']) queue.push(o['@graph'])
    }
  }
  const dates = candidates
    .map((c) => c.trim())
    .filter(
      (c) =>
        W3C_DATE.test(c) &&
        Number.isFinite(Date.parse(c)) &&
        new Date(`${c.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) ===
          c.slice(0, 10),
    )
  if (!dates.length) return null
  return dates.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null
}

const xmlEscape = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')

/** Serialize a urlset sitemap (sitemaps.org 0.9). Pure. */
export function buildSitemapXml(
  entries: { loc: string; lastmod?: string | null }[],
) {
  const rows = entries.map(
    (e) =>
      `  <url>\n    <loc>${xmlEscape(e.loc)}</loc>\n${e.lastmod ? `    <lastmod>${xmlEscape(e.lastmod)}</lastmod>\n` : ''}  </url>`,
  )
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join('\n')}${rows.length ? '\n' : ''}</urlset>\n`
}

/** Decide whether a crawled page belongs in a sitemap. Pure. */
export function sitemapEligibility(
  page: Pick<Page, 'url' | 'status' | 'robots' | 'canonicals'>,
) {
  if (page.status !== 200) return `HTTP ${page.status}`
  if (googleNoindex(page.robots)) return 'noindex'
  if (page.canonicals.length > 1) return 'multiple canonicals'
  const canonical = page.canonicals[0]
  if (canonical && canonical !== page.url)
    return `canonical points to ${canonical}`
  return null
}

export async function generateSitemap(
  input: { url: string; maxPages?: number; maxDepth?: number },
  ctx: RunContext,
) {
  const crawl = await crawlCore({
    timeoutMs: 8000,
    ...ctx.network,
    url: input.url,
    maxPages: input.maxPages ?? 50,
    maxDepth: input.maxDepth ?? 5,
    keepExtras: true,
  })
  const data = crawl.result.data
  const included: { loc: string; lastmod: string | null }[] = []
  const excluded: { url: string; reason: string }[] = []
  const seen = new Set<string>()
  for (const page of data.pages) {
    for (const r of page.redirects)
      if (!seen.has(r.url)) {
        seen.add(r.url)
        excluded.push({ url: r.url, reason: `redirects (HTTP ${r.status})` })
      }
    if (seen.has(page.url)) continue
    seen.add(page.url)
    const reason = sitemapEligibility(page)
    if (reason) excluded.push({ url: page.url, reason })
    else included.push({ loc: page.url, lastmod: pageModifiedDate(page) })
  }
  for (const f of data.failures)
    if (!seen.has(f.url)) {
      seen.add(f.url)
      excluded.push({
        url: f.url,
        reason: f.code === 'NOT_HTML' ? 'not HTML' : `not fetched (${f.code})`,
      })
    }
  included.sort((a, b) => a.loc.localeCompare(b.loc))
  const withLastmod = included.filter((e) => e.lastmod).length
  const reasons = [
    ...crawl.result.coverage.reasons,
    'Only pages reachable by HTML links within the crawl limits are listed.',
    'lastmod is set only from a page-declared modified date (meta or JSON-LD dateModified), never the crawl date.',
  ]
  const result = report(
    'site.sitemap-generate',
    {
      start: data.start,
      crawled: data.pages.length,
      included: included.length,
      withLastmod,
      excludedCount: excluded.length,
      xml: buildSitemapXml(included),
      urls: included,
      excluded,
    },
    reasons,
  )
  if (!data.pages.length) result.coverage.status = 'unavailable'
  return result
}
