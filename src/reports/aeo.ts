import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { z } from 'zod'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import { analyzeBingCitations } from './aeo-bing-analysis.js'
import { scoreCitationReadiness } from './aeo-readiness.js'
import { matchSchema } from './aeo-schema-match.js'
import {
  AiFetcher,
  authorOf,
  datesOf,
  editorialPage,
  FETCHED_HTML_ONLY,
  hostOf,
  isHtml,
  linkState,
  llmsSeeds,
  NO_VISIBILITY_CLAIM,
  type ParsedPage,
  parsePage,
  QUESTION,
  text,
  textEvidence,
} from './ai-html.js'
import { parseLlmsTxt, terms } from './ai-web.js'
import { answerRules } from './competitor-pages.js'
import { parseDate } from './deep-site-lib.js'
import { finding } from './search-lib.js'
import { define, type RunContext, ratio, round, url } from './shared.js'

const MAX_CSV_BYTES = 10_000_000

/** Read a local CSV under the same rules as other local-file reports. */
export async function readCsvFile(file: string, ctx: RunContext) {
  if (ctx.allowFiles !== true)
    throw new GwgError(
      'FILES_NOT_ALLOWED',
      'Reading local files is disabled for this caller. Use the CLI, or start the MCP server with --allow-files, or pass the CSV text as csv.',
    )
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    throw new GwgError(
      'FILE_READ',
      'Cannot open the CSV file (missing, unreadable, or a symbolic link).',
    )
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > MAX_CSV_BYTES)
      throw new GwgError(
        'IMPORT_LIMIT',
        'Provide a regular CSV file no larger than 10 MB.',
      )
    return await handle.readFile('utf8')
  } finally {
    await handle.close()
  }
}

/** Fetch and parse up to `max` HTML pages, recording failures. */
async function loadPages(
  fetcher: AiFetcher,
  urls: string[],
  reasons: string[],
  comparison = false,
) {
  const pages: ParsedPage[] = []
  const failures: { url: string; code: string }[] = []
  for (const raw of [...new Set(urls)]) {
    try {
      const { response } = await fetcher.get(raw)
      if (!isHtml(response)) failures.push({ url: raw, code: 'NOT_HTML' })
      else if (response.status !== 200)
        failures.push({ url: raw, code: `HTTP_${response.status}` })
      else if (comparison && pages.some((p) => p.url === response.url))
        failures.push({ url: raw, code: 'DUPLICATE_DESTINATION' })
      else {
        const page = parsePage(response)
        if (comparison && !page.wordCount && !page.mainWordCount)
          failures.push({ url: raw, code: 'NO_PAGE_TEXT' })
        else pages.push(page)
      }
    } catch (error) {
      failures.push({ url: raw, code: failure(error).code })
    }
  }
  if (failures.length)
    reasons.push('Some pages could not be fetched; see failures.')
  return { pages, failures }
}

const pageUrls = z.array(url).min(1).max(10)

// ---------------------------------------------------------------- bing citations
const bingCitations = define({
  id: 'ai.bing-citations',
  category: 'ai',
  requires: ['local-file'],
  description:
    'Analyze a local Bing Webmaster Tools AI Performance CSV. Review citations by page, date and grounding query, check row quality and compare complete weeks by URL. A combined export cannot isolate Copilot or prove visits.',
  schema: z
    .strictObject({
      file: z
        .string()
        .min(1)
        .max(4096)
        .optional()
        .describe('Path to the exported CSV (CLI or --allow-files only)'),
      csv: z
        .string()
        .min(1)
        .max(MAX_CSV_BYTES)
        .optional()
        .describe('The CSV text itself, instead of a file'),
      limit: z.number().int().min(1).max(500).optional(),
    })
    .refine((v) => !!v.file !== !!v.csv, {
      message: 'Provide exactly one of file or csv.',
    }),
  run: async (input, ctx) => {
    const body = input.csv ?? (await readCsvFile(input.file ?? '', ctx))
    const result = analyzeBingCitations(body, { limit: input.limit })
    const r = report(
      'ai.bing-citations',
      result.data ?? {
        totalCitations: null,
        citedPages: null,
        rowCount: 0,
        rowEvidence: result.rowEvidence,
        trend: null,
        pageWeeks: null,
      },
      result.reasons,
      result.findings,
    )
    if (result.status === 'unavailable') {
      r.coverage.status = 'unavailable'
      r.coverage.reasons.push('The export contained no usable rows.')
    }
    if (result.data?.incomplete) r.coverage.status = 'partial'
    return r
  },
})

