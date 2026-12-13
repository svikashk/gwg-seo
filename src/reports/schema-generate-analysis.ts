import { parseHTML } from 'linkedom'
import { validateJsonLd } from './deep-site-schema.js'

/*
 * Build suggested JSON-LD from facts visible on a page. Every property records
 * the element it came from; nothing is invented. Required properties that the
 * page does not show are left out and listed under toFill. Pure: no network.
 */

type Json = Record<string, unknown>
export type SuggestedEntity = {
  type: string
  jsonLd: Json
  /** Property name to the visible element (or URL part) it came from. */
  sources: Record<string, string>
  /** Required properties not visible on the page; add them by hand. */
  toFill: string[]
  /** Recommended properties not visible on the page. */
  recommendedMissing: string[]
  notes: string[]
}

const SOCIAL =
  /(^|\.)(linkedin\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|youtube\.com|github\.com|tiktok\.com|threads\.net|bsky\.app|mastodon\.social|wikipedia\.org|crunchbase\.com|g2\.com)$/i

const CURRENCY: Record<string, string> = {
  '€': 'EUR',
  '£': 'GBP',
  '₹': 'INR',
  USD: 'USD',
  EUR: 'EUR',
  GBP: 'GBP',
  INR: 'INR',
  JPY: 'JPY',
  CAD: 'CAD',
  AUD: 'AUD',
}
const PRICE =
  /(USD|EUR|GBP|INR|JPY|CAD|AUD|[$€£¥₹])\s?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)(?!\d|[.,]\d)/

