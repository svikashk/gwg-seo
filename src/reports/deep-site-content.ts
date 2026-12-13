import { searchConsole } from '../google.js'
import type { Page } from '../html.js'
import { type Finding, failure, report } from '../model.js'
import {
  type AcquireInput,
  acquire,
  aliases,
  finding,
  isNoindex,
  parseDate,
  readSitemaps,
  sortFindings,
  tokens,
} from './deep-site-lib.js'
import { FAQ_SOURCE, validateJsonLd } from './deep-site-schema.js'
import { type RunContext, resolveWindow, round } from './shared.js'

const DAY = 86_400_000

/* ------------------------------ schema ------------------------------ */

export async function schemaReport(input: AcquireInput, ctx: RunContext) {
  const acquired = await acquire(input, ctx, { keepExtras: true })
  const { pages, reasons } = acquired
  const findings: Finding[] = []
  const typeCounts: Record<string, { entities: number; errors: number }> = {}
  const rows = []
  const unknown = new Set<string>()
  for (const p of pages) {
    const blocks = p.extras?.jsonLd ?? []
    if (
      p.structuredData.blocks >
        blocks.length + p.structuredData.invalidBlocks ||
      p.structuredData.blocks >= 30
    )
      reasons.push(
        'Some JSON-LD may be omitted by the per-page block or text limits.',
      )
    if (p.structuredData.invalidBlocks)
      findings.push(
        finding(
          'schema-invalid-json',
          p.url,
          `${p.structuredData.invalidBlocks} JSON-LD blocks are not valid JSON.`,
          'Fix the JSON syntax; invalid blocks are ignored entirely by search engines.',
          'error',
        ),
      )
    if (!blocks.length) continue
    const v = validateJsonLd(blocks)
    for (const t of v.unknownTypes) unknown.add(t)
    if (v.capped)
      reasons.push(
        'Some pages exceeded the JSON-LD traversal or type limits. The checks cover up to 200 entities, 3,000 visits, 64 nesting levels, 100 array entries and 50 unknown type labels per page.',
      )
    if (v.missingContext)
      findings.push(
        finding(
          'schema-context-missing',
          p.url,
          `${v.missingContext} JSON-LD blocks lack a schema.org @context.`,
          'Add "@context": "https://schema.org" to each block.',
          'error',
        ),
      )
    for (const c of v.checks) {
      const tc = typeCounts[c.type] ?? { entities: 0, errors: 0 }
      typeCounts[c.type] = tc
      tc.entities++
      tc.errors += c.errors.length
      for (const e of c.errors)
        findings.push(
          finding(
            'schema-required-missing',
            p.url,
            `${c.type} at ${c.path}: ${e}.`,
            'Add the property with a valid value, then retest in Google Rich Results Test.',
            'error',
          ),
        )
      if (c.topLevel && c.warnings.length)
        findings.push(
          finding(
            'schema-recommended-missing',
            p.url,
            `${c.type} at ${c.path}: ${c.warnings.join('; ')}.`,
            'Add recommended properties where the information is visible on the page.',
          ),
        )
      if (c.restricted && c.topLevel)
        findings.push(
          finding(
            'schema-restricted-type',
            p.url,
            `${c.type}: ${c.restricted}`,
            'Keep the markup if it describes the page, but do not expect a rich result.',
          ),
        )
    }
    rows.push({
      url: p.url,
      entities: v.checks.map((c) => ({
        type: c.type,
        path: c.path,
        errors: c.errors,
        warnings: c.warnings,
      })),
    })
  }
  reasons.push(
    'Rules check presence and basic formats from Google Search Central guides as understood at build time. Google changes eligibility; confirm with the Rich Results Test.',
    'Google stopped showing FAQ rich results on May 7, 2026 and HowTo rich results in 2023; that markup can still describe the page but earns no rich result.',
    'Only JSON-LD is checked; Microdata and RDFa are not parsed.',
  )
  if (
    rows.length > 300 ||
    findings.length > 1000 ||
    acquired.failures.length > 100 ||
    unknown.size > 50
  )
    reasons.push(
      'Display limits apply to pages (300), findings (1000), failed requests (100) and unvalidated types (50). Narrow the sample to check individual rows.',
    )
  if (unknown.size)
    reasons.push(
      'Some schema types have no applicable rule at this level and were not validated.',
    )
  const result = report(
    'site.schema-validate',
    {
      start: acquired.start,
      pagesFetched: pages.length,
      pagesWithJsonLd: rows.length,
      ...(typeCounts.FAQPage ? { faqEligibilitySource: FAQ_SOURCE } : {}),
      types: Object.fromEntries(
        Object.entries(typeCounts).sort((a, b) => a[0].localeCompare(b[0])),
      ),
      unvalidatedTypes: [...unknown].sort().slice(0, 50),
      pages: rows.slice(0, 300),
      failures: acquired.failures.slice(0, 100),
    },
    reasons,
    sortFindings(findings).slice(0, 1000),
  )
  if (!pages.length) result.coverage.status = 'unavailable'
  return result
}

