import { z } from 'zod'
import { openRenderer, RENDER_USER_AGENT, type Renderer } from '../browser.js'
import { CrawlSession, parseSitemap } from '../crawl.js'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import type { ResponseData } from '../network.js'
import {
  datesOf,
  isHtml,
  NO_VISIBILITY_CLAIM,
  type ParsedPage,
  parsePage,
  textEvidence,
} from './ai-html.js'
import {
  AUDIENCE,
  CATEGORY,
  FREE_PLAN,
  HOSTED,
  NO_TRIAL,
  QUESTIONS,
  type QuestionId,
  SEARCH_AGENTS,
  TOPICS,
  type Topic,
  TRIAL,
  USER_AGENTS,
} from './buyer-data.js'
import {
  contactIn,
  hiddenPriceSigns,
  jsonLdBlocks,
  limitsIn,
  linesOf,
  markdownLines,
  type Offer,
  offersIn,
  type Passage,
  type Price,
  passagesOf,
  planPrices,
  plansIn,
  pricesIn,
  rank,
  securityIn,
  statementMatch,
  toolsIn,
  trialReply,
  withheldIn,
} from './buyer-extract.js'
import { define, type RunContext, url } from './shared.js'

export type Status =
  | 'answerable'
  | 'conflicting'
  | 'javascript-only'
  | 'blocked'
  | 'not-published'
  | 'not-found'

type Doc = {
  url: string
  topic: Topic | 'home' | 'llms'
  kind: 'html' | 'markdown' | 'llms' | 'rendered'
  html: string
  text: string
  /** Text outside navigation and footer. */
  main: string
  passages: Passage[]
  page?: ParsedPage
}
type Fetched = {
  url: string
  topic: Topic | 'home'
  via: string
  status: number
  code: string
  finalUrl: string
  words: number
}
type Fact = {
  answer: string
  url: string
  excerpt: string
  rule: string
  source: Doc['kind'] | 'json-ld'
  /** Recognises the fact inside a passage, for the retrieval step. */
  matches?: (text: string) => boolean
  note?: string
}

const SECOND_LEVEL = /^(?:co|com|org|net|ac|gov)$/
/** Registrable-domain approximation, so docs.example.com counts as the site. */
function siteOf(host: string) {
  const parts = host.toLowerCase().split('.')
  if (/^[\d.]+$/.test(host) || parts.length < 3) return host.toLowerCase()
  const take =
    (parts.at(-1) ?? '').length === 2 && SECOND_LEVEL.test(parts.at(-2) ?? '')
      ? 3
      : 2
  return parts.slice(-take).join('.')
}
const clean = (value: string, max = 260) =>
  value.replace(/\s+/g, ' ').trim().slice(0, max)
function excerptAt(text: string, needle: string | RegExp) {
  const at =
    typeof needle === 'string' ? text.indexOf(needle) : text.search(needle)
  if (at < 0) return clean(text, 220)
  const from = Math.max(0, at - 90)
  return `${from ? '…' : ''}${clean(text.slice(from, at + 170), 240)}`
}

/** Paths differ by locale prefix and trailing slash only. */
function barePath(target: URL) {
  return target.pathname
    .replace(/\/+$/, '')
    .replace(/^\/(?:[a-z]{2}(?:-[a-z]{2})?|intl\/[a-z-]+)(?=\/)/i, '')
}
export function scoreCandidate(
  topic: Topic,
  href: string,
  anchor: string,
  site: string,
) {
  const target = new URL(href)
  const rules = TOPICS[topic]
  const sameSite = siteOf(target.hostname) === site
  if (!sameSite && !HOSTED[topic]?.test(target.hostname)) return 0
  if (/\.(?:pdf|png|jpe?g|svg|zip|xml|json)$/i.test(target.pathname)) return 0
  if (
    /^(?:app|login|dashboard|accounts?|community|status)\./i.test(
      target.hostname,
    )
  )
    return 0
  if (target.pathname.startsWith('/cdn-cgi/')) return 0
  const path = barePath(target)
  const depth = path.split('/').filter(Boolean).length
  if (
    /\/(?:blog|news|customers?|case-stud\w+|resources|glossary|legal)\//i.test(
      path,
    )
  )
    return 0
  let score = 0
  if (rules.path.test(path)) score += depth === 1 ? 10 : 6 - Math.min(4, depth)
  if (rules.host?.test(target.hostname)) score += depth ? 5 : 8
  // Buyers want sales, and a general contact page often lists support only.
  if (topic === 'contact' && /demo|sales|talk-to/i.test(path) && score)
    score += 2
  // A help centre is a last resort: it counts only if it documents the API.
  if (
    topic === 'docs' &&
    !score &&
    /^(?:help|support|knowledge|kb)\./i.test(target.hostname)
  )
    score += 1
  if (rules.anchor.test(anchor)) score += 5
  if (!sameSite) score += score ? -2 : 3
  return score
}

const BUYER_FIX: Record<QuestionId, string> = {
  what: 'State the product category and audience in the homepage H1 or first paragraph, and repeat it in the meta description.',
  price:
    'Put each plan name, amount and billing period in the server HTML of the pricing page.',
  limits:
    'List each plan’s limits (seats, credits, contacts) as text under the plan name.',
  trial:
    'Say on the pricing page whether there is a free trial or free plan, with its length. "No free trial" is also an answer.',
  integrations:
    'Name the integrations as text or image alt text on one page linked from the homepage.',
  security:
    'List certifications as text on a security or trust page linked from the footer.',
  docs: 'Link your documentation from the homepage navigation or footer.',
  sales:
    'Add an email address, phone number or direct booking link beside the form on the contact page.',
}

type Evidence = {
  docs: Doc[]
  name: string
  offers: { url: string; offers: Offer[] }[]
}
const inTopic = (docs: Doc[], ...topics: Doc['topic'][]) =>
  topics.flatMap((t) => docs.filter((d) => d.topic === t))

