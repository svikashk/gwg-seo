import { combineRobots, parseRobotsRules } from '../robots-directives.js'

export { combineRobots, parseRobotsRules } from '../robots-directives.js'

import { parseHTML } from 'linkedom'
import { CrawlSession } from '../crawl.js'
import { type Finding, report, webUrl } from '../model.js'
import type { ResponseData } from '../network.js'
import { finding } from './search-lib.js'
import type { RunContext } from './shared.js'
import { canonicalLinks } from './site-headers.js'

/**
 * Advance widths for printable ASCII (code points 32 to 126) in thousandths
 * of an em, for a common Helvetica-metric sans-serif (Arial uses the same
 * widths). Google does not publish its result fonts or truncation widths, so
 * every pixel figure derived from this table is an approximation.
 */
const ASCII_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278,
  278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584,
  584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556,
  833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278,
  278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222,
  500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500,
  500, 334, 260, 334, 584,
]
/** Width used for characters outside the table (Latin accents and symbols). */
const DEFAULT_WIDTH = 556
/** East Asian wide characters are treated as one full em. */
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u

/**
 * Approximate rendered width in CSS pixels of text in a Helvetica-metric
 * sans-serif at the given font size. An estimate, not a measurement.
 */
export function textWidth(text: string, fontSizePx: number): number {
  let units = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 32 && code <= 126) units += ASCII_WIDTHS[code - 32] ?? 556
    else if (WIDE.test(ch)) units += 1000
    else if (/\s/u.test(ch)) units += 278
    else units += DEFAULT_WIDTH
  }
  return Math.round((units / 1000) * fontSizePx)
}

/**
 * Approximate display budgets. Google states that titles are truncated "as
 * needed, typically to fit the device width" and publishes no limit; these
 * are commonly observed figures for its result layout, used only to rank
 * truncation risk.
 */
export const SERP_BUDGETS = {
  title: { fontSizePx: 20, desktopPx: 600, mobilePx: 660 },
  description: { fontSizePx: 14, desktopPx: 920, mobilePx: 680 },
} as const

export type Truncation = 'ok' | 'near-limit' | 'likely-truncated'
function risk(width: number, budget: number): Truncation {
  if (width > budget) return 'likely-truncated'
  return width > budget * 0.9 ? 'near-limit' : 'ok'
}
/** Characters, approximate pixel width, and truncation risk for one snippet field. */
export function measureSnippet(text: string, kind: 'title' | 'description') {
  const b = SERP_BUDGETS[kind]
  const width = textWidth(text, b.fontSizePx)
  return {
    text,
    characters: [...text].length,
    widthPx: width,
    desktop: { budgetPx: b.desktopPx, risk: risk(width, b.desktopPx) },
    mobile: { budgetPx: b.mobilePx, risk: risk(width, b.mobilePx) },
  }
}

export type MetaAnalysis = ReturnType<typeof analyzeMeta>