/* ----------------------------- freshness ----------------------------- */

function jsonLdDates(blocks: unknown[]) {
  const out = { published: [] as string[], modified: [] as string[] }
  let visited = 0
  const walk = (v: unknown) => {
    if (visited++ > 2000 || !v || typeof v !== 'object') return
    if (Array.isArray(v)) {
      for (const x of v.slice(0, 100)) walk(x)
      return
    }
    const o = v as Record<string, unknown>
    const types = [o['@type']].flat().map((t) => String(t).split('/').at(-1))
    if (
      types.some(
        (t) =>
          t &&
          /^(?:[a-z]*Article|[a-z]*Posting|[a-z]*Page|Blog|Report|HowTo|Recipe|Product|Dataset)$/i.test(
            t,
          ),
      )
    ) {
      if (typeof o.datePublished === 'string')
        out.published.push(o.datePublished)
      if (typeof o.dateModified === 'string') out.modified.push(o.dateModified)
    }
    walk(o['@graph'])
    walk(o.mainEntity)
  }
  walk(blocks)
  return out
}

const SENSITIVE: [string, RegExp][] = [
  ['latest', /\b(latest|newest|most recent)\b/i],
  ['currently', /\b(currently|right now|at the moment|as of (today|now))\b/i],
  ['this year', /\b(this year|next year)\b/i],
  [
    'price',
    /[$€£]\s?\d|\b\d+(\.\d+)?\s?(usd|eur|gbp)\b|\bper (month|seat|user)\b/i,
  ],
  ['version', /\b(v\d+\.\d+|version \d+(\.\d+)?)\b/i],
]