const PLAIN_CATEGORY =
  /\b(?:platform|software|crm|tool|app|application|database|assistant|chatbot|suite|workspace|service|extension|copilot|cpq|sdr|solution)\b/i
function whatFact({ docs, name }: Evidence): Fact | undefined {
  const home = docs.find((d) => d.topic === 'home')
  const llms = docs.find((d) => d.kind === 'llms')
  const sources: [string, string, string][] = []
  if (home) {
    const page = home.page
    const say = (kind: string, value: string) =>
      sources.push([kind, value, home.url])
    for (const h of (page?.headings ?? [])
      .filter((x) => x.level === 1)
      .slice(0, 2))
      say('H1', h.text)
    if (page) say('meta description', page.description)
    for (const node of page?.jsonLd ?? [])
      if (
        node.types.some((t) =>
          /Organization|Corporation|SoftwareApplication|WebSite|Product/.test(
            t,
          ),
        ) &&
        typeof node.description === 'string'
      )
        say('JSON-LD description', node.description)
    if (page) say('title', page.title)
    const intro = home.passages.find((p) => !p.chrome)
    if (intro) say('opening text', clean(intro.text, 500))
  }
  if (llms) sources.push(['llms.txt', clean(llms.text, 400), llms.url])
  const useful = sources.filter(
    ([, value]) => CATEGORY.test(value) || AUDIENCE.test(value),
  )
  const own = useful.filter(([kind]) => kind !== 'llms.txt')
  // "Agents that turn traffic into pipeline" names no category. Prefer the
  // source that says what the product is, then the one that says who it is for.
  const clarity = ([kind, value]: [string, string, string]) =>
    (PLAIN_CATEGORY.test(value) ? 3 : CATEGORY.test(value) ? 1 : 0) +
    (AUDIENCE.test(value) ? 2 : 0) +
    (value.toLowerCase().includes(name.toLowerCase()) ? 1 : 0) -
    (kind === 'opening text' || kind === 'llms.txt' ? 2 : 0)
  const best = [...own, ...useful.filter(([k]) => k === 'llms.txt')].sort(
    (a, b) => clarity(b) - clarity(a),
  )[0]
  if (!best || clarity(best) < 1) return undefined
  const kinds = [...new Set(useful.map(([kind]) => kind))]
  return {
    answer: clean(best[1], 260),
    url: best[2],
    excerpt: clean(best[1], 240),
    rule: `A category or audience phrase appears in: ${kinds.join(', ')}.`,
    source: best[0] === 'llms.txt' ? 'llms' : (home?.kind ?? 'html'),
    ...(kinds.length < 2
      ? { note: `Only one source for ${name} says this (${kinds[0]}).` }
      : {}),
    matches: (t) => CATEGORY.test(t) || AUDIENCE.test(t),
  }
}

const money = (p: { amount: number; currency: string }) =>
  `${p.currency} ${p.amount.toLocaleString('en-US')}`
function priceFact({ docs, offers }: Evidence): Fact | undefined {
  const order = [
    ...inTopic(docs, 'pricing').filter((d) => d.kind !== 'markdown'),
    ...docs.filter((d) => d.kind === 'markdown'),
    ...inTopic(docs, 'llms', 'home'),
  ]
  for (const doc of order) {
    // Outside the pricing page an amount needs both a plan and a period.
    const found = planPrices(doc.text).filter(
      (p) => doc.topic === 'pricing' || (p.plan && p.billed),
    )
    if (!found.length) continue
    const seen = new Set<string>()
    // The first amount under a plan name is its price; later ones are add-ons,
    // annual totals or comparisons.
    const named = found.filter(
      (p) => p.plan && !/^(?:custom|unlimited)$/i.test(p.plan),
    )
    const top = Math.max(
      ...named.filter((p) => !/^enterprise/i.test(p.plan)).map((p) => p.amount),
      0,
    )
    // An Enterprise figure at or below the others is their price or an add-on.
    const real = (p: Price) =>
      !/^enterprise/i.test(p.plan) ||
      (p.amount > top &&
        !found.some((q) => q !== p && !q.plan && q.amount === p.amount))
    const usable = (named.length > 1 || found[0]?.plan ? named : found).filter(
      real,
    )
    if (!usable.length) continue
    const listed = usable.filter((p) => {
      const key = p.plan ? p.plan.toLowerCase() : String(p.amount)
      return !seen.has(key) && seen.add(key)
    })
    const first = listed.find((p) => p.plan && p.billed) ?? (listed[0] as Price)
    return {
      answer: listed
        .slice(0, 6)
        .map((p) => (p.plan ? `${p.plan} ${money(p)}` : money(p)))
        .join('; '),
      url: doc.url,
      excerpt: first.context.slice(0, 240),
      rule: 'A currency amount beside a plan name or billing unit.',
      source: doc.kind,
      matches: (t) => planPrices(t).length > 0,
      ...(doc.kind === 'markdown' || doc.kind === 'llms'
        ? {
            note: `The amount is in ${doc.kind === 'llms' ? 'llms.txt' : 'the Markdown version'}, not in the pricing page text.`,
          }
        : {}),
    }
  }
  const marked = offers.find((o) => o.offers.some((x) => x.amount > 0))
  if (marked) {
    const paid = marked.offers.filter(
      (x, i, all) =>
        x.amount > 0 &&
        all.findIndex((y) => y.name === x.name && y.amount === x.amount) === i,
    )
    return {
      answer: paid
        .slice(0, 6)
        .map((o) => `${o.name ? `${clean(o.name, 40)} ` : ''}${money(o)}`)
        .join('; '),
      url: marked.url,
      excerpt: `JSON-LD Offer: ${clean(JSON.stringify(paid[0]), 200)}`,
      rule: 'A price in JSON-LD Offer markup.',
      source: 'json-ld',
      note: 'The amount is only in structured data. Agents that read page text will miss it.',
    }
  }
  return undefined
}
function limitsFact({ docs }: Evidence): Fact | undefined {
  for (const doc of [
    ...inTopic(docs, 'pricing').filter((d) => d.kind !== 'markdown'),
    ...docs.filter((d) => d.kind === 'markdown'),
  ]) {
    const limits = limitsIn(doc.main)
    const plans = plansIn(doc.main)
    if (!limits.length || (!plans.length && limits.length < 2)) continue
    return {
      answer: `${plans.length ? `Plans: ${plans.slice(0, 6).join(', ')}. ` : ''}Limits include ${limits.slice(0, 5).join('; ')}.`,
      url: doc.url,
      excerpt: excerptAt(doc.main, limits[0] as string),
      rule: 'A quantity with a plan unit (seats, credits, contacts and similar) on the pricing page.',
      source: doc.kind,
      matches: (t) => limitsIn(t).length > 0,
    }
  }
  return undefined
}
function trialFact({ docs }: Evidence): Fact | undefined {
  for (const doc of inTopic(docs, 'pricing', 'home', 'contact')) {
    const free = statementMatch(doc.text, FREE_PLAN)
    const reply = trialReply(doc.text)
    const zero = pricesIn(doc.main).find(
      (p) => p.amount === 0 && p.plan && doc.topic === 'pricing',
    )
    // "No free trial" elsewhere is often a comparison with another vendor.
    const no =
      free || zero || doc.topic !== 'pricing'
        ? ''
        : reply?.answer === 'no'
          ? reply.reply
          : statementMatch(doc.text, NO_TRIAL)
    const hit =
      no ||
      statementMatch(doc.text, TRIAL) ||
      (reply?.answer === 'yes' ? reply.reply : '') ||
      (zero ? `${zero.plan} ${money(zero)}` : '')
    if (!hit) continue
    return {
      answer: no ? `No: "${clean(no, 80)}"` : `Yes: "${clean(hit, 80)}"`,
      url: doc.url,
      excerpt: excerptAt(doc.text, hit),
      rule: no
        ? 'Wording that rules out a free trial or plan.'
        : 'Free trial, free plan or zero-price wording.',
      source: doc.kind,
      matches: (t) => TRIAL.test(t) || NO_TRIAL.test(t),
    }
  }
  return undefined
}
const INTEGRATION_CONTEXT =
  /\bintegrat\w*|\bconnect(?:s|ed|ors?)?\b|\bsyncs?\b|\bworks (?:with|where)\b|\bnative(?:ly)?\b|\bplugs? into\b/i
