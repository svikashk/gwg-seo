import { parseHTML } from 'linkedom'
import {
  AMBIGUOUS_TOOLS,
  BILLING,
  CAPTCHA,
  EMBEDS,
  LIMIT,
  PLAN_WORD,
  SECURITY,
  TOOL_NAMES,
  WITHHELD,
} from './buyer-data.js'

export type Passage = {
  url: string
  heading: string
  text: string
  /** Navigation, header or footer text: usable as evidence, never ranked. */
  chrome: boolean
}
export type Price = {
  amount: number
  currency: string
  plan: string
  /** Text around the amount. */
  context: string
  /** A billing unit or period sits next to the amount. */
  billed: boolean
}

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD'])
const INLINE = new Set(
  'SPAN B STRONG I EM SUP SUB SMALL A FONT MARK U S DEL INS BDI DATA TIME LABEL ABBR NUMBER-FLOW NUMBER-FLOW-REACT'.split(
    ' ',
  ),
)
const HEADING = /^H[1-6]$/
const words = (value: string) => value.split(/\s+/).filter(Boolean).length

type Line = { text: string; heading: boolean; chrome: boolean }

/** Text in reading order, one line per block. Image alt text is kept. */
export function linesOf(html: string): Line[] {
  // Body tags are optional in HTML; the parser needs them to keep the content.
  const { document } = parseHTML(
    /<body[\s>]/i.test(html) ? html : `<html><body>${html}</body></html>`,
  )
  const root = document.body ?? document.documentElement
  if (!root) return []
  const lines: Line[] = []
  let buffer = ''
  let nodes = 0
  const flush = (heading: boolean, chrome: boolean) => {
    const text = buffer.replace(/[\s​ ]+/g, ' ').trim()
    buffer = ''
    if (text) lines.push({ text: text.slice(0, 4000), heading, chrome })
  }
  const walk = (
    node: Node,
    heading: boolean,
    chrome: boolean,
    depth: number,
  ) => {
    if (depth > 200 || nodes++ > 150_000) return
    if (node.nodeType === 3) {
      buffer += node.nodeValue ?? ''
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    const tag = el.tagName.toUpperCase()
    if (SKIP.has(tag)) return
    if (tag === 'IMG') {
      const alt = (el.getAttribute('alt') ?? '').trim()
      if (alt && alt.length <= 80) buffer += ` ${alt} `
      return
    }
    const block = !INLINE.has(tag)
    const h = heading || HEADING.test(tag)
    const c =
      chrome ||
      tag === 'NAV' ||
      tag === 'FOOTER' ||
      /^(?:navigation|contentinfo)$/.test(el.getAttribute('role') ?? '')
    if (block) flush(heading, chrome)
    for (const child of Array.from(el.childNodes)) walk(child, h, c, depth + 1)
    if (block) flush(h, c)
  }
  walk(root as unknown as Node, false, false, 0)
  flush(false, false)
  return lines
}

export function markdownLines(body: string): Line[] {
  return body
    .replace(/^---\n[\s\S]*?\n---\n/, '')
    .split('\n')
    .map((raw) => ({
      heading: /^\s{0,3}#{1,6}\s/.test(raw),
      text: raw
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[*_`>|]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
      chrome: false,
    }))
    .filter((line) => line.text)
}

/** Split at headings, joining short sections so a plan keeps its price. */
export function passagesOf(url: string, lines: Line[]): Passage[] {
  const out: Passage[] = []
  let current: Passage | undefined
  let size = 0
  const push = () => {
    if (current?.text) out.push(current)
    current = undefined
    size = 0
  }
  for (const line of lines) {
    const count = words(line.text)
    if (
      current &&
      (current.chrome !== line.chrome ||
        (line.heading && size >= 60) ||
        size + count > 260)
    )
      push()
    if (!current)
      current = {
        url,
        heading: line.heading ? line.text.slice(0, 160) : '',
        text: '',
        chrome: line.chrome,
      }
    current.text += (current.text ? '\n' : '') + line.text
    size += count
  }
  push()
  return out
}

const CURRENCY: Record<string, string> = {
  $: 'USD',
  US$: 'USD',
  '€': 'EUR',
  '£': 'GBP',
  '₹': 'INR',
}
function number(raw: string) {
  // 49,00 is a European decimal; 4,900 is a thousands separator.
  const value = /^\d{1,3}(?:\.\d{3})*,\d{2}$/.test(raw)
    ? raw.replace(/\./g, '').replace(',', '.')
    : raw.replace(/,/g, '')
  return Number(value)
}
const AMOUNT =
  /(US\$|[$€£₹]|\b(?:USD|EUR|GBP|INR)\b)\s*(\d[\d,.]*\d|\d)(\s?(?:[kKmMbB]\b|million|billion|bn\b))?(\+?\s*(?:\/|per\b|a (?:month|year))\s*\w*)?|(?<![\d.,])(\d[\d,.]*\d|\d)\s?(€|USD\b|EUR\b|GBP\b)/g

/**
 * Amounts with a currency. "$3K per year" is a price; "$10M raised" is not, so
 * a magnitude only counts when a billing period follows it.
 */
export function pricesIn(text: string): Price[] {
  const lines = text.split('\n')
  const out: Price[] = []
  lines.forEach((line, index) => {
    for (const match of line.matchAll(AMOUNT)) {
      let amount = number(match[2] ?? match[5] ?? '')
      if (match[3]) {
        if (!match[4] || !/k/i.test(match[3])) continue
        amount *= 1000
      }
      if (!Number.isFinite(amount)) continue
      const symbol = match[1] ?? match[6] ?? ''
      const at = match.index ?? 0
      const near = line.slice(Math.max(0, at - 45), at + match[0].length + 50)
      // Price cards often break the amount, unit and period over a few lines.
      const after =
        line.length < 80 ? lines.slice(index + 1, index + 5).join(' ') : ''
      const context = `${near} ${after.slice(0, 110)}`
        .replace(/\s+/g, ' ')
        .trim()
      let plan = ''
      for (let back = index; back >= Math.max(0, index - 8) && !plan; back--) {
        const candidate = (lines[back] ?? '').replace(/[:*]+$/, '').trim()
        // A plan that says "Custom" has no amount; the next figure is not its price.
        if (back < index && WITHHELD.test(candidate)) break
        if (
          PLAN_WORD.test(candidate) &&
          !(amount > 0 && /^free/i.test(candidate))
        )
          plan = candidate
      }
      if (!plan) {
        const before = line.slice(Math.max(0, at - 60), at)
        plan =
          before.match(
            /\b(Free|Hobby|Starter|Basic|Essentials?|Standard|Core|Plus|Pro|Professional|Team|Growth|Scale|Business|Premium|Advanced|Agency|Max|Ultra|Unlimited|Enterprise)\b(?!.*\b(?:Free|Hobby|Starter|Basic|Essentials?|Standard|Core|Plus|Pro|Professional|Team|Growth|Scale|Business|Premium|Advanced|Agency|Max|Ultra|Unlimited|Enterprise)\b)/,
          )?.[1] ?? ''
      }
      out.push({
        amount,
        currency: CURRENCY[symbol] ?? symbol,
        plan,
        context,
        billed: BILLING.test(context),
      })
    }
  })
  return out
}

// Money that is not the product's price: savings, funding, revenue, credits.
const NOT_A_PRICE =
  /\b(?:sav(?:e|es|ed|ing|ings)|raised|funding|revenue|pipeline|valuation|arr|roi|generated|closed|worth|salary|budget|deals? (?:of|worth)|in value|cash ?back|refund|total(?: cost)?:|for example|tip)\b/i
/** Paid plan prices: a positive amount beside a plan name or a billing unit. */
export function planPrices(text: string) {
  return pricesIn(text).filter(
    (p) =>
      p.amount > 0 &&
      (p.billed || p.plan) &&
      !(NOT_A_PRICE.test(p.context.slice(0, 110)) && !(p.billed && p.plan)),
  )
}

export function limitsIn(text: string) {
  return [
    ...new Set(
      [...text.matchAll(LIMIT)]
        .map((m) => m[0].replace(/\s+/g, ' ').trim())
        // "2,000+ teams" and "18K+ campaigns" are customer statistics.
        .filter(
          (m) => /^(?:up to|includes?)/i.test(m) || !/\d\s?[km]?\+/i.test(m),
        ),
    ),
  ]
}
export function plansIn(text: string) {
  const seen = new Map<string, string>()
  for (const line of text.split('\n')) {
    const name = line.replace(/[:*]+$/, '').trim()
    if (
      PLAN_WORD.test(name) &&
      !/^(?:unlimited|custom|company|free trial)$/i.test(name) &&
      !seen.has(name.toLowerCase())
    )
      seen.set(name.toLowerCase(), name)
  }
  return [...seen.values()]
}

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const TOOL_PATTERNS = TOOL_NAMES.map(
  (name) =>
    [name, new RegExp(`(?<![\\w.-])${escaped(name)}(?![\\w-])`)] as const,
)
/** Named products in text. Everyday words count only when `strict` is false. */
export function toolsIn(text: string, strict: boolean, own = '') {
  const plain = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '')
  const self = plain(own)
  return TOOL_PATTERNS.filter(
    ([name, pattern]) =>
      // Its own name is not an integration, also as "Copper CRM" or "ashbyhq".
      !(name.length > 3 && self.startsWith(plain(name))) &&
      !(strict && AMBIGUOUS_TOOLS.has(name)) &&
      pattern.test(text),
  ).map(([name]) => name)
}

export function securityIn(text: string, securityPage: boolean) {
  return SECURITY.flatMap(([label, pattern, anywhere]) => {
    const match = anywhere || securityPage ? text.match(pattern) : null
    return match ? [{ label, match: match[0] }] : []
  })
}

export type Offer = { name: string; amount: number; currency: string }
/** Offer prices anywhere in the parsed JSON-LD blocks (bounded). */
export function offersIn(blocks: unknown[]): Offer[] {
  const out: Offer[] = []
  const queue: [unknown, string][] = blocks.map((b) => [b, ''])
  let visited = 0
  while (queue.length && visited++ < 3000 && out.length < 60) {
    const [value, parent] = queue.shift() as [unknown, string]
    if (Array.isArray(value))
      for (const v of value.slice(0, 80)) queue.push([v, parent])
    else if (value && typeof value === 'object') {
      const o = value as Record<string, unknown>
      const name = typeof o.name === 'string' ? o.name.slice(0, 120) : parent
      const type = String(o['@type'] ?? '')
      if (/Offer|PriceSpecification/.test(type)) {
        const raw = o.price ?? o.lowPrice
        const amount =
          typeof raw === 'number' ? raw : number(String(raw ?? '').trim())
        if (raw !== undefined && raw !== '' && Number.isFinite(amount))
          out.push({
            name,
            amount,
            currency: String(o.priceCurrency ?? '').slice(0, 8),
          })
      }
      for (const v of Object.values(o))
        if (v && typeof v === 'object') queue.push([v, name])
    }
  }
  return out
}

export function jsonLdBlocks(html: string) {
  const blocks: unknown[] = []
  for (const m of [
    ...html.matchAll(
      /<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi,
    ),
  ].slice(0, 30))
    try {
      blocks.push(JSON.parse(m[1] ?? ''))
    } catch {}
  return blocks
}

export type FormEvidence = {
  forms: { fields: number; required: number }[]
  embeds: string[]
  /** Booking pages reachable by a plain link or frame URL. */
  bookingLinks: string[]
  captcha: boolean
  emails: string[]
  phones: string[]
}
/** Contact routes in one version of a page. Forms are read, never submitted. */
export function contactIn(html: string, site = ''): FormEvidence {
  const { document } = parseHTML(html)
  const forms = Array.from(document.querySelectorAll('form'))
    .slice(0, 20)
    .map((form) => {
      const inputs = Array.from(
        form.querySelectorAll('input,select,textarea'),
      ).filter(
        (el) =>
          !/^(?:hidden|submit|button|search|image|reset)$/i.test(
            el.getAttribute('type') ?? '',
          ),
      )
      return {
        fields: inputs.length,
        required: inputs.filter(
          (el) =>
            el.hasAttribute('required') ||
            el.getAttribute('aria-required') === 'true',
        ).length,
      }
    })
    // One field is a newsletter or search box, not a way to reach sales.
    .filter((form) => form.fields >= 2)
  const sources = [
    ...html.matchAll(
      /(?:src|href|action|data-url|data-src)=["']([^"']+)["']/gi,
    ),
  ].map((m) => m[1] ?? '')
  const inline = html.slice(0, 2_000_000)
  const embeds = EMBEDS.filter(
    ([, pattern]) =>
      sources.some((s) => pattern.test(s)) ||
      new RegExp(`["'](?:https?:)?//[^"']*(?:${pattern.source})`, 'i').test(
        inline,
      ),
  ).map(([name]) => name)
  const bookingLinks = [
    ...new Set(
      Array.from(document.querySelectorAll('a[href],iframe[src],[data-src]'))
        .map(
          (el) =>
            el.getAttribute('href') ||
            el.getAttribute('src') ||
            el.getAttribute('data-src') ||
            '',
        )
        .filter(
          (u) =>
            /^(?:https?:)?\/\/(?:[\w-]+\.)*(?:calendly\.com|cal\.com|savvycal\.com|meetings(?:-[a-z0-9]+)?\.hubspot\.com|chilipiper\.com|typeform\.com\/to)\/./i.test(
              u,
            ) && !(site && u.split('/')[2]?.endsWith(site)),
        ),
    ),
  ].slice(0, 5)
  const scheme = (name: string) => [
    ...new Set(
      Array.from(document.querySelectorAll(`a[href^="${name}:" i]`)).flatMap(
        (el) => {
          const raw = (el.getAttribute('href') ?? '')
            .slice(name.length + 1)
            .split('?')[0]
          return raw ? [raw.trim().slice(0, 120)] : []
        },
      ),
    ),
  ]
  return {
    forms,
    embeds,
    bookingLinks,
    captcha: CAPTCHA.test(inline),
    emails: scheme('mailto').slice(0, 5),
    phones: scheme('tel').slice(0, 5),
  }
}

/**
 * Signs that a pricing page has amounts the server text does not show: billing
 * wording with no amount, or plan prices inside scripts and attributes.
 */
export function hiddenPriceSigns(html: string, text: string) {
  const signs: string[] = []
  const billing = text.match(
    /(?:\/|\bper )\s?(?:user|seat|member)\s?(?:\/|per |,? ?billed)\s?\w*|(?:\/|\bper )\s?(?:month|mo|year|yr)\b[^\n]{0,20}|\bbilled (?:annually|monthly|yearly)\b/i,
  )
  if (billing)
    signs.push(`The text says "${billing[0].trim()}" but shows no amount.`)
  const scripts = [
    ...html.matchAll(/<script(?![^>]+ld\+json)[^>]*>([\s\S]*?)<\/script>/gi),
  ]
    .map((m) => m[1] ?? '')
    .join('\n')
  if (
    /["'](?:monthly|annual|yearly|unit)?_?price(?:Monthly|Annual|Yearly)?\\?["']\s*:\s*\\?["']?\$?[1-9]\d*/i.test(
      scripts,
    ) ||
    /[$€£]\d[\d,.]*\s*(?:\/|per )\s*(?:mo|user|seat|year)/i.test(scripts)
  )
    signs.push('Price values sit inside page scripts, not in the text.')
  if (
    /\sdata-[a-z-]*(?:price|monthly|annual|yearly)[a-z-]*=["'][$€£]?\s?[1-9]/i.test(
      html,
    )
  )
    signs.push('Price values sit inside HTML attributes, not in the text.')
  return signs
}
export const withheldIn = (text: string) => text.match(WITHHELD)?.[0] ?? ''

// ------------------------------------------------------------------ retrieval
const STOP = new Set(
  'a an and are as at be by for from in is it its of on or our that the this to we with you your'.split(
    ' ',
  ),
)
const terms = (value: string) =>
  (value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter((t) => !STOP.has(t))
    .map((t) => (t.length > 3 ? t.replace(/(?:ies|es|s)$/, '') : t))

/** Rank passages with BM25 (k1 1.2, b 0.75). A heading counts twice. */
export function rank(query: string, passages: Passage[]) {
  const docs = passages.map((p) => terms(`${p.heading} ${p.text}`))
  const average =
    docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, docs.length)
  const wanted = [...new Set(terms(query))]
  const frequency = new Map(
    wanted.map((t) => [t, docs.filter((d) => d.includes(t)).length]),
  )
  return passages
    .map((passage, i) => {
      const doc = docs[i] as string[]
      let score = 0
      for (const term of wanted) {
        const f = doc.filter((t) => t === term).length
        if (!f) continue
        const n = frequency.get(term) ?? 0
        const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))
        score +=
          (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * doc.length) / average))
      }
      return { passage, score }
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
}

/** First match that is not inside a question, such as "Is there a free trial?" */
export function statementMatch(text: string, pattern: RegExp) {
  const all = new RegExp(pattern.source, `${pattern.flags.replace('g', '')}g`)
  for (const match of text.matchAll(all)) {
    const rest = text.slice((match.index ?? 0) + match[0].length)
    const end = rest.match(/[.!?\n]/)
    if (end?.[0] !== '?') return match[0]
  }
  return ''
}

/** The reply to "Is there a free trial?" when a page answers it as a FAQ. */
export function trialReply(text: string) {
  const match = text.match(
    /\b(?:is there|do you (?:offer|have)|can i (?:get|have))[^?\n]{0,40}\bfree (?:trial|plan|version)[^?\n]{0,40}\?\s*([^\n]{2,200})/i,
  )
  const reply = match?.[1]?.trim() ?? ''
  return /^(?:no\b|not (?:currently|at)|we (?:do not|don['’]t))/i.test(reply)
    ? { answer: 'no' as const, reply }
    : /^(?:yes\b|you can|we (?:do\b|offer)|absolutely)/i.test(reply)
      ? { answer: 'yes' as const, reply }
      : undefined
}
