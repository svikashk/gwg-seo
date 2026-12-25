import { setTimeout as pause } from 'node:timers/promises'
import { parseHTML } from 'linkedom'
import { CrawlSession, seedFromSitemaps } from '../crawl.js'
import { failure, GwgError, webUrl } from '../model.js'
import type { NetworkOptions, ResponseData } from '../network.js'

/** Raw-HTML acquisition shared by the ai.* reports. Robots rules apply. */
export class AiFetcher {
  readonly session: CrawlSession
  private last = new Map<string, number>()
  constructor(options: NetworkOptions = {}) {
    this.session = new CrawlSession({
      ...options,
      maxRequests: options.maxRequests ?? 120,
    })
  }
  async get(
    url: string,
    maxBody = 2_000_000,
  ): Promise<{ response: ResponseData; ms: number }> {
    const target = webUrl(url)
    if (!(await this.session.allowed(target)))
      throw new GwgError(
        'ROBOTS_DISALLOWED',
        'The URL is disallowed for GWG-SEO in robots.txt.',
      )
    const origin = new URL(target).origin
    await pause(Math.max(0, (this.last.get(origin) ?? 0) + 200 - Date.now()))
    this.last.set(origin, Date.now())
    const started = Date.now()
    const response = await this.session.network.get(
      target,
      maxBody,
      async (next) =>
        new URL(next).origin === origin && (await this.session.allowed(next)),
    )
    return { response, ms: Date.now() - started }
  }
  /** Fetch without throwing; returns status 0 and an error code on failure. */
  async probe(url: string, maxBody = 512_000) {
    try {
      const { response, ms } = await this.get(url, maxBody)
      return { url, status: response.status, ms, response, error: '' }
    } catch (error) {
      return {
        url,
        status: 0,
        ms: 0,
        response: undefined,
        error: failure(error).code,
      }
    }
  }
}