function integrationsFact({ docs, name }: Evidence): Fact | undefined {
  const list = (doc: Doc, tools: string[], text: string): Fact => ({
    answer: `${tools.length} named: ${tools.slice(0, 10).join(', ')}${tools.length > 10 ? ' and more' : ''}`,
    url: doc.url,
    excerpt: excerptAt(text, tools[0] as string),
    rule:
      doc.topic === 'integrations'
        ? 'At least two known tools named on the integrations page.'
        : 'At least three known tools named in a passage about integrations.',
    source: doc.kind,
    matches: (t) => toolsIn(t, false, name).length > 0,
  })
  for (const doc of inTopic(docs, 'integrations')) {
    const tools = toolsIn(doc.main, false, name)
    if (tools.length >= 2) return list(doc, tools, doc.main)
  }
  for (const doc of inTopic(docs, 'home', 'pricing', 'llms', 'docs'))
    for (const passage of doc.passages) {
      if (passage.chrome || !INTEGRATION_CONTEXT.test(passage.text)) continue
      const tools = toolsIn(passage.text, true, name)
      if (tools.length >= 3) return list(doc, tools, passage.text)
    }
  return undefined
}
function securityFact({ docs }: Evidence): Fact | undefined {
  for (const doc of inTopic(
    docs,
    'security',
    'home',
    'pricing',
    'llms',
    'docs',
    'contact',
  )) {
    // Footer links such as "CCPA" are not a compliance statement.
    const found = securityIn(doc.text, false).concat(
      doc.topic === 'security'
        ? securityIn(doc.main, true).filter((f) => /GDPR|CCPA/.test(f.label))
        : [],
    )
    if (!found.length) continue
    return {
      answer: found.map((f) => f.match).join(', '),
      url: doc.url,
      excerpt: excerptAt(doc.text, found[0]?.match ?? ''),
      rule:
        doc.topic === 'security'
          ? 'A named certification or privacy law on the security page.'
          : 'A named security certification.',
      source: doc.kind,
      matches: (t) => securityIn(t, true).length > 0,
    }
  }
  return undefined
}
/** /api and help-centre pages can be marketing or plain support articles. */
export function readsLikeDocs(address: string, text: string) {
  const { hostname, pathname } = new URL(address)
  if (
    /^(?:docs?|developers?|api-?docs)\./i.test(hostname) ||
    /\/(?:docs|documentation|api-docs|api-reference|developer-docs)(?:\/|$)/i.test(
      pathname,
    )
  )
    return true
  const signs = [
    /\bapi (?:reference|docs|documentation|keys?|tokens?)\b/i,
    /\bendpoints?\b/i,
    /\bwebhooks?\b/i,
    /\b(?:rest|graphql) api\b/i,
    /\bsdks?\b/i,
    /\bmcp\b/i,
    /\bdeveloper (?:docs|documentation|guides?|resources)\b/i,
    /\bcurl\b|\bauthentication\b/i,
  ].filter((p) => p.test(text)).length
  return signs >= 2
}
function docsFact({ docs }: Evidence): Fact | undefined {
  const doc = inTopic(docs, 'docs').find((d) => readsLikeDocs(d.url, d.text))
  if (!doc) return undefined
  const title = doc.page?.title || doc.url
  const thin = doc.text.split(/\s+/).length < 60
  return {
    answer: `${clean(title, 100)} (${doc.url})`,
    url: doc.url,
    excerpt: excerptAt(doc.main || doc.text, /\bapi\b|documentation|docs/i),
    rule: 'A documentation, developer or API page that returned HTTP 200.',
    source: doc.kind,
    ...(thin
      ? {
          note: 'The page is reachable but its server text is under 60 words. Agents may not be able to read the docs themselves.',
        }
      : {}),
  }
}
function salesFact({ docs }: Evidence): Fact | undefined {
  const candidates = inTopic(docs, 'contact', 'home', 'pricing')
  const read = candidates.map((doc) => ({
    doc,
    found: contactIn(doc.html, siteOf(new URL(doc.url).hostname)),
  }))
  for (const { doc, found } of read) {
    const form = doc.topic === 'contact' ? found.forms[0] : undefined
    const link = found.bookingLinks[0]
    if (!form && !link) continue
    return {
      answer: [
        form
          ? `Form with ${form.fields} fields${form.required ? ` (${form.required} marked required)` : ''}`
          : '',
        link ? `Booking link ${link}` : '',
        found.captcha ? 'CAPTCHA script present' : '',
      ]
        .filter(Boolean)
        .join('; '),
      url: doc.url,
      excerpt: clean(doc.main || doc.text, 220),
      rule: 'A form with two or more visible fields, or a direct booking link, in the page HTML.',
      source: doc.kind,
      ...(found.captcha
        ? {
            note: 'A CAPTCHA can stop an agent from completing the form. It was not tested.',
          }
        : {}),
    }
  }
  for (const { doc, found } of read) {
    const address =
      found.emails.find(
        (e) =>
          !/privacy|legal|security|press|jobs|careers|support|help|billing|accounting|dpo|abuse|people|talent|recruit|\bhr@/i.test(
            e,
          ),
      ) ??
      found.phones[0] ??
      (doc.topic === 'contact'
        ? doc.main.match(
            /(?:sales|hello|contact|info|hi|team|partners)@[a-z0-9.-]+\.[a-z]{2,}\b/i,
          )?.[0]
        : undefined)
    if (address)
      return {
        answer: `Contact address ${address}`,
        url: doc.url,
        excerpt: excerptAt(doc.text, address),
        rule: 'An email address or phone number published on the page.',
        source: doc.kind,
      }
  }
  return undefined
}
const FACTS: Record<QuestionId, (e: Evidence) => Fact | undefined> = {
  what: whatFact,
  price: priceFact,
  limits: limitsFact,
  trial: trialFact,
  integrations: integrationsFact,
  security: securityFact,
  docs: docsFact,
  sales: salesFact,
}

