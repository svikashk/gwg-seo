import type { Finding } from '../model.js'
import { type ParsedPage, spaceBlocks } from './ai-html.js'
import { schemaDate as parseDate } from './deep-site-schema.js'
import { finding } from './search-lib.js'

/*
 * Structured data vs visible content: does what the JSON-LD claims (names,
 * prices, ratings, FAQ questions, authors, dates, availability) appear in the
 * text a reader sees? Text-based matching on a parsed page, no network.
 */

export type SchemaClaim = {
  type: string
  property: string
  value: string
  visible: boolean
  code: string
  note: string
}

const MAIN_TYPES = new Set([
  'Article',
  'NewsArticle',
  'BlogPosting',
  'TechArticle',
  'Report',
  'Product',
  'Recipe',
  'Event',
  'HowTo',
  'Course',
  'SoftwareApplication',
  'Service',
  'Book',
  'VideoObject',
  'JobPosting',
])
const OFFER_TYPES = new Set([
  'Product',
  'SoftwareApplication',
  'Event',
  'Book',
  'Course',
  'Service',
])

/** Lowercase, NFKC, straight quotes, punctuation to spaces, one space. */
export function loose(value: string) {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/<[^>]*>/g, ' ')
    .replace(/[’‘]/g, "'")
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Numeric values written in text, tolerant of thousands separators and
 * decimal commas ("1,299.00", "1.299,00", "1 299"). Ambiguous forms such as
 * "1.299" yield both readings.
 */