export const text = (value: string | null | undefined, max = 500) =>
  (value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

export function isHtml(response: ResponseData) {
  return /^(text\/html|application\/xhtml\+xml)(;|$)/i.test(
    response.headers['content-type'] ?? '',
  )
}

/** A successful response alone cannot establish a usable text file. */
export function textEvidence(probe: Awaited<ReturnType<AiFetcher['probe']>>) {
  const { url, status, error, response } = probe
  const contentType = response?.headers['content-type'] ?? ''
  const mime = contentType.split(';')[0]?.trim().toLowerCase()
  const body = response?.body.trim() ?? ''
  let state: 'text' | 'html' | 'empty' | 'absent' | 'unknown' = 'unknown'
  if (status === 404 || status === 410) state = 'absent'
  else if (status === 200 && response) {
    if (!body) state = 'empty'
    else if (
      mime === 'text/html' ||
      mime === 'application/xhtml+xml' ||
      /^(?:<!doctype\s+html\b|<(?:html|head|body|title|main|div|h1|script)\b)/i.test(
        body
          .slice(0, 1500)
          .replace(/<!--[\s\S]*?-->/g, '')
          .trimStart(),
      )
    )
      state = 'html'
    else if (
      (!mime ||
        /^(?:text\/(?:plain|markdown|x-markdown)|application\/markdown)$/.test(
          mime,
        )) &&
      !body.includes('\0')
    )
      state = 'text'
  }
  return {
    url,
    status,
    error,
    contentType,
    bytes: response?.bytes ?? null,
    state,
    present: state === 'unknown' ? null : state === 'text',
  }
}

export function linkState(status: number) {
  if (status === 404 || status === 410) return 'dead'
  return status >= 200 && status < 300 ? 'ok' : 'unknown'
}

// The crawl policy treats most 4xx responses as an empty ruleset. Only a
// missing robots file justifies treating undeclared sitemaps as observed.
export function unknownPolicy(session: CrawlSession) {
  return [...session.policyNotes].some((note) => !/HTTP (404|410)\b/.test(note))
}

export async function llmsSeeds(
  session: CrawlSession,
  start: string,
  home: string,
  reasons: string[],
) {
  const gaps: string[] = []
  const seeds = await seedFromSitemaps(session, start, home, gaps)
  reasons.push(...session.policyNotes, ...gaps)
  return { ...seeds, complete: !unknownPolicy(session) && !gaps.length }
}

export type JsonLdNode = Record<string, unknown> & { types: string[] }

/** Parsed view of a fetched HTML document, bounded. */
export function parsePage(response: ResponseData) {
  const { document } = parseHTML(response.body)
  const base = response.url
  const abs = (href: string | null | undefined) => {
    try {
      return href ? webUrl(href, base) : undefined
    } catch {
      return undefined
    }
  }
  const jsonLd: JsonLdNode[] = []
  const nestedEntities = new WeakMap<JsonLdNode, string>()
  const referencedAuthors = new Set<string>()
  let invalidJsonLd = 0
  for (const s of Array.from(
    document.querySelectorAll('script[type="application/ld+json"]'),
  ).slice(0, 30)) {
    try {
      const queue: [unknown, string][] = [[JSON.parse(s.textContent ?? ''), '']]
      let visited = 0
      while (queue.length && visited++ < 500 && jsonLd.length < 200) {
        const [v, role] = queue.shift() ?? []
        if (Array.isArray(v)) {
          for (const item of v.slice(0, 50)) queue.push([item, role ?? ''])
        } else if (v && typeof v === 'object') {
          const o = v as Record<string, unknown>
          const t = o['@type']
          const types = (Array.isArray(t) ? t : [t]).filter(
            (x): x is string => typeof x === 'string',
          )
          if (role === 'author' && typeof o['@id'] === 'string')
            referencedAuthors.add(o['@id'])
          if (types.length) {
            const node = { ...o, types }
            if (role) nestedEntities.set(node, role)
            jsonLd.push(node)
          }
          if (o['@graph']) queue.push([o['@graph'], role ?? ''])
          for (const key of [
            'mainEntity',
            'publisher',
            'author',
            'itemListElement',
          ])
            if (o[key] && typeof o[key] === 'object')
              queue.push([o[key], role || key])
        }
      }
    } catch {
      invalidJsonLd++
    }
  }
  const scripts = document.querySelectorAll('script').length
  const headings = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'))
    .slice(0, 300)
    .map((h) => ({
      level: Number(h.tagName.slice(1)),
      text: text(h.textContent, 200),
      element: h,
    }))
  const meta = (selector: string) =>
    text(document.querySelector(selector)?.getAttribute('content'))
  const anchors = document.querySelectorAll('a[href]')
  const links = Array.from(anchors)
    .slice(0, 1000)
    .flatMap((a) => {
      const url = abs(a.getAttribute('href'))
      return url ? [{ url, text: text(a.textContent, 120), element: a }] : []
    })
  const alternates = Array.from(
    document.querySelectorAll('link[rel~="alternate" i][href]'),
  ).map((l) => ({
    type: text(l.getAttribute('type'), 100).toLowerCase(),
    url: abs(l.getAttribute('href')) ?? '',
  }))
  const main = document.querySelector('main,article,[role="main"]')
  for (const el of document.querySelectorAll('script,style,noscript,template'))
    el.remove()
  if (!document.documentElement)
    throw new GwgError('NO_TEXT', 'No HTML document element to inspect.')
  const words = (value: string | null | undefined) =>
    text(value, 400_000).split(/\s+/).filter(Boolean).length
  return {
    document,
    url: response.url,
    status: response.status,
    title: text(document.querySelector('title')?.textContent),
    description: meta('meta[name="description" i]'),
    siteName: meta('meta[property="og:site_name" i]'),
    language: text(document.documentElement?.getAttribute('lang'), 40),
    canonical:
      abs(
        document
          .querySelector('link[rel~="canonical" i]')
          ?.getAttribute('href'),
      ) ?? '',
    headings,
    links,
    linksClipped: anchors.length > 1000,
    alternates,
    jsonLd,
    invalidJsonLd,
    nestedEntities,
    referencedAuthors,
    scripts,
    wordCount: words(document.body?.textContent),
    mainWordCount: main ? words(main.textContent) : 0,
    hasMain: !!main,
    meta,
    abs,
    main,
  }
}
export type ParsedPage = ReturnType<typeof parsePage>

/** Same-origin page links from a parsed page, excluding files and fragments. */
export function pageLinks(page: ParsedPage, origin: string, limit: number) {
  const out: string[] = []
  for (const l of page.links) {
    const u = new URL(l.url)
    u.search = ''
    if (
      u.origin !== origin ||
      /\.(pdf|jpe?g|png|gif|svg|webp|avif|zip|mp4|mp3|xml|txt|css|js)$/i.test(
        u.pathname,
      )
    )
      continue
    const href = u.href
    if (href === `${origin}/` || out.includes(href)) continue
    out.push(href)
    if (out.length >= limit) break
  }
  return out
}

/** Resolve a start page plus up to `count` additional same-origin pages. */
export async function collectPages(
  fetcher: AiFetcher,
  start: string,
  extra: string[] | undefined,
  count: number,
  reasons: string[],
) {
  const origin = new URL(start).origin
  const pages: (ParsedPage & { ms: number })[] = []
  const failures: { url: string; code: string }[] = []
  const load = async (url: string) => {
    try {
      const { response, ms } = await fetcher.get(url)
      if (response.status !== 200 || !isHtml(response)) {
        failures.push({
          url,
          code:
            response.status === 200 ? 'NOT_HTML' : `HTTP_${response.status}`,
        })
        return undefined
      }
      const page = { ...parsePage(response), ms }
      pages.push(page)
      return page
    } catch (error) {
      failures.push({ url, code: failure(error).code })
      return undefined
    }
  }
  const home = await load(start)
  let targets = (extra ?? []).map((u) => webUrl(u))
  if (extra === undefined && home) targets = pageLinks(home, origin, count)
  for (const url of targets.slice(0, count)) await load(url)
  if (extra && extra.length > count)
    reasons.push(`Only the first ${count} supplied URLs were inspected.`)
  if (failures.length)
    reasons.push('Some pages could not be fetched; see failures.')
  return { home, pages, failures }
}

export function hostOf(value: string) {
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).hostname
      .toLowerCase()
      .replace(/^www\./, '')
  } catch {
    return value.toLowerCase().replace(/^www\./, '')
  }
}