export async function freshnessReport(
  input: AcquireInput & { staleDays?: number; sensitiveDays?: number },
  ctx: RunContext,
) {
  const acquired = await acquire(input, ctx, {
    keepExtras: true,
    keepText: true,
  })
  const { pages, reasons } = acquired
  const now = (ctx.now ?? new Date()).getTime()
  const year = new Date(now).getUTCFullYear()
  const staleDays = input.staleDays ?? 365,
    sensitiveDays = input.sensitiveDays ?? 180
  const findings: Finding[] = []
  const lastmods = new Map<string, string>()
  let sitemapEntries = 0
  if (input.url) {
    const sm = await readSitemaps(acquired.session, acquired.start, reasons)
    sitemapEntries = sm.entries.length
    for (const e of sm.entries) if (e.lastmod) lastmods.set(e.loc, e.lastmod)
    for (const [url, date] of lastmods)
      if (!Number.isFinite(parseDate(date))) lastmods.delete(url)
    // Uniform lastmod across most entries usually means it is generated.
    const counts = new Map<string, number>()
    for (const v of lastmods.values()) {
      const d = v.slice(0, 10)
      counts.set(d, (counts.get(d) ?? 0) + 1)
    }
    const top = [...counts].sort((a, b) => b[1] - a[1])[0]
    if (top && lastmods.size >= 10 && top[1] / lastmods.size >= 0.8) {
      const recent =
        parseDate(top[0]) <= now && now - parseDate(top[0]) < 3 * DAY
      findings.push(
        finding(
          recent ? 'sitemap-lastmod-autogenerated' : 'sitemap-lastmod-uniform',
          acquired.start,
          `${top[1]} of ${lastmods.size} sitemap entries share lastmod ${top[0]}${recent ? ', which is today or within the last three days' : ''}.`,
          'Set lastmod to the date each page last changed meaningfully; search engines ignore lastmod they cannot trust.',
        ),
      )
    }
    if (sitemapEntries && !lastmods.size)
      reasons.push('Sitemap entries have no lastmod values.')
  }
  const byUrl = aliases(pages)
  const rows = []
  for (const p of pages) {
    if (p.status !== 200 || isNoindex(p)) continue
    const ld = jsonLdDates(p.extras?.jsonLd ?? [])
    const markupPublished = (p.extras?.dates ?? [])
      .filter(
        (d) => d.source === 'meta:published' || d.source === 'time:published',
      )
      .map((d) => d.value)
    const markupModified = (p.extras?.dates ?? [])
      .filter(
        (d) => d.source === 'meta:modified' || d.source === 'time:modified',
      )
      .map((d) => d.value)
    const lastmod =
      lastmods.get(p.url) ??
      [...lastmods].find(([loc]) => byUrl.get(loc) === p)?.[1] ??
      ''
    const header = p.extras?.lastModified ?? ''
    const parse = (xs: string[]) =>
      xs.map(parseDate).filter((n) => Number.isFinite(n))
    const published = parse([...ld.published, ...markupPublished])
    const modified = parse([...ld.modified, ...markupModified])
    const lastmodMs = lastmod ? parseDate(lastmod) : Number.NaN
    const headerMs = header ? Date.parse(header) : Number.NaN
    const contentDates = [...published, ...modified]
    const usableDates = contentDates.filter((t) => t <= now + DAY)
    const latest = usableDates.length ? Math.max(...usableDates) : Number.NaN
    const ageDays = Number.isFinite(latest)
      ? Math.floor((now - latest) / DAY)
      : null
    if (!contentDates.length)
      findings.push(
        finding(
          'date-signals-missing',
          p.url,
          `No published or modified date in page markup or JSON-LD${Number.isFinite(lastmodMs) ? ` (only sitemap lastmod ${lastmod})` : ''}.`,
          'Add visible dates and datePublished/dateModified where readers care about recency.',
        ),
      )
    if (ageDays !== null && ageDays > staleDays)
      findings.push(
        finding(
          'content-stale',
          p.url,
          `Latest content date is ${ageDays} days old (threshold ${staleDays}).`,
          'Review whether the content is still accurate; update it or confirm it is evergreen.',
        ),
      )
    if ([...published, ...modified].some((t) => t > now + DAY))
      findings.push(
        finding(
          'date-in-future',
          p.url,
          'A published or modified date is in the future.',
          'Check the date format and time zone in markup.',
        ),
      )
    if (
      published.length &&
      modified.length &&
      Math.max(...modified) < Math.min(...published) - DAY
    )
      findings.push(
        finding(
          'date-modified-before-published',
          p.url,
          'dateModified is earlier than datePublished.',
          'Correct the dates in markup.',
        ),
      )
    if (
      modified.length &&
      Number.isFinite(lastmodMs) &&
      Math.abs(Math.max(...modified) - lastmodMs) > 30 * DAY
    )
      findings.push(
        finding(
          'date-signals-disagree',
          p.url,
          `Page dateModified and sitemap lastmod (${lastmod}) are more than 30 days apart.`,
          'Generate both from the same content-change timestamp.',
        ),
      )
    const text = `${p.title} ${p.extras?.subheadings.join(' ') ?? ''} ${p.text ?? ''}`
    const hits = SENSITIVE.filter(([, re]) => re.test(text)).map(([k]) => k)
    const oldYears = [
      ...new Set(
        (text.match(/\b(19|20)\d{2}\b/g) ?? [])
          .map(Number)
          .filter((y) => y >= 2000 && y < year - 1),
      ),
    ].sort()
    const titleYear = (p.title.match(/\b20\d{2}\b/g) ?? [])
      .map(Number)
      .filter((y) => y < year)
    if (
      titleYear.length &&
      !p.title.includes(String(year)) &&
      /\b(best|latest|current|top|new|pricing|updated|guide|comparison)\b/i.test(
        p.title,
      ) &&
      !/\b(history|archive|retrospective|recap|report|review of|results)\b/i.test(
        p.title,
      )
    )
      findings.push(
        finding(
          'title-year-outdated',
          p.url,
          `Title references ${titleYear.join(', ')}; the current year is ${year}.`,
          'Confirm whether readers expect the current edition. Preserve the year for an intentional archive.',
        ),
      )
    const sensitiveOld =
      hits.length && ageDays !== null && ageDays > sensitiveDays
    if (sensitiveOld)
      findings.push(
        finding(
          'time-sensitive-stale',
          p.url,
          `Time-sensitive wording (${[...hits, ...(oldYears.length ? [`years ${oldYears.slice(0, 5).join(', ')}`] : [])].join(', ')}) on a page ${ageDays === null ? 'with no content date' : `last dated ${ageDays} days ago`}.`,
          'Re-verify prices, versions, and "latest" claims, then update the visible and structured dates.',
        ),
      )
    rows.push({
      url: p.url,
      published: published.length
        ? new Date(Math.min(...published)).toISOString().slice(0, 10)
        : '',
      modified: modified.length
        ? new Date(Math.max(...modified)).toISOString().slice(0, 10)
        : '',
      sitemapLastmod: lastmod,
      httpLastModified: Number.isFinite(headerMs)
        ? new Date(headerMs).toISOString().slice(0, 10)
        : '',
      ageDays,
      timeSensitive: hits,
      historicalYears: oldYears,
      unclassifiedTimes: (p.extras?.dates ?? []).filter(
        (d) => d.source === 'time',
      ).length,
    })
  }
  if (rows.length < pages.length)
    reasons.push(
      `${String(pages.length - rows.length)} non-200 or noindex responses were excluded from content aging.`,
    )
  const notes = [
    'Dates come from markup, JSON-LD, sitemap lastmod, and HTTP Last-Modified. Content age is estimated from declared dates, not from comparing page versions.',
    'HTTP Last-Modified is reported but not used for staleness. Unlabelled time elements, nested comments and reviews do not establish publication dates.',
  ]
  const result = report(
    'site.freshness',
    {
      start: acquired.start,
      thresholds: { staleDays, sensitiveDays },
      pagesFetched: pages.length,
      sitemapEntries,
      sitemapEntriesWithLastmod: lastmods.size,
      pages: rows.sort((a, b) => a.url.localeCompare(b.url)).slice(0, 500),
      failures: acquired.failures.slice(0, 100),
    },
    reasons,
    sortFindings(findings).slice(0, 1000),
    notes,
  )
  if (!rows.length) result.coverage.status = 'unavailable'
  return result
}