// ---------------------------------------------------------------- schema match
const schemaMatch = define({
  id: 'site.schema-match',
  category: 'site',
  requires: ['web'],
  description:
    'Check that what your structured data claims is what readers see, for up to 10 pages: names and headlines, prices and currency, rating values and counts, FAQ questions and answers, author names, published and modified dates, and product availability.',
  schema: z.strictObject({
    urls: pageUrls.describe('Pages to check (max 10)'),
  }),
  run: async (input, ctx) => {
    const reasons = [
      FETCHED_HTML_ONLY,
      'Matching is text-based: whitespace, case, punctuation, currency symbols and number formatting (thousands separators, decimal commas) are normalized before comparing. A value shown only in an image or added by JavaScript counts as not visible.',
      'Date checks look for the calendar day written in the claim without converting the day to UTC. An attribute alone cannot prove the date appears in the text. Check local display formats manually.',
      'Hidden elements (hidden, aria-hidden and common inline hiding styles) are excluded from the visible text. External stylesheets are not evaluated.',
      'One request per page plus robots.txt and any redirect hops. At most 10 pages.',
    ]
    const fetcher = new AiFetcher({
      ...ctx.network,
      maxRequests: ctx.network?.maxRequests ?? 30,
    })
    const { pages, failures } = await loadPages(
      fetcher,
      input.urls.map((u) => webUrl(u)),
      reasons,
    )
    const now = ctx.now ?? new Date()
    const findings: Finding[] = []
    const rows = pages.map((p) => {
      const m = matchSchema(p, now)
      findings.push(...m.findings)
      return {
        url: p.url,
        schemaTypes: [...new Set(p.jsonLd.flatMap((n) => n.types))].sort(),
        claimsChecked: m.checked,
        claimsVisible: m.matched,
        claims: m.claims,
      }
    })
    for (const r of rows)
      if (!r.claimsChecked)
        reasons.push(
          'Some pages had no JSON-LD claims this report compares (or no JSON-LD).',
        )
    const result = report(
      'site.schema-match',
      { pages: rows, failures },
      reasons,
      findings,
    )
    if (!rows.length) result.coverage.status = 'unavailable'
    return result
  },
})

