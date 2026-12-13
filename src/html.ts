import { parseHTML } from 'linkedom'
import { httpAlternates } from './hreflang-links.js'
import { type Finding, webUrl } from './model.js'
import type { ResponseData } from './network.js'
import { googleNoindex } from './robots-directives.js'

export type Page = {
  url: string
  status: number
  title: string
  description: string
  language: string
  headings: string[]
  canonicalElements?: number
  canonicals: string[]
  robots: string[]
  links: { url: string; text: string; nofollow: boolean }[]
  hreflang: { language: string; url: string; source?: 'http' }[]
  images: { total: number; missingAlt: number }
  /** Absolute image URLs from img src (first 200). */
  imageSources: string[]
  structuredData: { types: string[]; invalidBlocks: number; blocks: number }
  wordCount: number
  bytes: number
  redirects: ResponseData['redirects']
  truncated: string[]
  findings: Finding[]
  /** Visible body text; present only when requested with keepText. */
  text?: string
  /** Extra evidence; present only when requested with keepExtras. */
  extras?: PageExtras
}
export type PageExtras = {
  /** Parsed JSON-LD blocks (bounded); invalid blocks are omitted. */
  jsonLd: unknown[]
  /** Date signals found in markup (not JSON-LD). */
  dates: { source: string; value: string }[]
  /** HTTP Last-Modified header, if any. */
  lastModified: string
  /** H2 and H3 text (first 60). */
  subheadings: string[]
}
export function inspectHtml(
  response: ResponseData,
  options: { keepText?: boolean; keepExtras?: boolean } = {},
): Page {
  const { document } = parseHTML(response.body)
  const text = (value: string | null | undefined, max = 500) =>
    (value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
  const title = text(document.querySelector('title')?.textContent)
  const description = text(
    document
      .querySelector('meta[name="description" i]')
      ?.getAttribute('content'),
  )
  let base = response.url
  try {
    const b = document.querySelector('base[href]')?.getAttribute('href')
    if (b) base = webUrl(b, base)
  } catch {}
  const truncated: string[] = []
  function collect(selector: string, limit: number) {
    const nodes = document.querySelectorAll(selector)
    if (nodes.length > limit)
      truncated.push(`${selector}: retained ${limit} of ${nodes.length}`)
    return Array.from(nodes).slice(0, limit)
  }
  const absolute = (href: string | null) => {
    try {
      return href ? webUrl(href, base) : undefined
    } catch {
      return undefined
    }
  }
  const links: Page['links'] = []
  for (const a of collect('a[href]', 400)) {
    const url = absolute(a.getAttribute('href'))
    if (url)
      links.push({
        url,
        text: text(a.textContent, 120),
        nofollow: (a.getAttribute('rel') ?? '')
          .toLowerCase()
          .split(/\s+/)
          .includes('nofollow'),
      })
  }
  const declarations = collect('link[rel~="canonical" i]', 10)
  const canonicals = declarations
    .map((a) => absolute(a.getAttribute('href')?.trim() ?? null))
    .filter((x): x is string => !!x)
  const hreflang: Page['hreflang'] = collect(
    'link[rel~="alternate" i][hreflang]',
    50,
  ).flatMap((a) => {
    const url = absolute(a.getAttribute('href')?.trim() ?? null)
    const language = text(a.getAttribute('hreflang'), 41)
    if (!url || language.length > 40) {
      const note = 'Invalid HTML hreflang declarations were omitted.'
      if (!truncated.includes(note)) truncated.push(note)
      return []
    }
    return [{ language, url }]
  })
  if (response.headers.link) {
    const http = httpAlternates(response.headers.link, response.url)
    hreflang.push(...http.links)
    if (http.omitted)
      truncated.push(
        'Invalid, anchored or excess HTTP hreflang links were omitted.',
      )
  }
  const directive = (value: string | null) => {
    const normalized = (value ?? '').replace(/\s+/g, ' ').trim()
    if (
      normalized.length > 500 &&
      !truncated.includes('Robots directive limited to 500 characters')
    )
      truncated.push('Robots directive limited to 500 characters')
    // Do not turn a partial token or unfinished agent group into a directive.
    return normalized.length > 500
      ? normalized.slice(0, 500).replace(/[^,]*$/, '')
      : normalized
  }
  const robots = collect(
    'meta[name="robots" i],meta[name="googlebot" i]',
    20,
  ).map((a) => directive(a.getAttribute('content')))
  if (response.headers['x-robots-tag'])
    robots.push(directive(response.headers['x-robots-tag']))
  const structuredData = { types: [] as string[], invalidBlocks: 0, blocks: 0 }
  const jsonLd: unknown[] = []
  let jsonLdBytes = 0
  for (const script of collect('script[type="application/ld+json"]', 30)) {
    structuredData.blocks++
    try {
      const raw = script.textContent ?? ''
      const data: unknown = JSON.parse(raw)
      if (options.keepExtras && jsonLdBytes + raw.length <= 300_000) {
        jsonLd.push(data)
        jsonLdBytes += raw.length
      }
      let incomplete = false
      const queue: unknown[] = [data]
      let visited = 0
      while (queue.length && visited++ < 1000) {
        const value = queue.shift()
        if (Array.isArray(value)) {
          if (value.length > 50) incomplete = true
          queue.push(...value.slice(0, 50))
        } else if (value && typeof value === 'object') {
          const obj = value as Record<string, unknown>
          const t = obj['@type']
          for (const x of Array.isArray(t) ? t : [t])
            if (typeof x === 'string') {
              if (structuredData.types.length < 50)
                structuredData.types.push(x.slice(0, 100))
              else incomplete = true
            }
          if (obj['@graph']) queue.push(obj['@graph'])
        }
      }
      if (
        (incomplete || queue.length) &&
        !truncated.includes('Structured data traversal capped')
      )
        truncated.push('Structured data traversal capped')
    } catch {
      structuredData.invalidBlocks++
    }
  }
  const images = document.querySelectorAll('img')
  const imageSources = [
    ...new Set(
      Array.from(images)
        .map((i) => absolute(i.getAttribute('src')))
        .filter((x): x is string => !!x),
    ),
  ].slice(0, 200)
  const headings = collect('h1', 25).map((a) => text(a.textContent, 200))
  let extras: PageExtras | undefined
  if (options.keepExtras) {
    const dates: PageExtras['dates'] = []
    for (const el of Array.from(
      document.querySelectorAll('time[datetime]'),
    ).slice(0, 20))
      dates.push({
        source:
          /(?:^|\s)(?:dateModified|updated|modified|dt-updated)(?:$|\s)/i.test(
            [el.getAttribute('itemprop'), el.getAttribute('class')].join(' '),
          )
            ? 'time:modified'
            : /(?:^|\s)(?:datePublished|published|posted|dt-published)(?:$|\s)/i.test(
                  [el.getAttribute('itemprop'), el.getAttribute('class')].join(
                    ' ',
                  ),
                )
              ? 'time:published'
              : 'time',
        value: text(el.getAttribute('datetime'), 60),
      })
    for (const [selector, source] of [
      ['meta[property="article:published_time" i]', 'meta:published'],
      ['meta[property="article:modified_time" i]', 'meta:modified'],
      ['meta[property="og:updated_time" i]', 'meta:modified'],
      ['meta[name="date" i]', 'meta:date'],
      ['meta[name="last-modified" i]', 'meta:modified'],
      ['meta[itemprop="datePublished" i]', 'meta:published'],
      ['meta[itemprop="dateModified" i]', 'meta:modified'],
    ] as const)
      for (const el of Array.from(document.querySelectorAll(selector)).slice(
        0,
        5,
      ))
        dates.push({ source, value: text(el.getAttribute('content'), 60) })
    extras = {
      jsonLd,
      dates: dates.filter((d) => d.value),
      lastModified: text(response.headers['last-modified'], 80),
      subheadings: Array.from(document.querySelectorAll('h2,h3'))
        .slice(0, 60)
        .map((a) => text(a.textContent, 200)),
    }
  }
  for (const el of document.querySelectorAll('script,style,noscript'))
    el.remove()
  const content =
    document.querySelector('body')?.textContent ??
    document.documentElement?.textContent ??
    ''
  if (!document.documentElement)
    truncated.push('The response contained no HTML document element.')
  if (content.length > 200000)
    truncated.push('Body text limited to 200000 characters')
  const body = text(content, 200000)
  const page: Page = {
    url: response.url,
    status: response.status,
    title,
    description,
    language: text(document.documentElement?.lang, 40),
    headings,
    canonicalElements: declarations.length,
    canonicals,
    robots,
    links,
    hreflang,
    images: {
      total: images.length,
      missingAlt: Array.from(images).filter((i) => !i.hasAttribute('alt'))
        .length,
    },
    imageSources,
    structuredData: {
      ...structuredData,
      types: [...new Set(structuredData.types)].sort(),
    },
    wordCount: body.split(/\s+/).filter(Boolean).length,
    bytes: response.bytes,
    redirects: response.redirects,
    truncated,
    findings: [],
    ...(options.keepText ? { text: body } : {}),
    ...(extras ? { extras } : {}),
  }
  const add = (
    code: string,
    observation: string,
    verify: string,
    severity: Finding['severity'] = 'review',
  ) =>
    page.findings.push({ code, severity, url: page.url, observation, verify })
  if (response.status >= 400)
    add(
      'http-error',
      `HTTP ${response.status}`,
      'Request the live URL and inspect server or CDN logs.',
      'error',
    )
  if (!title)
    add(
      'title-missing',
      'No title element text found.',
      'Inspect the rendered page and set a descriptive title if this page should be searchable.',
    )
  if (!description)
    add(
      'description-missing',
      'No meta description found.',
      'Decide whether a page-specific search snippet description would help.',
    )
  if (headings.length !== 1)
    add(
      'heading-review',
      `${headings.length} H1 headings observed.`,
      'Review the heading hierarchy for readers; this count is not a ranking rule.',
    )
  if (canonicals.length > 1)
    add(
      'multiple-canonicals',
      `${canonicals.length} canonical links observed.`,
      'Check which canonical URL is intended and remove conflicting declarations.',
      'error',
    )
  if (canonicals.some((c) => c !== page.url))
    add(
      'canonical-target',
      'Canonical points to a different URL.',
      'Confirm that consolidation is intentional and inspect the destination.',
    )
  if (googleNoindex(robots))
    add(
      'indexing-directive',
      'A noindex or none directive was observed.',
      'Confirm the intended indexing policy before changing it.',
    )
  if (page.images.missingAlt)
    add(
      'image-alt',
      `${page.images.missingAlt} images have no alt attribute.`,
      'Add useful alternatives for meaningful images; decorative images can have empty alt.',
    )
  if (structuredData.invalidBlocks)
    add(
      'jsonld-invalid',
      `${structuredData.invalidBlocks} JSON-LD blocks could not be parsed.`,
      'Validate the JSON syntax, then separately check applicable structured-data requirements.',
      'error',
    )
  return page
}