export type Conflict = {
  plan: string
  page: { url: string; amounts: number[] }
  other: { url: string; source: string; amount: number }
  currency: string
}
/** Same plan name and currency, but an amount the page never shows. */
export function priceConflicts(
  page: { url: string; text: string },
  others: {
    url: string
    source: string
    prices: (Offer & { plan?: string })[]
  }[],
): Conflict[] {
  const shown = pricesIn(page.text).filter((p) => p.amount > 0)
  const out: Conflict[] = []
  for (const other of others)
    for (const price of other.prices) {
      const plan = (price.plan || price.name).trim()
      if (!plan || !(price.amount > 0)) continue
      const same = shown.filter(
        (p) =>
          p.plan &&
          p.plan.toLowerCase().replace(/ (?:plan|tier)$/, '') ===
            plan.toLowerCase().replace(/ (?:plan|tier)$/, '') &&
          (!price.currency || p.currency === price.currency),
      )
      if (!same.length) continue
      // Monthly, annual and per-year totals of one price are not a conflict.
      const agrees = shown.some((p) =>
        [1, 12, 1 / 12, 10, 1 / 10].some(
          (k) =>
            Math.abs(p.amount * k - price.amount) <=
            Math.max(1, price.amount * 0.01),
        ),
      )
      if (
        agrees ||
        out.some((c) => c.plan === plan && c.other.url === other.url)
      )
        continue
      out.push({
        plan,
        page: {
          url: page.url,
          amounts: [...new Set(same.map((p) => p.amount))],
        },
        other: { url: other.url, source: other.source, amount: price.amount },
        currency: price.currency || (same[0] as Price).currency,
      })
    }
  return out.slice(0, 10)
}

const schema = z.strictObject({
  url,
  maxPages: z
    .number()
    .int()
    .min(2)
    .max(16)
    .optional()
    .describe(
      'Pages to fetch besides robots.txt, sitemap and llms.txt. Default 10.',
    ),
  timeBudgetMs: z.number().int().min(5000).max(120000).optional(),
  render: z
    .boolean()
    .optional()
    .describe(
      'Open pages with unanswered questions in a local Chromium (optional Playwright) to detect answers that need JavaScript.',
    ),
  pricingUrl: url
    .optional()
    .describe('Use this pricing page instead of the discovered one.'),
})