// ---------------------------------------------------------------- citation readiness
const citationReadiness = define({
  id: 'ai.citation-readiness',
  category: 'ai',
  requires: ['web'],
  description:
    'Score up to 10 pages 0-100 on how quotable they are for AI answers (direct answer after the H1, question headings, specific numbers, named sources, visible author and date, short paragraphs, lists or tables, a definition sentence), with evidence per check, up to 3 highest-weight missed checks, and up to 5 passages selected by editorial rules. Unlike the page-signal answerability check, this works at passage level.',
  schema: z.strictObject({
    urls: pageUrls.describe('Pages to score (max 10)'),
  }),
  run: async (input, ctx) => {
    const reasons = [
      FETCHED_HTML_ONLY,
      NO_VISIBILITY_CLAIM,
      `Score weights (sum 100): answer-first 20, question-headings 15, named-sources 15, specific-numbers 10, short-paragraphs 10, lists-or-tables 10, definition 10, visible-author 5, visible-date 5. Checks are text heuristics on the main content (main/article element when present).`,
      'One request per page plus robots.txt and any redirect hops. The score is an editorial checklist, not a citation probability. Hidden attributes, common inline hiding styles, navigation and footers are excluded. Stylesheets and factual accuracy are not evaluated.',
    ]
    const fetcher = new AiFetcher({
      ...ctx.network,
      maxRequests: ctx.network?.maxRequests ?? 30,
    })
    const { pages, failures } = await loadPages(
      fetcher,
      input.urls.map((u) => webUrl(u)),
      reasons,
      true,
    )
    const findings: Finding[] = []
    const rows = pages.map((p) => {
      const s = scoreCitationReadiness(p)
      if (s.score < 50)
        findings.push(
          finding(
            'citation-readiness-low',
            p.url,
            `Citation readiness ${s.score}/100; top fixes: ${s.fixes.map((f) => f.check).join(', ')}.`,
            'Read the page top to bottom as an answer engine would: can the first paragraph after the H1 be quoted alone? Apply the listed fixes and re-run.',
          ),
        )
      return { url: p.url, title: p.title, ...s }
    })
    const result = report(
      'ai.citation-readiness',
      { pages: rows, failures },
      reasons,
      findings,
    )
    if (!rows.length) result.coverage.status = 'unavailable'
    return result
  },
})

// ---------------------------------------------------------------- llms coverage
/** Comparable key for a URL: host without www, path without trailing slash or .md. */
export function urlKey(value: string) {
  const u = new URL(value)
  let path = u.pathname
    .replace(/\/index\.(md|html?)$/i, '/')
    .replace(/\.(md|html?)$/i, '')
  if (path.length > 1) path = path.replace(/\/+$/, '')
  return `${u.hostname.toLowerCase().replace(/^www\./, '')}${path || '/'}`
}
const sectionOf = (value: string) =>
  new URL(value).pathname.split('/').filter(Boolean)[0] ?? '(root)'