export function suggestStructuredData(html: string, pageUrl: string) {
  const { document } = parseHTML(html)
  const page = new URL(pageUrl)
  const clean = (v: string | null | undefined, max = 300) =>
    (v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
  const abs = (href: string | null | undefined) => {
    if (!href) return undefined
    try {
      const u = new URL(href, pageUrl)
      return !u.username &&
        !u.password &&
        (u.protocol === 'http:' || u.protocol === 'https:')
        ? u.href
        : undefined
    } catch {
      return undefined
    }
  }
  // Remove hidden descendants before extracting textContent from any visible parent.
  for (const el of Array.from(
    document.querySelectorAll(
      'script,style,template,noscript,[hidden],[aria-hidden="true" i],[style]',
    ),
  )) {
    if (
      el.matches(
        'script,style,template,noscript,[hidden],[aria-hidden="true" i]',
      ) ||
      /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(
        el.getAttribute('style') ?? '',
      )
    )
      el.remove()
  }
  const visible = (el: Element | null | undefined) => {
    for (let e = el; e; e = e.parentElement)
      if (
        e.hasAttribute('hidden') ||
        e.getAttribute('aria-hidden') === 'true' ||
        /display\s*:\s*none/i.test(e.getAttribute('style') ?? '')
      )
        return false
    return !!el
  }
  const q = (sel: string) =>
    Array.from(document.querySelectorAll(sel)).filter(visible) as Element[]
  const entities: SuggestedEntity[] = []
  const notes: string[] = []
  const isHome = page.pathname === '/' || page.pathname === ''
  const h1 = q('h1')[0]
  const headline = clean(h1?.textContent, 110)

  // Organization: name from og:site_name or the logo's alt text.
  const footer = q('footer')[0]
  const logo = q(
    'header img, footer img, [class*="logo" i] img, img[class*="logo" i], img[alt*="logo" i], img[src*="logo" i]',
  ).find((img) =>
    /logo/i.test(
      `${img.getAttribute('src')} ${img.getAttribute('alt')} ${img.getAttribute('class')} ${img.parentElement?.getAttribute('class') ?? ''}`,
    ),
  )
  const siteName = clean(
    document
      .querySelector('meta[property="og:site_name"]')
      ?.getAttribute('content'),
    120,
  )
  const logoAlt = clean(logo?.getAttribute('alt'), 120).replace(/\s*logo$/i, '')
  const orgName = siteName || logoAlt
  if (orgName) {
    const sources: Record<string, string> = {
      name: siteName
        ? 'meta[property="og:site_name"] (shown as the site name in shares)'
        : 'logo img alt text',
      url: 'page URL origin',
    }
    const json: Json = { '@type': 'Organization', name: orgName }
    json.url = `${page.origin}/`
    const logoUrl = abs(logo?.getAttribute('src'))
    if (logoUrl) {
      json.logo = logoUrl
      sources.logo = `img src in ${logo?.closest('footer') ? 'footer' : 'header'}`
    }
    const scope = footer ? Array.from(footer.querySelectorAll('a[href]')) : []
    const same = [
      ...new Set(
        scope
          .map((a) => abs(a.getAttribute('href')))
          .filter((u): u is string => {
            if (!u) return false
            try {
              return SOCIAL.test(new URL(u).hostname)
            } catch {
              return false
            }
          }),
      ),
    ].slice(0, 12)
    if (same.length) {
      json.sameAs = same
      sources.sameAs = footer
        ? 'footer a[href] to profile sites'
        : 'a[href] to profile sites'
    }
    entities.push(
      entity(
        'Organization',
        json,
        sources,
        same.length
          ? [
              'Confirm every footer profile belongs to this organization before using sameAs.',
            ]
          : [],
      ),
    )
  } else
    notes.push(
      'No Organization suggested: no og:site_name and no logo image with alt text.',
    )

  if (isHome && orgName)
    entities.push(
      entity(
        'WebSite',
        { '@type': 'WebSite', name: orgName, url: `${page.origin}/` },
        { name: 'same as Organization name', url: 'page URL origin' },
        [],
      ),
    )

  // BreadcrumbList: visible breadcrumb nav first, URL path as a fallback.
  if (!isHome) {
    const nav = q(
      'nav[aria-label*="breadcrumb" i], [class*="breadcrumb" i], ol[itemtype*="BreadcrumbList"]',
    )[0]
    const crumbs: { name: string; item?: string }[] = []
    if (nav) {
      const links = Array.from(nav.querySelectorAll('a[href]'))
      for (const a of links) {
        const name = clean(a.textContent, 120)
        const item = abs(a.getAttribute('href'))
        if (name && item) crumbs.push({ name, item })
      }
      const current = clean(
        nav.querySelector('[aria-current], li:last-child')?.textContent,
        120,
      )
      if (current && current !== crumbs.at(-1)?.name)
        crumbs.push({ name: current, item: page.href })
    }
    if (crumbs.length >= 2) {
      entities.push(
        entity(
          'BreadcrumbList',
          breadcrumb(crumbs),
          { itemListElement: 'breadcrumb nav links (text and href)' },
          [],
        ),
      )
    } else {
      const segs = page.pathname.split('/').filter(Boolean)
      const path: { name: string; item?: string }[] = []
      let acc = ''
      for (const [i, s] of segs.entries()) {
        acc += `/${s}`
        const last = i === segs.length - 1
        path.push({
          name: last && headline ? headline : decodeSegment(s),
          item: `${page.origin}${acc}${last && page.pathname.endsWith('/') ? '/' : last ? '' : '/'}`,
        })
      }
      if (path.length >= 2)
        entities.push(
          entity(
            'BreadcrumbList',
            breadcrumb(path),
            {
              itemListElement:
                'URL path segments (last name from h1); no visible breadcrumb nav',
            },
            [],
            [
              'Names come from URL segments; replace them with the visible section labels before publishing.',
            ],
          ),
        )
    }
  }

  // Article: an <article> or dated byline with an H1.
  const article = q('article')[0]
  const scope = article ?? document.body ?? document.documentElement
  const author = Array.from(
    scope.querySelectorAll(
      '[rel~="author"], [itemprop="author"], [class*="author" i], [class*="byline" i]',
    ),
  )
    .filter(visible)
    .map((e) => ({
      el: e as Element,
      text: clean(e.textContent, 120).replace(/^(by|written by)\s+/i, ''),
    }))
    .find((a) => a.text && a.text.length <= 80)
  const times = Array.from(scope.querySelectorAll('time[datetime]')).filter(
    visible,
  ) as Element[]
  // The element's own itemprop/class wins; the text just before it is a fallback.
  const own = (e: Element) =>
    `${e.getAttribute('itemprop') ?? ''} ${e.getAttribute('class') ?? ''}`
  const lead = (e: Element) => {
    const prev = e.previousSibling?.textContent ?? ''
    return `${e.parentElement?.getAttribute('class') ?? ''} ${prev.slice(-40)}`
  }
  const pick = (re: RegExp) =>
    times.find((t) => re.test(own(t))) ??
    times.find((t) => !own(t).trim() && re.test(lead(t)))
  const modified = pick(/modif|updat/i)
  const published = pick(/publish|posted/i) ?? times.find((t) => t !== modified)
  if (headline && (article || author || published)) {
    const blog = /\/(blog|posts?|news)\//i.test(page.pathname)
    const type = blog ? 'BlogPosting' : 'Article'
    const json: Json = { '@type': type, headline }
    const sources: Record<string, string> = { headline: 'h1' }
    if (author) {
      const href = abs(
        author.el.getAttribute('href') ??
          author.el.querySelector('a')?.getAttribute('href'),
      )
      json.author = {
        '@type': 'Person',
        name: author.text,
        ...(href ? { url: href } : {}),
      }
      sources.author = 'visible byline element'
    }
    if (published) {
      json.datePublished = clean(published.getAttribute('datetime'), 40)
      sources.datePublished = 'time[datetime]'
    }
    if (modified) {
      json.dateModified = clean(modified.getAttribute('datetime'), 40)
      sources.dateModified = 'time[datetime] marked updated/modified'
    }
    const img = article?.querySelector('img[src]')
    const imgUrl = abs(img?.getAttribute('src'))
    if (imgUrl && visible(img)) {
      json.image = imgUrl
      sources.image = 'first img inside article'
    }
    json.mainEntityOfPage = page.href
    sources.mainEntityOfPage = 'page URL'
    entities.push(entity(type, json, sources, []))
  }

  // Product or SoftwareApplication: only with a visible price element.
  const visibleText = (el: Element | null) => {
    if (!el) return ''
    const copy = el.cloneNode(true) as Element
    for (const n of copy.querySelectorAll(
      'script,style,template,noscript,[hidden],[aria-hidden="true"],[style]',
    ))
      if (!visible(n) || /^(script|style|template|noscript)$/i.test(n.tagName))
        n.remove()
    return clean(copy.textContent, 400)
  }
  const priceEls = q(
    '[itemprop="price"], [class*="price" i], [id*="price" i], [data-price]',
  ).filter((e) => PRICE.test(visibleText(e)))
  const prices = new Set(
    priceEls.flatMap((e) =>
      Array.from(visibleText(e).matchAll(new RegExp(PRICE.source, 'g')), (m) =>
        m[0].replace(/\s+/g, ''),
      ),
    ),
  )
  const priceEl = priceEls[0]
  if (prices.size > 1)
    notes.push(
      'Multiple prices detected. Verify the offer and variant manually before adding Product or SoftwareApplication markup.',
    )
  else if (priceEl && headline) {
    const text = visibleText(priceEl)
    const m = text.match(PRICE)
    const price = (m?.[2] ?? '').replace(/,/g, '')
    const context = visibleText(priceEl.parentElement)
    const token = m?.[1] ?? ''
    const codes = (t: string) => [
      ...new Set(t.match(/\b(?:USD|CAD|AUD|JPY|EUR|GBP|INR)\b/g) ?? []),
    ]
    const explicit = codes(text)
    const nearby = explicit.length ? explicit : codes(context)
    const candidate = nearby.length === 1 ? nearby[0] : ''
    const allowed =
      token === '$'
        ? ['USD', 'CAD', 'AUD']
        : token === '¥'
          ? ['JPY']
          : [CURRENCY[token]]
    const currency = nearby.length
      ? candidate && allowed.includes(candidate)
        ? candidate
        : ''
      : (CURRENCY[token] ?? '')
    const software =
      /\b(?:software|saas|web app|mobile app|desktop app|application software)\b/i.test(
        `${headline} ${text} ${context}`,
      )
    const type = software ? 'SoftwareApplication' : 'Product'
    const json: Json = {
      '@type': type,
      name: headline,
      offers: {
        '@type': 'Offer',
        price,
        ...(currency ? { priceCurrency: currency } : {}),
      },
    }
    const sources: Record<string, string> = {
      name: 'h1',
      'offers.price': 'visible price element',
      ...(currency
        ? {
            'offers.priceCurrency': nearby.length
              ? 'visible currency code beside the price'
              : 'currency symbol in the price',
          }
        : {}),
    }
    const notesHere = software
      ? [
          'The heading or nearby text mentions software. Confirm that the offer covers the application itself.',
        ]
      : []
    if (!currency)
      notesHere.push(
        'The currency was ambiguous. Confirm the ISO currency code with the seller before publishing.',
      )
    const suggestion = entity(type, json, sources, notesHere)
    if (
      !currency &&
      !suggestion.toFill.some((k) => k.includes('priceCurrency'))
    )
      suggestion.toFill.push('offers.priceCurrency')
    entities.push(suggestion)
  } else
    notes.push(
      'No Product or SoftwareApplication suggested: no visible price element.',
    )

  // FAQPage: <details>/<summary> pairs or question headings with answers.
  const pairs: { q: string; a: string; from: string }[] = []
  for (const d of q('details')) {
    const s = d.querySelector('summary')
    const question = clean(s?.textContent, 300)
    const answer = clean(
      Array.from(d.childNodes)
        .filter((n) => n !== s)
        .map((n) => n.textContent ?? '')
        .join(' '),
      1500,
    )
    if (question && answer)
      pairs.push({ q: question, a: answer, from: 'details/summary' })
  }
  if (pairs.length < 2)
    for (const h of q('h2, h3, h4')) {
      const question = clean(h.textContent, 300)
      if (!question.endsWith('?')) continue
      const parts: string[] = []
      for (
        let n = h.nextElementSibling;
        n && !/^H[1-6]$/.test(n.tagName);
        n = n.nextElementSibling
      )
        parts.push(n.textContent ?? '')
      const answer = clean(parts.join(' '), 1500)
      if (answer)
        pairs.push({
          q: question,
          a: answer,
          from: 'question heading + following text',
        })
    }
  if (pairs.length >= 2) {
    const json: Json = {
      '@type': 'FAQPage',
      mainEntity: pairs.slice(0, 30).map((p) => ({
        '@type': 'Question',
        name: p.q,
        acceptedAnswer: { '@type': 'Answer', text: p.a },
      })),
    }
    entities.push(
      entity(
        'FAQPage',
        json,
        { mainEntity: [...new Set(pairs.map((p) => p.from))].join('; ') },
        [],
      ),
    )
  }

  const graph = entities.map((e) => e.jsonLd)
  const block = { '@context': 'https://schema.org', '@graph': graph }
  return {
    url: pageUrl,
    entities,
    jsonLd: graph.length ? block : null,
    notes,
  }
}

function decodeSegment(s: string) {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function breadcrumb(items: { name: string; item?: string }[]): Json {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((c, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: c.name,
      ...(c.item ? { item: c.item } : {}),
    })),
  }
}

/** Validate with the package's schema rules and split out what to fill. */
function entity(
  type: string,
  jsonLd: Json,
  sources: Record<string, string>,
  notes: string[],
  extra: string[] = [],
): SuggestedEntity {
  const result = validateJsonLd([
    { '@context': 'https://schema.org', ...jsonLd },
  ])
  const toFill: string[] = [],
    recommendedMissing: string[] = []
  const restricted: string[] = []
  for (const c of result.checks) {
    const where = c.topLevel ? '' : `${c.type}: `
    for (const e of c.errors) {
      const m = e.match(/^missing required (.+)$/)
      toFill.push(`${where}${m ? m[1] : e}`)
    }
    for (const w of c.warnings) {
      const m = w.match(/^missing recommended (.+)$/)
      if (m) recommendedMissing.push(`${where}${m[1]}`)
    }
    if (c.restricted) restricted.push(c.restricted)
  }
  return {
    type,
    jsonLd,
    sources,
    toFill: [...new Set(toFill)],
    recommendedMissing: [...new Set(recommendedMissing)],
    notes: [...new Set([...notes, ...extra, ...restricted])],
  }
}