export function numbersIn(value: string) {
  const out: number[] = []
  for (const raw of value.match(/\d[\d.,  ']*\d|\d/g) ?? []) {
    const t = raw.replace(/[  ']/g, '')
    const comma = t.lastIndexOf(','),
      dot = t.lastIndexOf('.')
    const push = (s: string) => {
      const n = Number(s)
      if (Number.isFinite(n)) out.push(n)
    }
    if (comma >= 0 && dot >= 0)
      push(
        comma > dot
          ? t.replace(/\./g, '').replace(',', '.')
          : t.replace(/,/g, ''),
      )
    else if (comma >= 0)
      /^\d{1,3}(,\d{3})+$/.test(t)
        ? push(t.replace(/,/g, ''))
        : push(t.replace(/,/g, '.'))
    else if (dot >= 0) {
      if (/^\d{1,3}(\.\d{3})+$/.test(t)) push(t.replace(/\./g, ''))
      if ((t.match(/\./g) ?? []).length === 1) push(t)
    } else push(t)
  }
  return out
}
const SYMBOLS: Record<string, string[]> = {
  $: ['USD', 'CAD', 'AUD', 'NZD', 'SGD', 'HKD', 'MXN'],
  '€': ['EUR'],
  '£': ['GBP'],
  '¥': ['JPY', 'CNY'],
  '₹': ['INR'],
}
const CUR = String.raw`[$€£¥₹]|\b(?:usd|eur|gbp|jpy|cny|inr|cad|aud|nzd|sgd|hkd|mxn|chf|sek|nok|dkk|brl)\b`
/** Prices written next to a currency symbol or code, with their currencies. */
export function pricesIn(value: string) {
  const re = new RegExp(
    `(${CUR})\\s?(\\d[\\d.,\\u00a0\\u202f']*)|(\\d[\\d.,\\u00a0\\u202f']*)\\s?(${CUR})(?!\\s*\\d)`,
    'gi',
  )
  const out: { amount: number; currencies: string[]; text: string }[] = []
  for (const m of value.matchAll(re)) {
    const sym = (m[1] ?? m[4] ?? '').toUpperCase()
    let currencies = SYMBOLS[sym] ?? [sym]
    let text = m[0].trim().replace(/[.,]$/, '')
    // A nearby code can disambiguate a symbol, for example "$49 CAD".
    if (currencies.length > 1) {
      const before = value
        .slice(Math.max(0, m.index - 6), m.index)
        .match(/\b([a-z]{3})\s*$/i)?.[1]
      const after = value
        .slice(m.index + m[0].length, m.index + m[0].length + 8)
        .match(/^\s*([a-z]{3})\b(?!\s*\d)/i)?.[1]
      const codes = [before, after]
        .map((x) => x?.toUpperCase())
        .filter((x): x is string => !!x && currencies.includes(x))
      if (codes.length) {
        currencies = [...new Set(codes)]
        text = `${text} ${currencies.join('/')}`
      }
    }
    for (const amount of numbersIn((m[2] ?? m[3] ?? '').replace(/[.,]$/, '')))
      out.push({ amount, currencies, text })
    if (out.length > 500) break
  }
  return out
}
const same = (a: number, b: number) => Math.abs(a - b) < 0.005

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
]
/** Common written forms of a calendar day, lowercased without commas. */
export function dateForms(ms: number) {
  const d = new Date(ms)
  const y = d.getUTCFullYear(),
    m = d.getUTCMonth() + 1,
    day = d.getUTCDate()
  const month = MONTHS[m - 1] ?? ''
  const short = month.slice(0, 3)
  const p2 = (n: number) => String(n).padStart(2, '0')
  return [
    `${y}-${p2(m)}-${p2(day)}`,
    `${month} ${day} ${y}`,
    `${short} ${day} ${y}`,
    `${short}. ${day} ${y}`,
    `${day} ${month} ${y}`,
    `${day} ${short} ${y}`,
    `${m}/${day}/${y}`,
    `${p2(m)}/${p2(day)}/${y}`,
    `${day}/${m}/${y}`,
    `${p2(day)}/${p2(m)}/${y}`,
    `${p2(day)}.${p2(m)}.${y}`,
    `${day}.${m}.${y}`,
  ]
}

const AVAILABILITY: Record<string, { says: RegExp; contradicts: RegExp }> = {
  instock: {
    says: /\b(in stock|available now|add to (cart|bag|basket)|buy now|ships (today|in))\b/,
    contradicts: /\b(out of stock|sold out|currently unavailable)\b/,
  },
  outofstock: {
    says: /\b(out of stock|sold out|currently unavailable|notify me)\b/,
    contradicts: /\bin stock\b/,
  },
  soldout: {
    says: /\b(sold out|out of stock)\b/,
    contradicts: /\bin stock\b/,
  },
  preorder: { says: /\bpre ?order\b/, contradicts: /\bout of stock\b/ },
  presale: { says: /\bpre ?(sale|order)\b/, contradicts: /\bsold out\b/ },
  backorder: { says: /\bback ?order/, contradicts: /\bsold out\b/ },
  discontinued: {
    says: /\b(discontinued|no longer (available|sold))\b/,
    contradicts: /\bin stock\b/,
  },
  limitedavailability: {
    says: /\b(limited|only \d+ left|few left)\b/,
    contradicts: /\bsold out\b/,
  },
  instoreonly: { says: /\bin store only\b/, contradicts: /\bsold out\b/ },
  onlineonly: { says: /\bonline only\b/, contradicts: /\bsold out\b/ },
}

const asArray = (v: unknown): unknown[] =>
  Array.isArray(v) ? v.slice(0, 50) : v === undefined || v === null ? [] : [v]
const str = (v: unknown) =>
  typeof v === 'string' || typeof v === 'number' ? String(v).trim() : ''
const obj = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined
const nameOf = (v: unknown) => str(v) || str(obj(v)?.name)

/** Compare one page's JSON-LD claims with its visible text. */
export function matchSchema(p: ParsedPage, now: Date) {
  for (const el of Array.from(
    p.document.querySelectorAll('[hidden],[aria-hidden="true" i],[style]'),
  ))
    if (
      el.hasAttribute('hidden') ||
      el.getAttribute('aria-hidden')?.toLowerCase() === 'true' ||
      /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(
        el.getAttribute('style') ?? '',
      )
    )
      el.remove()
  const body = p.document.body
  spaceBlocks(p.document)
  const raw = (body?.textContent ?? '').replace(/\s+/g, ' ').slice(0, 400_000)
  const visible = loose(raw)
  const has = (needle: string) => {
    const n = loose(needle)
    return !!n && ` ${visible} `.includes(` ${n} `)
  }
  const mostly = (needle: string, share = 0.8) => {
    const words = loose(needle)
      .split(' ')
      .filter((w) => w.length > 2)
    if (!words.length) return has(needle)
    const pool = new Set(visible.split(' '))
    return words.filter((w) => pool.has(w)).length / words.length >= share
  }
  const numbers = numbersIn(raw)
  const prices = pricesIn(raw.toLowerCase())
  const dateText = raw
    .toLowerCase()
    .replace(/,/g, '')
    .replace(/(\d)(st|nd|rd|th)\b/g, '$1')
    .replace(/\bsept\b/g, 'sep')
  const timeDays = new Set(
    Array.from(p.document.querySelectorAll('time[datetime]'))
      .map((t) => parseDate(t.getAttribute('datetime') ?? ''))
      .filter(Number.isFinite)
      .map((ms) => new Date(ms).toISOString().slice(0, 10)),
  )
  const claims: SchemaClaim[] = []
  const seen = new Set<string>()
  const claim = (c: SchemaClaim) => {
    const key = `${c.property}\u0000${c.value}`
    if (seen.has(key) || claims.length >= 200) return
    seen.add(key)
    claims.push(c)
  }
  const nodes = p.jsonLd.slice(0, 100)
  for (const n of nodes) {
    const type = n.types.find((t) => MAIN_TYPES.has(t)) ?? n.types[0] ?? ''
    if (n.types.some((t) => MAIN_TYPES.has(t))) {
      const prop = str(n.headline) ? 'headline' : 'name'
      const name = str(n[prop]).slice(0, 300)
      if (name) {
        const ok = has(name) || (name.split(/\s+/).length >= 6 && mostly(name))
        claim({
          type,
          property: prop,
          value: name,
          visible: ok,
          code: 'schema-not-visible',
          note: ok ? '' : `The ${prop} is not in the visible text.`,
        })
      }
      for (const a of asArray(n.author).slice(0, 5)) {
        const author = nameOf(a).slice(0, 200)
        if (!author) continue
        const ok = has(author)
        claim({
          type,
          property: 'author.name',
          value: author,
          visible: ok,
          code: 'schema-not-visible',
          note: ok ? '' : 'The author name is not shown on the page.',
        })
      }
    }
    // Dates: visible check, order and future checks.
    const pub = str(n.datePublished),
      mod = str(n.dateModified)
    const pubMs = pub ? parseDate(pub) : Number.NaN
    const modMs = mod ? parseDate(mod) : Number.NaN
    for (const [property, value, ms] of [
      ['datePublished', pub, pubMs],
      ['dateModified', mod, modMs],
    ] as const) {
      if (!value) continue
      if (!Number.isFinite(ms)) {
        claim({
          type,
          property,
          value,
          visible: false,
          code: 'schema-date-mismatch',
          note: 'The date is not a valid ISO 8601 date.',
        })
        continue
      }
      if (ms > now.getTime() + 86_400_000)
        claim({
          type,
          property,
          value,
          visible: false,
          code: 'schema-date-mismatch',
          note: 'The date is in the future.',
        })
      else {
        const ok =
          timeDays.has(new Date(ms).toISOString().slice(0, 10)) ||
          dateForms(ms).some((f) => dateText.includes(f))
        claim({
          type,
          property,
          value,
          visible: ok,
          code: 'schema-not-visible',
          note: ok ? '' : 'This date is not shown on the page.',
        })
      }
    }
    if (
      Number.isFinite(pubMs) &&
      Number.isFinite(modMs) &&
      modMs < pubMs - 60_000
    )
      claim({
        type,
        property: 'dateModified<datePublished',
        value: `${mod} < ${pub}`,
        visible: false,
        code: 'schema-date-mismatch',
        note: 'dateModified is earlier than datePublished.',
      })
    // Offers: price, currency, availability.
    if (n.types.some((t) => OFFER_TYPES.has(t)))
      for (const offer of asArray(n.offers).slice(0, 10)) {
        const o = obj(offer)
        if (!o) continue
        const currency = str(o.priceCurrency).toUpperCase()
        for (const key of ['price', 'lowPrice', 'highPrice']) {
          const value = str(o[key])
          if (!value) continue
          const amount = Number(value.replace(/,/g, ''))
          if (!Number.isFinite(amount)) continue
          const near = prices.filter((x) => same(x.amount, amount))
          // A model number cannot outweigh an explicit, different price.

          const wrongCurrency =
            !!currency &&
            near.length > 0 &&
            !near.some((x) => x.currencies.includes(currency))
          const ok = near.length > 0 && !wrongCurrency
          const shown = [...new Set(prices.map((x) => x.text))].slice(0, 5)
          claim({
            type,
            property: `offers.${key}`,
            value: `${value}${currency ? ` ${currency}` : ''}`,
            visible: ok,
            code: 'schema-price-mismatch',
            note: ok
              ? currency &&
                !near.some(
                  (x) =>
                    x.currencies.length === 1 &&
                    x.currencies.includes(currency),
                )
                ? 'The amount is visible, but the currency symbol is ambiguous. Confirm the currency code separately.'
                : ''
              : wrongCurrency
                ? `The amount is shown with a different currency (${near[0]?.text}).`
                : shown.length
                  ? `Not shown; visible prices: ${shown.join(', ')}.`
                  : 'No matching price is shown on the page.',
          })
        }
        const availability = str(o.availability)
        if (availability) {
          const keyName = availability
            .replace(/^https?:\/\/schema\.org\//i, '')
            .toLowerCase()
          const rule = Object.hasOwn(AVAILABILITY, keyName)
            ? AVAILABILITY[keyName]
            : undefined
          if (rule) {
            const contradicts = rule.contradicts.test(visible)
            const ok = rule.says.test(visible) && !contradicts
            claim({
              type,
              property: 'offers.availability',
              value: availability,
              visible: ok,
              code: 'schema-not-visible',
              note: ok
                ? ''
                : contradicts
                  ? 'The visible text contradicts this availability.'
                  : 'No visible wording matches this availability.',
            })
          }
        }
      }
    // Ratings.
    const rating = obj(n.aggregateRating)
    if (rating)
      for (const key of ['ratingValue', 'reviewCount', 'ratingCount']) {
        const value = str(rating[key])
        const amount = Number(value.replace(/,/g, ''))
        if (!value || !Number.isFinite(amount)) continue
        const ok = numbers.some((x) => same(x, amount))
        claim({
          type,
          property: `aggregateRating.${key}`,
          value,
          visible: ok,
          code: 'schema-not-visible',
          note: ok ? '' : 'This rating number is not shown on the page.',
        })
      }
    // FAQ questions and answers.
    if (n.types.includes('FAQPage'))
      for (const q of asArray(n.mainEntity).slice(0, 50)) {
        const question = nameOf(q).slice(0, 300)
        if (!question) continue
        const answer = str(obj(obj(q)?.acceptedAnswer)?.text).slice(0, 3000)
        const qOk = has(question) || mostly(question, 0.9)
        const aOk = !answer || mostly(answer, 0.7)
        claim({
          type: 'FAQPage',
          property: 'mainEntity.name',
          value: question,
          visible: qOk && aOk,
          code: 'schema-faq-mismatch',
          note:
            qOk && aOk
              ? ''
              : !qOk
                ? 'The question is not shown on the page.'
                : 'The answer text differs from what the page shows.',
        })
      }
  }
  const findings: Finding[] = []
  const failing = claims.filter((c) => !c.visible)
  for (const code of [...new Set(failing.map((c) => c.code))].sort()) {
    const group = failing.filter((c) => c.code === code)
    const list = group
      .slice(0, 5)
      .map((c) => `${c.property} "${c.value.slice(0, 80)}" (${c.note})`)
      .join('; ')
    findings.push(
      finding(
        code,
        p.url,
        `${group.length} structured-data claim${group.length === 1 ? '' : 's'}: ${list}${group.length > 5 ? '; ...' : ''}`,
        VERIFY[code] ?? 'Compare the JSON-LD with the rendered page.',
        code === 'schema-date-mismatch' || code === 'schema-price-mismatch'
          ? 'error'
          : 'review',
      ),
    )
  }
  return {
    claims,
    checked: claims.length,
    matched: claims.filter((c) => c.visible).length,
    findings,
  }
}

const VERIFY: Record<string, string> = {
  'schema-not-visible':
    'Open the page in a browser and search for the value; if JavaScript adds it, check the rendered DOM. Either show the value to readers or remove it from the markup.',
  'schema-faq-mismatch':
    'Compare each FAQPage question and acceptedAnswer with the questions and answers shown on the page; markup should mirror visible content.',
  'schema-price-mismatch':
    'Compare the Offer price and priceCurrency with the price shown on the page (including after any client-side price update) and make them agree.',
  'schema-date-mismatch':
    'Check datePublished and dateModified in the JSON-LD: valid ISO 8601, modified not before published, neither in the future.',
}