export const FETCHED_HTML_ONLY =
  'Fetched HTML only; JavaScript was not executed, so client-rendered content is not observed.'
export const NO_VISIBILITY_CLAIM =
  'These observations describe what crawlers can read. They do not measure or guarantee inclusion or citation by any AI system.'

/** Question-shaped heading text (starts with a question word or ends in "?"). */
export const QUESTION =
  /^(what|why|how|when|where|who|which|can|does|do|is|are|should|will)\b|\?$/i

// A template or image credit can use the same CSS class as an article byline.
const CREDIT =
  /^(?:(?:site|website|theme|image|photo|design|template|illustration|graphics?|video|icons?)\s+(?:credits?(?:\s+to)?|by)|(?:powered|hosted|designed|built|developed|maintained|provided|sponsored|made)\s+by)\b/i
// "By", "Medically reviewed by" or "Author:" in front of a name.
const BY = /^(?:(?:\p{L}+\s+){0,2}by|authors?)\b\s*:?\s*/iu
// Two to five capitalized words, or a name in a script without capitals.
const PERSON =
  /^(?:\p{Lu}[\p{L}\p{M}.'’-]*(?:\s(?:(?:de|del|della|der|den|van|von|da|di|dos|la|le|el|al|bin|ibn|y)\s){0,2}\p{Lu}[\p{L}\p{M}.'’-]*){1,4}|\p{Lo}[\p{Lo}\p{M}\s・·]{1,30})$/u
// Capitalized interface text that can sit next to a name.
const LABEL =
  /\b(?:about|all|articles?|authors?|bio|contributors?|editors?|follow|last|meet|more|posts?|profile|published|read|reviewed|share|subscribe|updated|view|writers?|written|checked)\b/i
const AUTHOR_PATH =
  /(?:\/(?:authors?|writers?|contributors?|columnists?|reporters?|journalists?)|^\/by)\/[^/]+/i
const OTHER_PEOPLE =
  '[class*="comment" i],[class*="testimonial" i],[class*="quote" i],[class*="related" i],blockquote'

/** Names at the start of a line: "By Dana Reed, May 1" gives "Dana Reed". */
function leadingNames(value: string) {
  const line = value.replace(BY, '').split(/\s*[|·•–—]\s*|\s-\s/)[0] ?? ''
  const parts = line.split(/\s*,\s*(?:(?:and|&)\s+)?|\s+(?:and|&)\s+/)
  const list = /[\s,](?:and|&)\s/.test(line) ? parts : parts.slice(0, 1)
  const end = list.findIndex((part) => !PERSON.test(part) || LABEL.test(part))
  return (end < 0 ? list : list.slice(0, end)).join(', ')
}