const llmsCoverage = define({
  id: 'ai.llms-coverage',
  category: 'ai',
  requires: ['web'],
  description:
    'Compare llms.txt with your sitemap, including coverage by section, redirects, broken links and pages absent from the sitemap. Counts for llms-full.txt stay separate.',
  schema: z.strictObject({
    url: url.describe('Any URL on the site; its origin is used'),
    maxLinks: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe('llms.txt links to fetch for status (default 30)'),
    minSectionPages: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe(
        'Sitemap pages a section needs before zero coverage is flagged (default 3)',
      ),
  }),
  run: async (input, ctx) => {
    const start = webUrl(input.url)
    const home = new URL(start).origin
    const maxLinks = input.maxLinks ?? 30
    const minSection = input.minSectionPages ?? 3
    const fetcher = new AiFetcher({
      ...ctx.network,
      maxRequests: ctx.network?.maxRequests ?? maxLinks + 20,
    })
    const reasons = [
      'llms.txt is an informal proposal; coverage describes the file, not how any AI product uses it.',
      'Coverage, sections, link checks and findings refer to llms.txt only. Separate fullFile counts use inline Markdown links from llms-full.txt, excluding image embeds. Other hosts, including distinct subdomains, are external.',
      `Reads /llms.txt, /llms-full.txt, up to 10 sitemap documents (2000 URLs), and fetches at most ${maxLinks} linked URLs.`,
      'URLs are compared ignoring www, query strings, trailing slashes, and .md/.html suffixes (so /page.md matches /page).',
    ]
    const findings: Finding[] = []
    const links = new Map<string, { url: string; source: string }>()
    const fullLinks = new Map<string, string>()
    const files: ReturnType<typeof textEvidence>[] = []
    let linksComplete = true
    for (const path of ['/llms.txt', '/llms-full.txt']) {
      const target = `${home}${path}`
      const probe = await fetcher.probe(target, 4_000_000)
      const body = probe.response?.body ?? ''
      const file = textEvidence(probe)
      files.push(file)
      if (!file.present) {
        if (file.state !== 'absent') {
          linksComplete = false
          reasons.push(
            `${path} yielded ${file.status ? `HTTP ${file.status}` : `no response (${file.error})`} (${file.state}). Its links could not be evaluated.`,
          )
        }
        continue
      }
      if (path === '/llms-full.txt') {
        // Keep full-text links out of the curated list and its status checks.
        for (const match of body.matchAll(
          /(?<!!)\[[^[\]\r\n]{0,500}\]\(([^)\s]{1,4096})\)/g,
        )) {
          try {
            const resolved = webUrl(match[1] ?? '', target)
            const key = urlKey(resolved)
            if (!fullLinks.has(key)) fullLinks.set(key, resolved)
            if (fullLinks.size > 5000) {
              fullLinks.delete(key)
              linksComplete = false
              reasons.push(
                'Only the first 5000 distinct llms-full.txt destinations were retained.',
              )
              break
            }
          } catch {
            linksComplete = false
          }
        }
        continue
      }
      const list = parseLlmsTxt(body, target)
      if (list.truncated || list.invalidLinks.length) {
        linksComplete = false
        reasons.push(
          'The llms.txt sample exceeded 5000 lines or contained unreadable list links. Review the original file.',
        )
      }
      for (const section of list.sections)
        for (const item of section.links) {
          const key = urlKey(item.url)
          if (!links.has(key))
            links.set(key, { url: item.url, source: 'llms.txt' })
        }
    }
    if (!files[0]?.present) {
      const r = report(
        'ai.llms-coverage',
        {
          origin: home,
          files,
          llmsLinks: files.every((f) => f.state === 'absent') ? 0 : null,
          coverage: null,
          sitemapUrls: null,
          sitemapUrlsLinked: null,
        },
        [
          ...reasons,
          'The comparison requires readable text at /llms.txt. The full file alone cannot replace it.',
        ],
      )
      r.coverage.status = 'unavailable'
      return r
    }
    const siteHost = hostOf(home)
    const own = [...links.values()].filter((l) => hostOf(l.url) === siteHost)
    const external = links.size - own.length
    if (external)
      reasons.push(`${external} links to other sites were not compared.`)
    const seeds = await llmsSeeds(fetcher.session, start, home, reasons)
    const comparable = seeds.complete && linksComplete && !!seeds.urls.length
    if (!comparable)
      reasons.push(
        'The comparison is incomplete. Counts cover the observed sample only. Overall coverage and section gap findings are withheld.',
      )
    const sitemapKeys = new Map(seeds.urls.map((u) => [urlKey(u), u]))
    const fullOwn = [...fullLinks.entries()].filter(
      ([, u]) => hostOf(u) === siteHost,
    )
    const fullMatched = fullOwn.filter(([key]) => sitemapKeys.has(key)).length
    const fullFile = files[1]?.present
      ? {
          llmsLinks: fullOwn.length,
          externalLinks: fullLinks.size - fullOwn.length,
          sitemapUrlsLinked:
            seeds.complete || sitemapKeys.size ? fullMatched : null,
          coverage: comparable
            ? round(ratio(fullMatched, sitemapKeys.size), 4)
            : null,
        }
      : null
    // Coverage by section.
    const sections = new Map<string, { total: number; linked: number }>()
    for (const [key, u] of sitemapKeys) {
      const s = sectionOf(u)
      const cur = sections.get(s) ?? { total: 0, linked: 0 }
      cur.total++
      if (links.has(key)) cur.linked++
      sections.set(s, cur)
    }
    const sectionRows = [...sections]
      .map(([section, v]) => ({
        section,
        sitemapUrls: v.total,
        linked: v.linked,
        share: round(ratio(v.linked, v.total), 4),
      }))
      .sort(
        (a, b) =>
          b.sitemapUrls - a.sitemapUrls || a.section.localeCompare(b.section),
      )
    for (const s of sectionRows)
      if (comparable && !s.linked && s.sitemapUrls >= minSection)
        findings.push(
          finding(
            'llms-section-missing',
            `${home}/${s.section === '(root)' ? '' : `${s.section}/`}`,
            `Section "${s.section}" has ${s.sitemapUrls} sitemap URLs and none are linked from llms.txt.`,
            'Decide whether this section matters to agents; if so, add a "## Section" with its key pages to llms.txt.',
          ),
        )
    const linkedInSitemap = [...sitemapKeys.keys()].filter((k) =>
      links.has(k),
    ).length
    // llms links not in the sitemap.
    const notInSitemap =
      seeds.complete && seeds.urls.length
        ? own.filter((l) => !sitemapKeys.has(urlKey(l.url)))
        : []
    if (!seeds.urls.length)
      reasons.push(
        seeds.complete
          ? 'The parsed sitemaps yielded no same-origin URLs.'
          : 'Sitemap retrieval was incomplete and yielded no comparable URLs.',
      )
    for (const l of notInSitemap.slice(0, 50))
      findings.push(
        finding(
          'llms-not-in-sitemap',
          l.url,
          `Linked from ${l.source} but not listed in the sitemap.`,
          'Check whether the URL is canonical and indexable; add it to the sitemap or point llms.txt at the canonical URL.',
        ),
      )
    if (notInSitemap.length > 50)
      reasons.push(
        `${notInSitemap.length} llms.txt links are not in the sitemap; findings list the first 50.`,
      )
    // Status of linked URLs.
    const checks: {
      url: string
      status: number
      redirectsTo: string
      state: ReturnType<typeof linkState>
      error: string
    }[] = []
    for (const l of own.slice(0, maxLinks)) {
      const probe = await fetcher.probe(l.url, 2_000_000)
      const redirects = probe.response?.redirects ?? []
      const state = linkState(probe.status)
      checks.push({
        url: l.url,
        status: probe.status,
        state,
        redirectsTo: redirects.length ? (probe.response?.url ?? '') : '',
        error: probe.error,
      })
      if (state === 'dead')
        findings.push(
          finding(
            'llms-dead-link',
            l.url,
            `Linked from ${l.source}; returned HTTP ${probe.status}.`,
            'Open the URL; fix the page or update or remove the link in llms.txt.',
            'error',
          ),
        )
    }
    if (own.length > maxLinks)
      reasons.push(`Checked the status of ${maxLinks} of ${own.length} links.`)
    if (checks.some((c) => c.state === 'unknown'))
      reasons.push(
        'Some links remain unverified. Check response status and access before editing the file.',
      )
    return report(
      'ai.llms-coverage',
      {
        origin: home,
        files,
        llmsLinks: own.length,
        fullFile,
        externalLinks: external,
        sitemapComplete: seeds.complete,
        linksComplete,
        sitemapUrls:
          seeds.complete || sitemapKeys.size ? sitemapKeys.size : null,
        sitemapUrlsLinked:
          seeds.complete || sitemapKeys.size ? linkedInSitemap : null,
        coverage: comparable
          ? round(ratio(linkedInSitemap, sitemapKeys.size), 4)
          : null,
        sections: sectionRows,
        sectionsWithoutCoverage: comparable
          ? sectionRows.filter((s) => !s.linked).map((s) => s.section)
          : [],
        notInSitemap: notInSitemap.slice(0, 200).map((l) => l.url),
        redirected: checks
          .filter((c) => c.redirectsTo)
          .map((c) => ({ url: c.url, to: c.redirectsTo })),
        linkChecks: checks,
      },
      reasons,
      findings,
    )
  },
})