/* -------------------------- link suggestions -------------------------- */

type Doc = { page: Page; weights: Map<string, number>; norm: number }

export async function linkSuggestionsReport(
  input: AcquireInput & {
    site?: string
    startDate?: string
    endDate?: string
    minScore?: number
    maxSuggestions?: number
    perSource?: number
  },
  ctx: RunContext,
) {
  const acquired = await acquire(
    { ...input, maxPages: input.maxPages ?? 60 },
    ctx,
    { keepText: true, keepExtras: true },
  )
  const { pages, reasons } = acquired
  const usable = [
    ...new Map(
      pages
        .filter((p) => p.status === 200 && !isNoindex(p))
        .map((p) => [p.url, p]),
    ).values(),
  ]
  const origins = new Map(usable.map((p) => [p.url, new URL(p.url).origin]))
  const excludedTargets = new Set(
    usable
      .filter((p) => p.canonicals.some((c) => c !== p.url))
      .map((p) => p.url),
  )
  if (excludedTargets.size)
    reasons.push(
      `${excludedTargets.size} pages pointing to a different canonical were skipped as targets.`,
    )
  const byUrl = aliases(pages)
  // Term frequencies with field weights.
  const raw = usable.map((p) => {
    const tf = new Map<string, number>()
    const add = (text: string, weight: number) => {
      for (const t of tokens(text)) tf.set(t, (tf.get(t) ?? 0) + weight)
    }
    add(p.title, 3)
    add(p.headings.join(' '), 2)
    add(p.extras?.subheadings.join(' ') ?? '', 2)
    add((p.text ?? '').slice(0, 50000), 1)
    return { page: p, tf }
  })
  const df = new Map<string, number>()
  for (const r of raw)
    for (const t of r.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1)
  const n = raw.length
  const docs: Doc[] = raw.map(({ page, tf }) => {
    const weights = new Map<string, number>()
    let sum = 0
    for (const [t, f] of tf) {
      const d = df.get(t) ?? 1
      if (d === n && n > 2) continue // appears everywhere: navigation noise
      const w = Math.log(1 + f) * Math.log(1 + n / d)
      weights.set(t, w)
      sum += w * w
    }
    return { page, weights, norm: Math.sqrt(sum) }
  })
  // Optional Search Console demand per target page.
  const demand = new Map<string, { impressions: number; position: number }>()
  if (input.site) {
    const w = resolveWindow(input, ctx)
    try {
      const sc = await searchConsole(
        {
          site: input.site,
          startDate: w.startDate,
          endDate: w.endDate,
          dimensions: ['page'],
          maxRows: 5000,
        },
        ctx.google,
      )
      for (const r of sc.data.rows)
        demand.set(r.keys[0] ?? '', {
          impressions: r.impressions,
          position: r.position,
        })
      reasons.push(...sc.coverage.reasons)
    } catch (error) {
      reasons.push(
        `Search Console demand was unavailable (${failure(error).code}); scores use content similarity only.`,
      )
    }
  }
  const linked = new Set<string>()
  for (const p of usable)
    for (const l of p.links) {
      const t = byUrl.get(l.url)
      if (t) linked.add(`${p.url}|${t.url}`)
    }
  const minScore = input.minScore ?? 0.15,
    perSource = input.perSource ?? 5,
    maxSuggestions = input.maxSuggestions ?? 100
  type Suggestion = {
    source: string
    target: string
    score: number
    similarity: number
    demandBoost: number
    anchor: string
    anchorFoundInSource: boolean
    sharedTerms: string[]
  }
  const candidates: Suggestion[] = []
  for (const a of docs) {
    for (const b of docs) {
      if (a === b || linked.has(`${a.page.url}|${b.page.url}`)) continue
      if (!a.norm || !b.norm || excludedTargets.has(b.page.url)) continue
      let dot = 0
      const shared: [string, number][] = []
      for (const [t, w] of b.weights) {
        const x = a.weights.get(t)
        if (x) {
          dot += x * w
          shared.push([t, x * w])
        }
      }
      if (!dot) continue
      const similarity = Math.min(1, dot / (a.norm * b.norm))
      if (similarity < minScore) continue
      const d = demand.get(b.page.url)
      const demandBoost = d
        ? round(
            1 +
              Math.log10(1 + d.impressions) / 4 +
              (d.position >= 4 && d.position <= 20 ? 0.25 : 0),
            3,
          )
        : 1
      // Anchor: target's most distinctive bigram that appears in the source.
      const sourceText = ` ${(a.page.text ?? '').toLowerCase().replace(/\s+/g, ' ')} `
      const targetTitle = b.page.headings[0] || b.page.title
      const words = targetTitle
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean)
      let anchor = '',
        found = false
      for (let len = Math.min(4, words.length); len >= 2 && !found; len--)
        for (let i = 0; i + len <= words.length; i++) {
          const phrase = words.slice(i, i + len).join(' ')
          if (
            tokens(phrase).length >= 2 &&
            sourceText.includes(` ${phrase} `)
          ) {
            anchor = phrase
            found = true
            break
          }
        }
      if (!anchor) {
        const top = [...b.weights]
          .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
          .slice(0, 3)
          .map(([t]) => t)
        anchor = top.join(' ')
      }
      candidates.push({
        source: a.page.url,
        target: b.page.url,
        score: round(similarity * demandBoost, 4),
        similarity: round(similarity, 4),
        demandBoost,
        anchor: anchor.slice(0, 80),
        anchorFoundInSource: found,
        sharedTerms: shared
          .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
          .slice(0, 6)
          .map(([t]) => t),
      })
    }
  }
  candidates.sort(
    (x, y) =>
      y.score - x.score ||
      x.source.localeCompare(y.source) ||
      x.target.localeCompare(y.target),
  )
  const perSourceCount = new Map<string, number>()
  const suggestions: Suggestion[] = []
  const crossOriginSuggestions: Suggestion[] = []
  let crossOriginCandidates = 0
  for (const crossOrigin of [false, true]) {
    for (const c of candidates) {
      const different = origins.get(c.source) !== origins.get(c.target)
      if (different !== crossOrigin) continue
      if (different) crossOriginCandidates++
      if (suggestions.length + crossOriginSuggestions.length >= maxSuggestions)
        continue
      const k = perSourceCount.get(c.source) ?? 0
      if (k >= perSource) continue
      perSourceCount.set(c.source, k + 1)
      if (different) crossOriginSuggestions.push(c)
      else suggestions.push(c)
    }
  }
  if (crossOriginCandidates)
    reasons.push(
      'Cross-origin suggestions from explicit URL lists are separate, with remaining slots after same-origin links. Confirm ownership and relevance before linking.',
    )
  reasons.push(
    'Suggestions use TF-IDF cosine similarity of fetched titles, headings, and body text. Terms on every page are ignored with three or more usable pages. Relevance is a heuristic; review each suggestion in context.',
    'score = similarity x demandBoost; demandBoost = 1 + log10(1 + impressions) / 4, plus 0.25 when the target averages position 4-20 (1 without Search Console).',
  )
  if (usable.length < 3)
    reasons.push('Fewer than three usable pages; similarity is not meaningful.')
  const result = report(
    'site.link-suggestions',
    {
      start: acquired.start,
      pagesCompared: usable.length,
      existingLinks: linked.size,
      candidates: candidates.length - crossOriginCandidates,
      crossOriginCandidates,
      crossOriginSuggestions,
      parameters: { minScore, perSource, maxSuggestions },
      suggestions,
      failures: acquired.failures.slice(0, 100),
    },
    reasons,
  )
  if (usable.length < 2) result.coverage.status = 'unavailable'
  return result
}