export async function buyerTest(
  input: z.infer<typeof schema>,
  ctx: RunContext,
) {
  const maxPages = input.maxPages ?? 10
  const budget = input.timeBudgetMs ?? 45_000
  const deadline = Date.now() + budget
  const session = new CrawlSession({
    ...ctx.network,
    maxRequests: Math.min(ctx.network?.maxRequests ?? 80, 80),
  })
  const reasons: string[] = []
  const findings: Finding[] = []
  const pages: Fetched[] = []
  const docs: Doc[] = []
  let limited = false

  /** Resolve early at the deadline; the underlying request keeps its own timeout. */
  async function within<T>(work: Promise<T>, capMs = 12_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new GwgError('TIMEOUT', 'The page took too long to answer.'),
              ),
            Math.max(1, Math.min(capMs, deadline - Date.now())),
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  async function fetchUrl(
    target: string,
    accept?: string,
    maxBody = 2_500_000,
    capMs = 12_000,
  ) {
    // A declared crawl delay can use the whole run, so only the request itself
    // has the shorter cap.
    await within(session.beforePage(target), budget)
    const request = session.network.get(
      target,
      maxBody,
      async (next) => {
        await session.beforePage(next)
        return true
      },
      accept,
    )
    return within(request, capMs)
  }
  function addDoc(
    topic: Doc['topic'],
    kind: Doc['kind'],
    address: string,
    body: string,
    response?: ResponseData,
  ) {
    const lines =
      kind === 'html' || kind === 'rendered'
        ? linesOf(body)
        : markdownLines(body)
    const join = (all: typeof lines) => all.map((l) => l.text).join('\n')
    const doc: Doc = {
      url: address,
      topic,
      kind,
      html: kind === 'html' || kind === 'rendered' ? body : '',
      text: join(lines),
      main: join(lines.filter((l) => !l.chrome)),
      passages: passagesOf(address, lines),
      ...(response ? { page: parsePage(response) } : {}),
    }
    docs.push(doc)
    return doc
  }
  async function load(topic: Fetched['topic'], target: string, via: string) {
    const row: Fetched = {
      url: target,
      topic,
      via,
      status: 0,
      code: '',
      finalUrl: '',
      words: 0,
    }
    pages.push(row)
    try {
      const response = await fetchUrl(target)
      row.status = response.status
      row.finalUrl = response.url
      if (response.status !== 200) row.code = `HTTP_${response.status}`
      else if (!isHtml(response)) row.code = 'NOT_HTML'
      else {
        const duplicate = docs.find((d) => d.url === response.url)
        // A missing page that redirects to the homepage is not the topic page.
        if (duplicate?.topic === 'home' && topic !== 'home')
          row.code = 'REDIRECTS_HOME'
        else {
          const title =
            response.body.match(/<title[^>]*>([^<]*)/i)?.[1]?.trim() ?? ''
          if (
            /^404\b|\bnot found\b|page (?:does not|doesn['’]t) exist/i.test(
              title,
            )
          ) {
            row.code = 'SOFT_404'
            return undefined
          }
          const doc = addDoc(
            topic,
            'html',
            response.url,
            response.body,
            response,
          )
          row.words = doc.text.split(/\s+/).filter(Boolean).length
          // An app shell answers any guessed path with 200, which proves nothing.
          if (via === 'common path' && row.words < 80) {
            docs.pop()
            row.code = 'EMPTY_SHELL'
            return undefined
          }
          return doc
        }
      }
    } catch (error) {
      row.code = failure(error).code
      if (['TIMEOUT', 'ACQUISITION_LIMIT', 'BODY_LIMIT'].includes(row.code))
        limited = true
    }
    return undefined
  }

  const start = webUrl(input.url)
  const homeUrl = `${new URL(start).origin}/`
  let home = await load('home', homeUrl, 'homepage')
  if (!home && ['TIMEOUT', 'NETWORK'].includes(pages[0]?.code ?? '')) {
    pages.length = 0
    limited = false
    home = await load('home', homeUrl, 'homepage')
  }
  const homeRow = pages[0] as Fetched
  if (!homeRow.status && homeRow.code !== 'ROBOTS_DISALLOWED')
    throw new GwgError(
      homeRow.code || 'NETWORK',
      'The homepage could not be fetched, so no buyer question was tested.',
    )
  const origin = new URL(home?.url ?? homeRow.finalUrl ?? homeUrl).origin
  const site = siteOf(new URL(origin).hostname)

  // ---------------------------------------------------------------- discovery
  type Candidate = { url: string; score: number; via: string }
  const candidates = new Map<Topic, Candidate[]>()
  const consider = (href: string, anchor: string, via: string, bonus = 0) => {
    if (/\/:[a-z]|[{}]|%7B/i.test(href)) return
    for (const topic of Object.keys(TOPICS) as Topic[]) {
      const score = scoreCandidate(topic, href, anchor, site)
      if (!score) continue
      const list = candidates.get(topic) ?? []
      const existing = list.find(
        (c) => c.url.replace(/\/$/, '') === href.replace(/\/$/, ''),
      )
      if (existing) existing.score = Math.max(existing.score, score + bonus)
      else list.push({ url: href, score: score + bonus, via })
      candidates.set(topic, list)
    }
  }
  for (const link of home?.page?.links ?? []) {
    const target = new URL(link.url)
    target.search = ''
    consider(target.href, link.text, 'homepage link', 2)
  }
  let llms: Doc | undefined
  let llmsState = 'unknown'
  try {
    const response = await fetchUrl(
      `${origin}/llms.txt`,
      'text/plain,text/markdown',
      1_000_000,
    )
    const state = textEvidence({
      url: response.url,
      status: response.status,
      ms: 0,
      response,
      error: '',
    }).state
    llmsState = state
    if (state === 'text') {
      llms = addDoc('llms', 'llms', response.url, response.body)
      for (const m of response.body.matchAll(
        /\[([^\]]{1,120})\]\(([^)\s]+)\)/g,
      ))
        try {
          consider(
            webUrl((m[2] ?? '').replace(/\.md$/, ''), origin),
            m[1] ?? '',
            'llms.txt',
          )
        } catch {}
    }
  } catch (error) {
    llmsState = failure(error).code
  }
  const missing = () =>
    (Object.keys(TOPICS) as Topic[]).filter((t) => !candidates.get(t)?.length)
  if (missing().length && Date.now() < deadline - 5000)
    try {
      const declared = (await session.policy(origin)).getSitemaps()
      const read = async (address: string) => {
        const r = await fetchUrl(address, 'application/xml', 1_500_000)
        return r.status === 200 ? parseSitemap(r.body, 5000).entries : []
      }
      let entries = await read(declared[0] ?? `${origin}/sitemap.xml`)
      const child = entries.filter((e) => e.kind === 'sitemap')
      if (child.length)
        entries = await read(
          (
            child.find((e) => /page|main|static|marketing/i.test(e.url)) ??
            (child[0] as { url: string })
          ).url,
        )
      for (const entry of entries)
        if (entry.kind === 'page') consider(entry.url, '', 'sitemap', -1)
    } catch {}
  const guesses = (topic: Topic): Candidate[] =>
    [
      ...(topic === 'docs'
        ? [`https://docs.${site}/`, `https://developers.${site}/`]
        : []),
      ...TOPICS[topic].guesses.map((path) => origin + path),
    ].map((address) => ({ url: address, score: 0, via: 'common path' }))
  if (input.pricingUrl) {
    const target = webUrl(input.pricingUrl)
    if (siteOf(new URL(target).hostname) !== site)
      throw new GwgError(
        'INVALID_INPUT',
        'pricingUrl must be on the same site as url.',
      )
    candidates.set('pricing', [{ url: target, score: 99, via: 'supplied' }])
  }
  for (const list of candidates.values())
    list.sort((a, b) => b.score - a.score || a.url.length - b.url.length)

  // Best page per topic first, then the next candidate where the best failed.
  // A guessed address that does not exist costs a request, not a page.
  const answered = () =>
    pages.filter(
      (p) => p.via !== 'common path' || !/^(?:HTTP_4|NETWORK|DNS)/.test(p.code),
    ).length
  const tried = new Set<string>([homeRow.url, homeRow.finalUrl])
  const solved = new Set<Topic>()
  for (let round = 0; round < 5; round++) {
    const batch: [Topic, Candidate][] = []
    for (const topic of Object.keys(TOPICS) as Topic[]) {
      if (solved.has(topic)) continue
      const list = candidates.get(topic) ?? []
      const next = [
        ...list,
        ...(round || !list.length ? guesses(topic) : []),
      ].find((c) => !tried.has(c.url))
      if (!next || answered() + batch.length >= maxPages) continue
      tried.add(next.url)
      batch.push([topic, next])
    }
    if (!batch.length || Date.now() > deadline) break
    const loaded = await Promise.all(
      batch.map(([topic, c]) => load(topic, c.url, c.via)),
    )
    batch.forEach(([topic], i) => {
      const doc = loaded[i]
      if (doc && (topic !== 'docs' || readsLikeDocs(doc.url, doc.text)))
        solved.add(topic)
    })
  }
  const pricing = docs.find((d) => d.topic === 'pricing')

  // The Markdown version some sites serve to agents, for the pricing page only.
  let markdown = 'not-offered'
  if (pricing && Date.now() < deadline - 2000)
    try {
      const r = await fetchUrl(pricing.url, 'text/markdown', 1_000_000, 6_000)
      if (
        r.status === 200 &&
        /markdown/i.test(r.headers['content-type'] ?? '')
      ) {
        addDoc('pricing', 'markdown', r.url, r.body)
        markdown = 'accept-header'
      }
    } catch (error) {
      markdown = failure(error).code
    }

  // ------------------------------------------------------------- robots policy
  const policy = async (target: string) => {
    try {
      const rules = await session.policy(target)
      const refused = (list: string[]) =>
        list.filter((a) => rules.isAllowed(target, a) === false)
      return {
        url: target,
        userAgentsDisallowed: refused(USER_AGENTS),
        searchAgentsDisallowed: refused(SEARCH_AGENTS),
      }
    } catch {
      return undefined
    }
  }
  const policies = (
    await Promise.all(
      [...new Set(pages.map((p) => p.finalUrl || p.url))].map(policy),
    )
  ).filter((p) => p !== undefined)
  const policyFor = (target: string) => policies.find((p) => p.url === target)

  // ------------------------------------------------------------------ answers
  const homePage = home?.page
  const label = site.split('.')[0] ?? site
  const compact = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '')
  const names = [
    ...(homePage?.jsonLd ?? [])
      .filter((n) =>
        n.types.some((t) =>
          /Organization|Corporation|WebSite|Software/.test(t),
        ),
      )
      .map((n) => (typeof n.name === 'string' ? n.name : '')),
    homePage?.siteName ?? '',
    ...(homePage?.title ?? '').split(/\s[|–—:·-]\s|:\s/),
  ]
    .map((n) => clean(n, 60))
    .filter(Boolean)
  const name =
    names.find((n) => compact(n) === compact(label)) ??
    names.find(
      (n) => compact(n).includes(compact(label)) && n.split(' ').length < 4,
    ) ??
    label.charAt(0).toUpperCase() + label.slice(1)
  const offers = docs
    .filter((d) => d.kind === 'html' && ['pricing', 'home'].includes(d.topic))
    .map((d) => ({ url: d.url, offers: offersIn(jsonLdBlocks(d.html)) }))
  const server: Evidence = { docs, name, offers }
  const facts = new Map<QuestionId, Fact | undefined>(
    QUESTIONS.map((q) => [q.id, FACTS[q.id](server)]),
  )

  // Optional browser pass, limited to pages that left a question open.
  const rendered: Doc[] = []
  let renderState: 'off' | 'done' | 'unavailable' = 'off'
  if (input.render) {
    const open = QUESTIONS.filter((q) => !facts.get(q.id))
    const wanted = [
      ...new Set(
        open.map(
          (q) =>
            pages.find(
              (p) =>
                p.topic === (q.topic ?? 'home') &&
                (p.status === 200 || [401, 403, 429].includes(p.status)),
            ) ?? homeRow,
        ),
      ),
    ]
      .filter((p) => p.code !== 'ROBOTS_DISALLOWED')
      .slice(0, 5)
    let renderer: Renderer | undefined
    renderState = 'done'
    if (wanted.length)
      try {
        renderer = await openRenderer()
        for (const row of wanted)
          try {
            const r = await renderer.render(row.finalUrl || row.url, {
              allowPrivate: ctx.network?.allowPrivate === true,
              timeoutMs: 30_000,
              userAgent: RENDER_USER_AGENT,
              maxRequests: 300,
            })
            if (r.status !== 200) continue
            addDoc(row.topic, 'rendered', r.finalUrl || row.url, r.html)
            rendered.push(docs.pop() as Doc)
          } catch (error) {
            reasons.push(
              `${row.finalUrl || row.url} could not be rendered (${failure(error).code}).`,
            )
          }
      } catch (error) {
        renderState = 'unavailable'
        reasons.push(failure(error).message)
      } finally {
        await renderer?.close()
      }
  }
  const browser: Evidence = { docs: rendered, name, offers: [] }

  const conflicts = pricing
    ? priceConflicts(pricing, [
        ...offers
          .filter((o) => o.url === pricing.url)
          .map((o) => ({ url: o.url, source: 'JSON-LD', prices: o.offers })),
        ...docs
          .filter((d) => d.kind === 'markdown' || d.kind === 'llms')
          .map((d) => ({
            url: d.url,
            source: d.kind === 'llms' ? 'llms.txt' : 'Markdown version',
            prices: planPrices(d.text)
              .filter((p) => p.plan && p.billed)
              .map((p) => ({ ...p, name: p.plan })),
          })),
      ])
    : []

  const passages = docs.flatMap((d) => d.passages).filter((p) => !p.chrome)
  const REFUSED = [
    'HTTP_401',
    'HTTP_403',
    'HTTP_429',
    'HTTP_503',
    'ROBOTS_DISALLOWED',
  ]
  const questions = QUESTIONS.map((q) => {
    const fact = facts.get(q.id)
    const topicRows = pages.filter((p) => p.topic === (q.topic ?? 'home'))
    const topicDocs = docs.filter(
      (d) => d.topic === (q.topic ?? 'home') && d.kind === 'html',
    )
    const base = { id: q.id, question: q.question }
    const none = {
      answer: null,
      url: null as string | null,
      excerpt: null as string | null,
      source: null,
      retrieval: null,
    }
    if (fact) {
      const refused = policyFor(fact.url)
      const notes = fact.note ? [fact.note] : []
      const all = refused?.userAgentsDisallowed.length === USER_AGENTS.length
      if (refused?.userAgentsDisallowed.length && !all)
        notes.push(
          `robots.txt disallows ${refused.userAgentsDisallowed.join(', ')} on this page.`,
        )
      if (refused?.searchAgentsDisallowed.length)
        notes.push(
          `robots.txt disallows ${refused.searchAgentsDisallowed.join(', ')} on this page, so it may be missing from those search indexes.`,
        )
      let retrieval: {
        query: string
        factRank: number | null
        passages: number
        topPassage: { url: string; heading: string; excerpt: string }
        namesProduct: boolean
      } | null = null
      if (fact.matches && fact.source !== 'json-ld') {
        const ranked = rank(q.query, passages)
        const top = ranked[0]
        if (top) {
          const at = ranked.findIndex((r) => fact.matches?.(r.passage.text))
          retrieval = {
            query: q.query,
            factRank: at < 0 ? null : at + 1,
            passages: ranked.length,
            topPassage: {
              url: top.passage.url,
              heading: top.passage.heading,
              excerpt: clean(top.passage.text, 220),
            },
            namesProduct: compact(
              (ranked[Math.max(0, at)] ?? top).passage.text,
            ).includes(compact(name)),
          }
        }
      }
      const conflict = q.id === 'price' ? conflicts : []
      const status: Status = all
        ? 'blocked'
        : conflict.length
          ? 'conflicting'
          : 'answerable'
      return {
        ...base,
        status,
        answer: fact.answer,
        url: fact.url,
        excerpt: fact.excerpt,
        source: fact.source,
        rule: all
          ? 'robots.txt disallows every listed user-requested AI agent on this page.'
          : conflict.length
            ? 'The same plan name has a different amount in another of your sources.'
            : fact.rule,
        notes,
        retrieval,
        fix:
          status === 'blocked'
            ? `Allow ${USER_AGENTS.join(', ')} on ${new URL(fact.url).pathname} in robots.txt if you want AI assistants to open it for buyers.`
            : status === 'conflicting'
              ? 'Make every source show the same amount per plan and period.'
              : null,
      }
    }
    const late = FACTS[q.id](browser)
    if (late)
      return {
        ...base,
        status: 'javascript-only' as Status,
        answer: late.answer,
        url: late.url,
        excerpt: late.excerpt,
        source: 'rendered' as const,
        rule: `Found only after rendering in a browser. ${late.rule}`,
        notes: topicRows.some((r) => REFUSED.includes(r.code))
          ? ['The plain request was refused; the browser request was not.']
          : [],
        retrieval: null,
        fix: BUYER_FIX[q.id],
      }
    if (q.id === 'sales') {
      const embedded = topicDocs
        .map((d) => ({ d, found: contactIn(d.html, site) }))
        .find((x) => x.found.embeds.length)
      if (embedded)
        return {
          ...base,
          ...none,
          status: 'javascript-only' as Status,
          url: embedded.d.url,
          excerpt: clean(embedded.d.main, 220),
          rule: `No form in the server HTML. The page loads one with a script (${embedded.found.embeds.join(', ')}).`,
          notes: [],
          fix: BUYER_FIX.sales,
        }
    }
    const refusal = topicRows.find(
      (r) => r.via !== 'common path' && REFUSED.includes(r.code),
    )
    if (refusal && !topicDocs.length)
      return {
        ...base,
        ...none,
        status: 'blocked' as Status,
        url: refusal.url,
        rule:
          refusal.code === 'ROBOTS_DISALLOWED'
            ? 'robots.txt disallows this checker on the page.'
            : `The page answered this checker with ${refusal.code.replace('_', ' ')}.`,
        notes: [
          'Verified AI crawlers may be treated differently. Check firewall logs before changing rules.',
        ],
        fix: 'Allow verified AI agents through the firewall for public marketing pages.',
      }
    const notes: string[] = []
    if (q.id === 'price' && pricing) {
      const renderedPricing = rendered.find((d) => d.topic === 'pricing')
      const withheld = withheldIn((renderedPricing ?? pricing).main)
      const signs = renderedPricing
        ? []
        : hiddenPriceSigns(pricing.html, pricing.main)
      const thin = pricing.main.split(/\s+/).length < 80
      if (withheld && !signs.length && !thin)
        return {
          ...base,
          ...none,
          status: 'not-published' as Status,
          answer: `Not public: "${clean(withheld, 80)}"`,
          url: pricing.url,
          excerpt: excerptAt(pricing.main, withheld),
          rule: 'The pricing page has no amounts and asks buyers to contact sales.',
          notes: renderedPricing
            ? []
            : [
                'JavaScript was not run, so a price added by a script would be missed.',
              ],
          fix: 'If you can, publish a starting price or explain what drives the price.',
        }
      notes.push(...signs)
    }
    const unread = topicRows.find(
      (r) => r.via !== 'common path' && !/^HTTP_4(?:04|10)$/.test(r.code),
    )
    if (!topicDocs.length && q.topic)
      notes.push(
        unread
          ? `The ${q.topic} page ${unread.url} was selected but not read (${unread.code}).`
          : `No ${q.topic} page was found through homepage links, llms.txt, the sitemap or common paths.`,
      )
    else if (topicDocs[0] && topicDocs[0].text.split(/\s+/).length < 80)
      notes.push('The page sends very little text without JavaScript.')
    return {
      ...base,
      ...none,
      status: 'not-found' as Status,
      url: topicDocs[0]?.url ?? null,
      rule: topicDocs.length
        ? 'The page was read, but no rule matched an answer in its text.'
        : 'No page to read for this question.',
      notes,
      fix: BUYER_FIX[q.id],
    }
  })

  // ----------------------------------------------------------------- findings
  const CODES: Partial<Record<Status, string>> = {
    'javascript-only': 'buyer-answer-javascript',
    blocked: 'buyer-answer-blocked',
    conflicting: 'buyer-answer-conflict',
    'not-found': 'buyer-answer-missing',
    'not-published': 'buyer-answer-withheld',
  }
  const add = (
    code: string,
    where: string,
    observation: string,
    verify: string,
    severity: Finding['severity'] = 'review',
  ) => findings.push({ code, severity, url: where, observation, verify })
  for (const q of questions) {
    const code = CODES[q.status]
    if (code)
      add(
        code,
        q.url ?? homeUrl,
        `"${q.question}" ${q.rule}${q.notes.length ? ` ${q.notes[0]}` : ''}`,
        q.fix ?? '',
        q.status === 'conflicting' ? 'error' : 'review',
      )
    else if (
      q.retrieval &&
      (q.retrieval.factRank === null || q.retrieval.factRank > 3)
    )
      add(
        'buyer-answer-buried',
        q.url ?? homeUrl,
        `"${q.question}" The fact ranks ${q.retrieval.factRank ?? 'outside the matches'} of ${q.retrieval.passages} passages for this question.`,
        'Put the fact in a section whose heading and wording match the question.',
      )
  }
  const delay = await session
    .policy(origin)
    .then((rules) => rules.getCrawlDelay('GWG-SEO') ?? 0)
    .catch(() => 0)
  if (delay > 1)
    reasons.push(
      `robots.txt asks for ${delay} seconds between requests. The checker waited, so it had time for fewer pages.`,
    )
  if (limited)
    reasons.push(
      'A time, size or request limit was reached, so some pages were not read.',
    )
  const failed = pages.filter((p) => p.code && p.via !== 'common path')
  if (failed.length)
    reasons.push(
      `${failed.length} selected page${failed.length > 1 ? 's' : ''} could not be read; see pages.`,
    )
  if (homePage?.language && !/^en\b/i.test(homePage.language))
    reasons.push(
      `The homepage declares language "${homePage.language}". The rules only recognise English wording.`,
    )
  const count = (s: Status) => questions.filter((q) => q.status === s).length
  const dated = pricing?.page ? datesOf(pricing.page).modified : ''
  const age = dated
    ? ((ctx.now?.getTime() ?? Date.now()) - Date.parse(dated)) / 86_400_000
    : 0
  const result = report(
    'ai.buyer-test',
    {
      url: homeUrl,
      site: { origin, name },
      summary: {
        questions: questions.length,
        answerable: count('answerable'),
        conflicting: count('conflicting'),
        javascriptOnly: count('javascript-only'),
        blocked: count('blocked'),
        notPublished: count('not-published'),
        notFound: count('not-found'),
      },
      questions,
      conflicts,
      pricingModified: dated
        ? { value: dated, olderThanYear: age > 365 }
        : null,
      pages: pages.map((p) => ({ ...p, finalUrl: p.finalUrl || null })),
      agentFormats: {
        llmsTxt: llms ? 'text' : llmsState,
        pricingMarkdown: markdown,
      },
      robots: policies,
      rendering: renderState,
      acquisition: {
        requests: session.network.requests,
        bytes: session.network.bytes,
      },
    },
    reasons,
    findings,
    [
      'Fixed rules, no language model. Answers are text the rules matched; read the excerpt before relying on one.',
      ...(input.render
        ? []
        : [
            'Server responses only. JavaScript was not run, so an answer added by a script shows as not found.',
          ]),
      'Agent permissions come from robots.txt. No AI crawler was impersonated, and firewalls can treat verified crawlers differently.',
      'Forms were read, never submitted.',
      'Passage rank uses BM25 over this site’s own pages with one fixed query per question. AI products use other retrieval methods.',
      NO_VISIBILITY_CLAIM,
    ],
  )
  if (!docs.length) result.coverage.status = 'unavailable'
  return result
}

export const reports = [
  define({
    id: 'ai.buyer-test',
    category: 'ai',
    requires: ['web'],
    description:
      'Test what a buyer’s AI agent can learn from a B2B software site: what it is, price, plan limits, free trial, integrations, security, docs and how to reach sales. Each answer has a status, URL, excerpt and rule. Flags prices that disagree across the page, JSON-LD, Markdown and llms.txt. No language model and no form submissions. Optional Playwright rendering.',
    schema,
    run: buyerTest,
  }),
]