// ---------------------------------------------------------------- answer compare
type Metrics = ReturnType<typeof compareMetrics>
function compareMetrics(raw: ParsedPage, question: string, now: Date) {
  const p = editorialPage(raw)
  const readiness = scoreCitationReadiness(p)
  const pass = (c: string) =>
    readiness.checks.find((x) => x.check === c)?.pass ?? false
  const host = hostOf(p.url)
  const scope = p.main ?? p.document.body
  const { published, modified } = datesOf(p)
  const fresh = [modified, published]
    .map((d) => parseDate(d))
    .filter((time) => Number.isFinite(time) && time <= now.getTime())
  const latest = fresh.length ? Math.max(...fresh) : Number.NaN
  const outbound = new Set(
    p.links
      .filter(
        (l) =>
          (!p.main || p.main.contains(l.element)) && hostOf(l.url) !== host,
      )
      .map((l) => hostOf(l.url)),
  )
  const internal = new Set(
    p.links.filter((l) => hostOf(l.url) === host).map((l) => l.url),
  )
  const qTerms = question ? terms(question) : []
  const content = text(scope.textContent, 400000)
  const body = new Set(terms(content))
  return {
    wordCount: content.split(/\s+/).filter(Boolean).length,
    answerFirst: pass('answer-first'),
    questionHeadings: p.headings.filter(
      (h) => h.level >= 2 && QUESTION.test(h.text),
    ).length,
    schemaTypes: [...new Set(p.jsonLd.flatMap((n) => n.types))].sort(),
    freshness: Number.isFinite(latest)
      ? new Date(latest).toISOString().slice(0, 10)
      : '',
    ageDays: Number.isFinite(latest)
      ? Math.max(0, Math.floor((now.getTime() - latest) / 86_400_000))
      : null,
    author: authorOf(p),
    citations: outbound.size,
    lists: scope?.querySelectorAll('ul,ol').length ?? 0,
    tables: scope?.querySelectorAll('table').length ?? 0,
    internalLinks: internal.size,
    questionTermCoverage: qTerms.length
      ? round(ratio(qTerms.filter((t) => body.has(t)).length, qTerms.length), 2)
      : null,
    citationReadiness: readiness.score,
  }
}
const answerCompare = define({
  id: 'ai.answer-compare',
  category: 'ai',
  requires: ['web'],
  description:
    'Head-to-head answer-engine comparison of your page against up to 3 competitor pages for one question: word count, answer-first opening, question headings, schema types, freshness, author, outbound citations, lists and tables, internal links and citation-readiness score, as a side-by-side matrix with the gaps where competitors pass and you do not.',
  schema: z.strictObject({
    url: url.describe('Your page'),
    competitors: z
      .array(url)
      .min(1)
      .max(3)
      .describe('Competitor pages (max 3)'),
    question: z
      .string()
      .max(300)
      .optional()
      .describe('The topic or question the pages compete on'),
  }),
  run: async (input, ctx) => {
    const reasons: string[] = []
    const notes = [
      FETCHED_HTML_ONLY,
      NO_VISIBILITY_CLAIM,
      'Fetches at most 4 pages (yours plus 3 competitors) plus their robots.txt. Competitor pages disallowed for GWG-SEO in robots.txt are skipped.',
      'Question coverage uses unique whole terms inside the selected raw content, excluding navigation and footer links. The readiness score overlaps individual checks. Do not add gaps as independent impact estimates.',
      'Gaps use yes/no rules (answer-first, question headings, any JSON-LD, dated within 365 days, author, outbound links, lists or tables) plus a citation-readiness score 15+ points behind the best competitor and fewer than half the median competitor word count.',
    ]
    const now = ctx.now ?? new Date()
    const question = input.question ?? ''
    const fetcher = new AiFetcher({
      ...ctx.network,
      maxRequests: ctx.network?.maxRequests ?? 30,
    })
    const mine = webUrl(input.url)
    const theirs = input.competitors.map((u) => webUrl(u))
    const { pages, failures } = await loadPages(
      fetcher,
      [mine, ...theirs],
      reasons,
      true,
    )
    const rows = pages.map((p, i) => ({
      url: p.url,
      role:
        i === 0 && failures.every((f) => f.url !== mine) ? 'you' : 'competitor',
      metrics: compareMetrics(p, question, now),
    }))
    const you = rows.find((r) => r.role === 'you')
    const rivals = rows.filter((r) => r.role === 'competitor')
    const findings: Finding[] = []
    const gaps: {
      metric: string
      you: unknown
      competitorsPassing: string[]
    }[] = []
    if (you && rivals.length) {
      for (const [metric, label, rule] of answerRules) {
        if (rule(you.metrics) !== false) continue
        const passing = rivals.filter((r) => rule(r.metrics)).map((r) => r.url)
        if (!passing.length) continue
        const value =
          metric === 'listsOrTables'
            ? you.metrics.lists + you.metrics.tables
            : you.metrics[metric as keyof Metrics]
        gaps.push({ metric, you: value, competitorsPassing: passing })
        findings.push(
          finding(
            'answer-gap',
            you.url,
            `Your page lacks ${label}; ${passing.length} of ${rivals.length} competitors have it (${passing.map(hostOf).join(', ')}).`,
            `Open the competitor pages and compare how they handle ${label}, then decide whether your page should too.`,
          ),
        )
      }
      const best = rivals.reduce(
        (m, r) => Math.max(m, r.metrics.citationReadiness),
        0,
      )
      if (best - you.metrics.citationReadiness >= 15) {
        const leaders = rivals
          .filter(
            (r) =>
              r.metrics.citationReadiness - you.metrics.citationReadiness >= 15,
          )
          .map((r) => r.url)
        gaps.push({
          metric: 'citationReadiness',
          you: you.metrics.citationReadiness,
          competitorsPassing: leaders,
        })
        findings.push(
          finding(
            'answer-gap',
            you.url,
            `Citation readiness ${you.metrics.citationReadiness}/100 vs best competitor ${best}/100.`,
            'Run the citation readiness report on your page for the specific fixes.',
          ),
        )
      }
      const counts = rivals
        .map((r) => r.metrics.wordCount)
        .sort((a, b) => a - b)
      const median =
        counts.length % 2
          ? (counts[(counts.length - 1) / 2] ?? 0)
          : ((counts[counts.length / 2 - 1] ?? 0) +
              (counts[counts.length / 2] ?? 0)) /
            2
      if (you.metrics.wordCount < median / 2) {
        gaps.push({
          metric: 'wordCount',
          you: you.metrics.wordCount,
          competitorsPassing: rivals
            .filter((r) => you.metrics.wordCount < r.metrics.wordCount / 2)
            .map((r) => r.url),
        })
        findings.push(
          finding(
            'answer-gap',
            you.url,
            `Your page has ${you.metrics.wordCount} words; the median competitor has ${median}.`,
            'Check whether competitors cover sub-questions your page skips; length alone is not the goal.',
          ),
        )
      }
    }
    if (!you)
      reasons.push('Your page could not be fetched, so no gaps were computed.')
    else if (!rivals.length)
      reasons.push(
        'No competitor page could be fetched, so no gaps were computed.',
      )
    const metricNames = [
      'wordCount',
      'answerFirst',
      'questionHeadings',
      'schemaTypes',
      'freshness',
      'ageDays',
      'author',
      'citations',
      'lists',
      'tables',
      'internalLinks',
      ...(question ? ['questionTermCoverage'] : []),
      'citationReadiness',
    ] as const
    const matrix = metricNames.map((metric) => ({
      metric,
      values: Object.fromEntries(
        rows.map((r) => [r.url, r.metrics[metric as keyof Metrics]]),
      ),
    }))
    const result = report(
      'ai.answer-compare',
      { question, pages: rows, matrix, gaps, failures },
      reasons,
      findings,
      notes,
    )
    if (!you) result.coverage.status = 'unavailable'
    return result
  },
})

export const reports = [
  bingCitations,
  schemaMatch,
  citationReadiness,
  llmsCoverage,
  answerCompare,
]