/** Pure analysis of one HTML document plus its response headers. */
export function analyzeMeta(
  html: string,
  pageUrl: string,
  headers: Record<string, string> = {},
) {
  const { document } = parseHTML(html)
  const clean = (v: string | null | undefined, max = 1000) =>
    (v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
  const titles = Array.from(document.querySelectorAll('title'))
    .filter((t) => !t.closest('svg,template'))
    .map((t) => clean(t.textContent))
  const descriptions = Array.from(
    document.querySelectorAll('meta[name="description" i]'),
  ).map((m) => clean(m.getAttribute('content')))
  const title = titles[0] ?? ''
  const description = descriptions[0] ?? ''
  const absolute = (href: string | null) => {
    try {
      return href ? webUrl(href, pageUrl) : null
    } catch {
      return null
    }
  }
  const headings = Array.from(
    document.querySelectorAll('h1,h2,h3,h4,h5,h6'),
  ).map((h) => ({
    level: Number(h.tagName.slice(1)),
    text: clean(h.textContent, 200),
  }))
  const skips: { from: number; to: number; text: string }[] = []
  let prev = 0
  for (const h of headings) {
    if (h.level > prev + 1)
      skips.push({ from: prev, to: h.level, text: h.text })
    prev = h.level
  }
  const h1 = headings.filter((h) => h.level === 1).map((h) => h.text)
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()

  const sources: {
    source: string
    userAgent: string
    rules: string[]
  }[] = []
  for (const m of Array.from(
    document.querySelectorAll('meta[name][content]'),
  ).slice(0, 200)) {
    const name = (m.getAttribute('name') ?? '').toLowerCase()
    if (!['robots', 'googlebot', 'googlebot-news'].includes(name)) continue
    const agent = name === 'robots' ? '*' : name
    for (const [ua, rules] of parseRobotsRules(
      clean(m.getAttribute('content')),
      agent,
    ))
      sources.push({ source: 'meta', userAgent: ua, rules })
  }
  if (headers['x-robots-tag'])
    for (const [ua, rules] of parseRobotsRules(clean(headers['x-robots-tag'])))
      sources.push({ source: 'x-robots-tag', userAgent: ua, rules })
  const forGoogle = combineRobots(
    sources
      .filter((s) => ['*', 'googlebot'].includes(s.userAgent))
      .flatMap((s) => s.rules),
  )

  const htmlCanonicals = Array.from(
    document.querySelectorAll('link[rel~="canonical" i]'),
  )
    .slice(0, 10)
    .map((l) => absolute(l.getAttribute('href')))
    .filter((x): x is string => !!x)
  const headerCanonicals = canonicalLinks(headers.link ?? '')
    .map((href) => absolute(href))
    .filter((x): x is string => !!x)
  const canonicalSet = [...new Set([...htmlCanonicals, ...headerCanonicals])]

  const images = Array.from(document.querySelectorAll('img'))
  const missingAlt: string[] = []
  const emptyAlt: string[] = []
  for (const img of images) {
    const src =
      absolute(img.getAttribute('src')) ??
      clean(img.getAttribute('src') ?? '(no src)', 300)
    if (!img.hasAttribute('alt')) missingAlt.push(src)
    else if (!clean(img.getAttribute('alt'))) emptyAlt.push(src)
  }
  const viewport = clean(
    document.querySelector('meta[name="viewport" i]')?.getAttribute('content'),
    300,
  )
  return {
    url: pageUrl,
    title: { ...measureSnippet(title, 'title'), count: titles.length },
    description: {
      ...measureSnippet(description, 'description'),
      count: descriptions.length,
    },
    duplicates: {
      titleEqualsH1: !!title && h1.some((h) => norm(h) === norm(title)),
      descriptionEqualsTitle: !!title && norm(title) === norm(description),
    },
    robots: { sources, google: forGoogle },
    canonical: {
      html: htmlCanonicals,
      header: headerCanonicals,
      distinct: canonicalSet,
      selfReferencing:
        canonicalSet.length === 1 ? canonicalSet[0] === pageUrl : null,
    },
    headings: {
      outline: headings.slice(0, 300),
      h1Count: h1.length,
      skips,
    },
    images: {
      total: images.length,
      missingAlt: missingAlt.length,
      emptyAlt: emptyAlt.length,
      missingAltSources: missingAlt.slice(0, 100),
      emptyAltSources: emptyAlt.slice(0, 100),
    },
    lang: clean(document.documentElement?.getAttribute('lang'), 40),
    viewport,
  }
}

/** Findings for one metadata analysis. */
export function metaFindings(a: MetaAnalysis): Finding[] {
  const f: Finding[] = []
  const u = a.url
  if (!a.title.text)
    f.push(
      finding(
        'meta-title-missing',
        u,
        'No <title> text found in the fetched HTML.',
        'View source and confirm the <head> has a single <title> describing this page.',
        'error',
      ),
    )
  else if (a.title.desktop.risk === 'likely-truncated')
    f.push(
      finding(
        'meta-title-truncation',
        u,
        `Title is ${a.title.characters} characters, about ${a.title.widthPx} px at ${SERP_BUDGETS.title.fontSizePx} px, over the approximate ${a.title.desktop.budgetPx} px desktop budget.`,
        'Search the exact title in Google and check whether the shown title link ends with an ellipsis; move the key words to the front.',
      ),
    )
  if (a.title.count > 1)
    f.push(
      finding(
        'meta-title-multiple',
        u,
        `${a.title.count} <title> elements found; the first is used here.`,
        'View source and remove the extra <title> elements, often injected by a plugin or tag manager.',
      ),
    )
  if (!a.description.text)
    f.push(
      finding(
        'meta-description-missing',
        u,
        'No meta description found.',
        'View source for <meta name="description">; Google may build a snippet from page text instead.',
      ),
    )
  else if (a.description.desktop.risk === 'likely-truncated')
    f.push(
      finding(
        'meta-description-truncation',
        u,
        `Description is ${a.description.characters} characters, about ${a.description.widthPx} px, over the approximate ${a.description.desktop.budgetPx} px desktop budget.`,
        'Put the essential message in the first sentence; Google often rewrites or shortens snippets anyway.',
      ),
    )
  if (a.headings.h1Count === 0)
    f.push(
      finding(
        'h1-missing',
        u,
        'No H1 heading in the fetched HTML.',
        'Check whether the main heading is rendered by JavaScript or styled as a non-heading element.',
      ),
    )
  else if (a.headings.h1Count > 1)
    f.push(
      finding(
        'h1-multiple',
        u,
        `${a.headings.h1Count} H1 headings found.`,
        'Review whether one heading clearly names the page topic; several H1s are allowed but can blur the outline.',
      ),
    )
  for (const s of a.headings.skips.slice(0, 5))
    f.push(
      finding(
        'heading-level-skip',
        u,
        `Heading jumps from ${s.from ? `H${s.from}` : 'the start'} to H${s.to} at "${s.text}".`,
        'Check the heading outline in a screen reader or accessibility inspector and use the next level down.',
      ),
    )
  const g = a.robots.google
  if (g.noindex)
    f.push(
      finding(
        'page-noindex',
        u,
        `Google-applicable robots rules include noindex (sources: ${a.robots.sources.map((s) => s.source).join(', ')}).`,
        'Run URL Inspection in Search Console to confirm Google sees noindex, then decide if the page should be indexed.',
        'error',
      ),
    )
  if (g.nosnippet)
    f.push(
      finding(
        'page-nosnippet',
        u,
        g.maxSnippet === 0
          ? 'max-snippet:0 blocks text snippets.'
          : 'nosnippet blocks text snippets and use as direct input to AI Overviews and AI Mode.',
        'Confirm this restriction is intended; search the page in Google to see the result without a snippet.',
      ),
    )
  if (a.canonical.distinct.length > 1)
    f.push(
      finding(
        'canonical-conflict',
        u,
        `${a.canonical.distinct.length} different canonical URLs declared across HTML and Link headers.`,
        'Keep one canonical; check the HTML <link rel="canonical"> and the HTTP Link header agree.',
        'error',
      ),
    )
  if (a.images.missingAlt)
    f.push(
      finding(
        'image-alt-missing',
        u,
        `${a.images.missingAlt} of ${a.images.total} images have no alt attribute, first: ${a.images.missingAltSources[0]}.`,
        'Add alt text describing meaningful images; use alt="" for decorative ones.',
      ),
    )
  if (!a.viewport)
    f.push(
      finding(
        'viewport-missing',
        u,
        'No <meta name="viewport"> found.',
        'Open the page on a phone or in device emulation; add width=device-width, initial-scale=1.',
      ),
    )
  if (!a.lang)
    f.push(
      finding(
        'lang-missing',
        u,
        'The <html> element has no lang attribute.',
        'Add lang (for example lang="en") so assistive tech and translation pick the right language.',
      ),
    )
  return f
}

export async function fetchHtmlPage(
  url: string,
  ctx: RunContext,
): Promise<ResponseData> {
  const target = webUrl(url)
  const session = new CrawlSession({
    timeoutMs: 8000,
    ...ctx.network,
    maxRequests: Math.min(10, ctx.network?.maxRequests ?? 10),
  })
  return session.html(target, new URL(target).origin)
}

export async function pageMeta(input: { url: string }, ctx: RunContext) {
  const response = await fetchHtmlPage(input.url, ctx)
  const a = analyzeMeta(response.body, response.url, response.headers)
  return report(
    'page.meta',
    { status: response.status, redirects: response.redirects, ...a },
    [
      'Fetched HTML only; JavaScript was not executed.',
      'Pixel widths are approximations from a Helvetica-metric font table; Google publishes no truncation limit.',
    ],
    [
      ...(response.status >= 400
        ? [
            finding(
              'page-http-error',
              response.url,
              `The page returned HTTP ${response.status}.`,
              'Request the URL in a browser and check server or CDN logs.',
              'error',
            ),
          ]
        : []),
      ...metaFindings(a),
    ],
  )
}