/** Text between tags. React splits one line with empty comments, so join across them. */
function* textLines(node: Node): Generator<string> {
  let run = ''
  for (const child of node.childNodes) {
    if (child.nodeType === 3) run += child.textContent ?? ''
    if (child.nodeType !== 1) continue
    if (run.trim()) yield text(run, 200)
    run = ''
    yield* textLines(child)
  }
  if (run.trim()) yield text(run, 200)
}

/** A name that has its own text, so a job title beside it is not read as part of it. */
function nameIn(el: Element) {
  for (const line of textLines(el)) {
    const name = CREDIT.test(line) ? '' : leadingNames(line)
    if (name) return name
  }
  return leadingNames(text(el.textContent, 120))
}

/** "post-author", "authorName" and "c-byline" mark an author. "authority" and "photo-author" do not. */
function marksAuthor(el: Element) {
  const words = ['class', 'id', 'data-testid', 'data-component']
    .map((name) => el.getAttribute(name) ?? '')
    .join(' ')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/)
  return (
    words.some((w) => /^(?:authors?|bylines?)$/.test(w)) &&
    !words.some((w) =>
      /^(?:comments?|reviews?|testimonials?|quotes?|related|photos?|images?|credits?|captions?|role|title|job|position|bio|date|time|social)$/.test(
        w,
      ),
    )
  )
}

/** A link to an author page on the same site, outside running text. */
function isProfile(p: ParsedPage, link: Element) {
  const url = p.abs(link.getAttribute('href'))
  if (!url || hostOf(url) !== hostOf(p.url)) return false
  if (!AUTHOR_PATH.test(new URL(url).pathname)) return false
  const sentence = text(link.closest('p,li')?.textContent, 600)
  return sentence.split(' ').length <= 25
}

type NamedAuthor = { name: string; organization: boolean }

const linksAway = (heading: Element) =>
  /^(?!#)./.test(
    (heading.closest('a[href]') ?? heading.querySelector('a[href]'))
      ?.getAttribute('href')
      ?.trim() ?? '',
  )

/** Authors named in the page's own markup, following JSON-LD @id references. */
function markupAuthors(p: ParsedPage): NamedAuthor[] {
  const meta = p.meta('meta[name="author" i]')
  const declared = p.jsonLd
    .flatMap((n) => n.author)
    .map((a): NamedAuthor => {
      if (typeof a === 'string') return { name: text(a), organization: false }
      const ref = (a ?? {}) as Record<string, unknown>
      const node = ref.name
        ? ref
        : (p.jsonLd.find((n) => ref['@id'] && n['@id'] === ref['@id']) ?? ref)
      return {
        name: typeof node.name === 'string' ? text(node.name) : '',
        organization:
          !!node['@type'] && ![node['@type']].flat().includes('Person'),
      }
    })
  return [{ name: meta, organization: false }, ...declared].filter(
    (a) => a.name,
  )
}

/** The author a reader can see: a byline, a name beside the headline, or the
 * markup's own author written out on the page. */
export function visibleAuthor(p: ParsedPage) {
  const scope = p.main ?? p.document.body
  if (!scope) return ''
  for (const el of scope.querySelectorAll(
    '[rel~="author"],.author,.byline,[itemprop="author"]',
  )) {
    const candidate = text(el.textContent, 120)
    if (!candidate.replace(BY, '') || CREDIT.test(candidate)) continue
    return nameIn(el) || candidate
  }
  // Beside the headline: before the first section that follows an opening paragraph.
  const h1 = scope.querySelector('h1')
  let afterHeadline = !h1
  let opened = false
  for (const el of scope.querySelectorAll(
    'h1,h2,h3,h4,p,a[href],[class],[id],[data-testid],[data-component]',
  )) {
    if (el === h1) afterHeadline = true
    if (el.tagName === 'H2' && afterHeadline && opened) break
    // A linked heading starts a list of other articles, each with its own author.
    if (/^H[2-4]$/.test(el.tagName) && linksAway(el)) break
    const paragraph = el.tagName === 'P' && afterHeadline && !opened
    const profile = el.tagName === 'A' && isProfile(p, el)
    if (!paragraph && !profile && !marksAuthor(el)) continue
    const content = text(el.textContent, 600)
    const words = content.split(' ').length
    if (paragraph && words >= 8) opened = true
    if (!profile && !marksAuthor(el)) continue
    if (!content || words > 60 || el.querySelector('h1,h2')) continue
    const box = el.closest(OTHER_PEOPLE)
    if (CREDIT.test(content) || (box && !box.contains(h1 ?? scope))) continue
    const name = nameIn(el)
    if (name) return name
  }
  const named = markupAuthors(p)
    .filter(
      (a) => !a.organization && PERSON.test(a.name) && a.name !== p.siteName,
    )
    .map((a) => a.name.toLowerCase())
  if (named.length)
    for (const line of textLines(scope)) {
      const name = leadingNames(line)
      if (name && named.includes(name.toLowerCase())) return name
    }
  return ''
}

/** Author signal from meta author, a visible byline, or JSON-LD author. */
export function authorOf(p: ParsedPage) {
  return (
    p.meta('meta[name="author" i]') ||
    visibleAuthor(p) ||
    markupAuthors(p)[0]?.name ||
    ''
  )
}

/** Published and modified dates from meta tags, JSON-LD, or time elements. */
export function datesOf(p: ParsedPage) {
  const ld = (key: string) =>
    (p.jsonLd.map((n) => n[key]).find((d) => typeof d === 'string') as
      | string
      | undefined) ?? ''
  const published =
    p.meta('meta[property="article:published_time" i]') ||
    ld('datePublished') ||
    text(
      (p.main ?? p.document)
        .querySelector(
          'time[itemprop~="datePublished" i],time.published,time.dt-published',
        )
        ?.getAttribute('datetime'),
      40,
    )
  const modified =
    p.meta('meta[property="article:modified_time" i]') ||
    ld('dateModified') ||
    text(
      (p.main ?? p.document)
        .querySelector(
          'time[itemprop~="dateModified" i],time.updated,time.dt-updated',
        )
        ?.getAttribute('datetime'),
      40,
    )
  return { published, modified }
}

/**
 * Put spaces around block elements so textContent does not run adjacent
 * blocks together ("PriceIn stock"). Mutates the parsed document; idempotent
 * enough for text matching (extra spaces collapse).
 */
export function spaceBlocks(document: ParsedPage['document']) {
  for (const el of Array.from(
    document.querySelectorAll(
      'p,div,li,h1,h2,h3,h4,h5,h6,td,th,tr,dt,dd,br,section,article,header,footer,blockquote,figcaption,label,button,option',
    ),
  ).slice(0, 20_000)) {
    el.before(' ')
    el.after(' ')
  }
}

/** Exclude explicit non-content elements without claiming to evaluate stylesheets. */
export function removeHidden(document: ParsedPage['document']) {
  for (const el of document.querySelectorAll(
    '[hidden],[aria-hidden="true" i],[style]',
  )) {
    if (
      el.hasAttribute('hidden') ||
      el.getAttribute('aria-hidden')?.toLowerCase() === 'true' ||
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!\s*important\s*)?(?:;|$)/i.test(
        el.getAttribute('style') ?? '',
      )
    ) {
      // Preserve the document shell when its entire content is hidden.
      if (el === document.documentElement || el.tagName === 'BODY')
        el.replaceChildren()
      else el.remove()
    }
  }
}

/** Narrow the parsed page to its editorial content, preserving structured metadata.
 * Apply only to pages used for content checks, never to link-discovery samples. */
export function editorialPage(page: ParsedPage) {
  removeHidden(page.document)
  for (const el of page.document.querySelectorAll(
    'nav,footer,[role="navigation"],[role="contentinfo"]',
  ))
    el.remove()
  const main = page.document.querySelector('main,article,[role="main"]')
  const scope = main ?? page.document.body
  spaceBlocks(page.document)
  const contains = (element: Element) =>
    !!scope?.contains(element) && page.document.contains(element)
  return {
    ...page,
    main,
    scope,
    headings: page.headings
      .filter((h) => contains(h.element))
      .map((h) => ({ ...h, text: text(h.element.textContent, 200) }))
      .filter((h) => h.text),
    links: page.links.filter((l) => contains(l.element)),
  }
}
