import { z } from 'zod'
import { crawlCore, inspectSitemap, SitemapHttpError } from '../crawl.js'
import type { Page } from '../html.js'
import {
  coverageGaps,
  type Finding,
  GwgError,
  report,
  webUrl,
} from '../model.js'
import { googleNoindex } from '../robots-directives.js'
import { define, type RunContext } from './shared.js'
import { crawlerRules } from './technical-site.js'

/*
 * One-URL SEO audit with a score. It crawls a small sample of pages from the
 * start URL, reads robots.txt and the sitemap, and turns what it finds into a
 * fixed list of checks, each worth a fixed number of points. The scoring is a
 * pure function (scoreSeoAudit) so the same rubric runs anywhere.
 */

export type AuditStatus = 'pass' | 'warn' | 'fail' | 'skip'
export type AuditCheck = {
  id: string
  area: 'indexing' | 'on-page' | 'technical' | 'structured-data' | 'ai-access'
  title: string
  status: AuditStatus
  points: number
  max: number
  evidence: string
  fix: string
  /** Exact observed exceptions, even if a ratio-based check passes overall. */
  affectedUrls?: string[]
}
export type SeoAuditInput = {
  start: string
  pages: Page[]
  robotsFound: boolean
  sitemap: {
    url: string | null
    urls: number
    error?: string | null
    unknown?: boolean
    retained?: number
    kind?: string
    invalid?: boolean
  }
  crawlers: { agent: string; purpose: string; allowed: boolean }[]
  /** False when robots.txt could not be evaluated: access checks are skipped. */
  robotsChecked?: boolean
}

const AREAS: Record<AuditCheck['area'], string> = {
  indexing: 'Indexing',
  'on-page': 'On-page',
  technical: 'Technical',
  'structured-data': 'Structured data',
  'ai-access': 'AI and search crawler access',
}

const limited = (page: Page, prefix: string) =>
  page.truncated.some((reason) => reason.startsWith(prefix))
const indexable = (p: Page) => {
  if (p.status !== 200 || googleNoindex(p.robots)) return false
  if (limited(p, 'meta[name="robots"') || limited(p, 'Robots directive'))
    return null
  return true
}
const share = (n: number, d: number) => (d ? n / d : 0)
const list = (urls: string[], max = 3) =>
  urls.slice(0, max).join(', ') +
  (urls.length > max ? ` and ${urls.length - max} more` : '')

/** Score a crawled sample against GWG's fixed SEO audit rubric. */
export function scoreSeoAudit(input: SeoAuditInput) {
  const checks: AuditCheck[] = []
  const home = input.pages.find(
    (p) => p.url === input.start || p.redirects[0]?.url === input.start,
  )
  const ok = input.pages.filter((p) => p.status === 200)
  const add = (
    id: string,
    area: AuditCheck['area'],
    title: string,
    max: number,
    status: AuditStatus,
    evidence: string,
    fix: string,
    affected?: Page[],
  ) =>
    checks.push({
      ...(affected ? { affectedUrls: affected.map((p) => p.url) } : {}),
      id,
      area,
      title,
      max,
      status,
      points:
        status === 'pass'
          ? max
          : status === 'warn'
            ? Math.floor(max / 2)
            : status === 'skip'
              ? 0
              : 0,
      evidence,
      fix,
    })
  // Ratio-based checks: pass at >= 90% of pages, warn at >= 60%.
  const graded = (
    id: string,
    area: AuditCheck['area'],
    title: string,
    max: number,
    bad: Page[],
    of: Page[],
    what: string,
    fix: string,
  ) => {
    if (!of.length)
      return add(id, area, title, max, 'skip', 'No pages to check.', fix)
    const good = 1 - share(bad.length, of.length)
    add(
      id,
      area,
      title,
      max,
      good >= 0.9 ? 'pass' : good >= 0.6 ? 'warn' : 'fail',
      bad.length
        ? `${bad.length} of ${of.length} pages ${what}: ${list(bad.map((p) => p.url))}.`
        : `All ${of.length} pages checked pass.`,
      fix,
      bad,
    )
  }

  // Indexing
  if (!home)
    add(
      'start-reachable',
      'indexing',
      'Start page loads',
      10,
      'fail',
      'The start page could not be fetched.',
      'Open the URL in a browser and check server, CDN and firewall logs for the failure.',
    )
  else
    add(
      'start-reachable',
      'indexing',
      'Start page loads',
      10,
      home.status === 200 ? 'pass' : 'fail',
      `HTTP ${home.status}${home.redirects.length ? ` after ${home.redirects.length} redirect${home.redirects.length > 1 ? 's' : ''}` : ''}.`,
      'The page people and crawlers land on must return HTTP 200.',
    )
  if (home?.status === 200)
    add(
      'start-indexable',
      'indexing',
      'Start page permits indexing in the inspected directives',
      8,
      indexable(home) === null ? 'skip' : indexable(home) ? 'pass' : 'fail',
      indexable(home) === null
        ? 'Robots meta tags were truncated. Check every directive in the response.'
        : indexable(home)
          ? 'No noindex directive in meta robots or X-Robots-Tag.'
          : `Indexing directive found: ${home.robots.join('; ')}.`,
      'Remove noindex from pages that should appear in search.',
    )
  graded(
    'canonical',
    'indexing',
    'Canonical tags point to the page itself',
    6,
    ok.filter((p) => p.canonicals.length !== 1 || p.canonicals[0] !== p.url),
    ok,
    'have no canonical, several canonicals, or a canonical to another URL',
    'Give each indexable page one self-referencing canonical; point duplicates at the version you want indexed.',
  )
  add(
    'sitemap',
    'indexing',
    'XML sitemap is readable',
    6,
    input.sitemap.unknown
      ? 'skip'
      : input.sitemap.url && !input.sitemap.error && input.sitemap.urls > 0
        ? input.sitemap.invalid
          ? 'warn'
          : 'pass'
        : input.sitemap.url && !input.sitemap.error
          ? 'warn'
          : 'fail',
    input.sitemap.url && !input.sitemap.error
      ? `${input.sitemap.url} lists ${input.sitemap.urls} entries.${input.sitemap.kind === 'sitemapindex' ? ' These are child maps, not page counts.' : ''}${input.sitemap.invalid ? ' Invalid locations were omitted. Review the XML.' : ''}`
      : input.sitemap.error
        ? `Sitemap could not be read: ${input.sitemap.error}`
        : 'No sitemap declared in robots.txt and none at /sitemap.xml.',
    'Publish an XML sitemap of canonical, indexable URLs and declare it with a Sitemap: line in robots.txt.',
  )

  // On-page
  graded(
    'titles',
    'on-page',
    'Titles are present and a usable length',
    8,
    ok.filter((p) => p.title.length < 15 || p.title.length > 65),
    ok,
    'have a missing, very short (under 15 characters) or long (over 65 characters) title',
    'Write a unique title per page that leads with what the page is about; around 30 to 60 characters usually shows in full.',
  )
  const titles = new Map<string, string[]>()
  for (const p of ok)
    if (p.title) titles.set(p.title, [...(titles.get(p.title) ?? []), p.url])
  const dupTitles = ok.filter((p) => (titles.get(p.title)?.length ?? 0) > 1)
  graded(
    'unique-titles',
    'on-page',
    'Titles are unique',
    5,
    dupTitles,
    ok,
    'share a title with another page',
    'Give every page its own title so search engines and answer engines can tell them apart.',
  )
  graded(
    'descriptions',
    'on-page',
    'Meta descriptions are present',
    5,
    ok.filter((p) => p.description.length < 50 || p.description.length > 170),
    ok,
    'have a missing, very short or overlong meta description',
    'Write a 120 to 160 character description per key page that says what the reader gets.',
  )
  graded(
    'h1',
    'on-page',
    'Each page has one H1',
    5,
    ok.filter((p) => p.headings.length !== 1),
    ok,
    'have no H1 or more than one',
    'Use one H1 that names the page topic; use H2 and H3 for sections.',
  )
  graded(
    'thin',
    'on-page',
    'Pages have enough text to answer something',
    5,
    ok.filter((p) => p.wordCount < 150),
    ok,
    'have fewer than 150 words of text in the HTML',
    'Check whether the text is loaded by JavaScript (crawlers that do not render miss it) or whether the page needs real content.',
  )
  const images = ok.reduce((n, p) => n + p.images.total, 0)
  const noAlt = ok.reduce((n, p) => n + p.images.missingAlt, 0)
  add(
    'image-alt',
    'on-page',
    'Images have alt attributes',
    3,
    !images
      ? 'skip'
      : share(noAlt, images) <= 0.1
        ? 'pass'
        : share(noAlt, images) <= 0.4
          ? 'warn'
          : 'fail',
    images
      ? `${noAlt} of ${images} images have no alt attribute.`
      : 'No images found.',
    'Add alt text to meaningful images and an empty alt to decorative ones.',
    ok.filter((p) => p.images.missingAlt > 0),
  )
  graded(
    'lang',
    'on-page',
    'Language is declared',
    2,
    ok.filter((p) => !p.language),
    ok,
    'have no lang attribute on the html element',
    'Set <html lang="en"> (or your language) in the page template.',
  )

  // Technical
  const errors = input.pages.filter((p) => p.status !== 200)
  add(
    'status',
    'technical',
    'Crawled pages return HTTP 200',
    8,
    !input.pages.length
      ? 'skip'
      : !errors.length
        ? 'pass'
        : share(errors.length, input.pages.length) <= 0.1
          ? 'warn'
          : 'fail',
    !input.pages.length
      ? 'No page response to inspect.'
      : errors.length
        ? `${errors.length} sampled pages did not return HTTP 200: ${list(errors.map((p) => `${p.url} (${p.status})`))}.`
        : `All ${input.pages.length} crawled pages load.`,
    'Check the response and correct links that lead to error pages.',
    errors,
  )
  const chained = input.pages.filter((p) => p.redirects.length > 1)
  add(
    'redirects',
    'technical',
    'No redirect chains',
    4,
    !input.pages.length ? 'skip' : chained.length ? 'warn' : 'pass',
    !input.pages.length
      ? 'No redirect path was observed.'
      : chained.length
        ? `${chained.length} pages are reached through 2 or more redirects: ${list(chained.map((p) => p.url))}.`
        : 'No page was reached through more than one redirect.',
    'Link straight to the final URL and collapse chains into a single 301.',
    chained,
  )
  add(
    'https',
    'technical',
    'Served over HTTPS',
    5,
    !home ? 'skip' : home.url.startsWith('https://') ? 'pass' : 'fail',
    !home
      ? 'No final response was available to check the scheme.'
      : home.url.startsWith('https://')
        ? 'The start page responded over HTTPS.'
        : 'The start page responded over plain HTTP.',
    'Serve every page over HTTPS and 301 HTTP to HTTPS.',
  )
  const heavy = ok.filter((p) => p.bytes > 1_500_000)
  graded(
    'html-size',
    'technical',
    'HTML is a reasonable size',
    3,
    heavy,
    ok,
    'send more than 1.5 MB of HTML',
    'Large HTML usually means inlined data or scripts; move them out so the page text loads first.',
  )

  // Structured data
  if (home?.status === 200) {
    const t = home.structuredData.types
    const identityIncomplete =
      limited(home, 'script[type="application/ld+json"]') ||
      limited(home, 'Structured data')
    add(
      'schema-home',
      'structured-data',
      'Homepage identifies the organization',
      5,
      t.some((x) => /^(Organization|Corporation|LocalBusiness|Person)$/.test(x))
        ? 'pass'
        : identityIncomplete
          ? 'skip'
          : home.structuredData.blocks
            ? 'warn'
            : 'fail',
      home.structuredData.blocks
        ? `JSON-LD types on the start page: ${t.join(', ') || 'none recognised'}.${identityIncomplete ? ' Some structured data was omitted.' : ''}`
        : 'No JSON-LD on the start page.',
      'Add Organization (or Person) and WebSite JSON-LD with name, url, logo and sameAs profiles that match the visible page.',
    )
  }
  const blocks = ok.reduce((sum, p) => sum + p.structuredData.blocks, 0)
  const omittedBlocks = ok.some((p) =>
    limited(p, 'script[type="application/ld+json"]'),
  )
  const invalid = ok.filter((p) => p.structuredData.invalidBlocks > 0)
  add(
    'schema-valid',
    'structured-data',
    'Structured data parses',
    4,
    invalid.length ? 'fail' : !blocks || omittedBlocks ? 'skip' : 'pass',
    invalid.length
      ? `${invalid.length} pages have JSON-LD that is not valid JSON: ${list(invalid.map((p) => p.url))}.`
      : !blocks
        ? 'No JSON-LD blocks were available to parse.'
        : omittedBlocks
          ? 'Some JSON-LD blocks exceeded the inspection limit.'
          : `All ${blocks} inspected JSON-LD blocks parsed as JSON.`,
    'Fix the JSON syntax and retest the affected pages.',
    invalid,
  )
  graded(
    'schema-coverage',
    'structured-data',
    'Pages carry structured data',
    3,
    ok.filter((p) => !p.structuredData.blocks),
    ok,
    'have no JSON-LD',
    'Add the schema type that matches each page (Article, Product, SoftwareApplication, FAQPage only where the FAQ is visible; it no longer earns a Google rich result).',
  )

  // Crawler access
  for (const [id, title, max] of [
    ['search-crawlers', 'Search crawlers are allowed', 10],
    ['answer-crawlers', 'AI search and assistant fetchers are allowed', 5],
  ] as const) {
    const agents = input.crawlers.filter((c) =>
      id === 'search-crawlers'
        ? c.purpose === 'search'
        : c.purpose === 'ai-search' || c.purpose === 'ai-user',
    )
    const unavailable = input.robotsChecked === false || !agents.length
    const blocked = agents.filter((c) => !c.allowed)
    add(
      id,
      'ai-access',
      title,
      max,
      unavailable
        ? 'skip'
        : blocked.length
          ? id === 'search-crawlers'
            ? 'fail'
            : 'warn'
          : 'pass',
      unavailable
        ? 'No usable policy evaluation for this crawler group.'
        : blocked.length
          ? `robots.txt blocks ${blocked.map((c) => c.agent).join(', ')} from the start page.`
          : input.robotsFound
            ? `No rule blocked ${agents.map((c) => c.agent).join(', ')} on the tested path.`
            : 'No robots.txt rules were available. The evaluator assumes no restrictions.',
      unavailable
        ? 'Check the robots.txt response for this origin and retry.'
        : 'Check the intended policy for this path. Verify actual fetches, indexing and citations separately.',
    )
  }

  const max = checks.reduce((n, c) => n + (c.status === 'skip' ? 0 : c.max), 0)
  const got = checks.reduce((n, c) => n + c.points, 0)
  const score =
    home?.status !== 200 ? null : max ? Math.round((got / max) * 100) : 0
  const areas = Object.entries(AREAS).map(([id, name]) => {
    const own = checks.filter((c) => c.area === id && c.status !== 'skip')
    const m = own.reduce((n, c) => n + c.max, 0)
    const g = own.reduce((n, c) => n + c.points, 0)
    return {
      id,
      name,
      score: m ? Math.round((g / m) * 100) : null,
      passed: own.filter((c) => c.status === 'pass').length,
      checks: own.length,
    }
  })
  const findings: Finding[] = checks
    .filter((c) => c.status === 'fail' || c.status === 'warn')
    .sort((a, b) => b.max - b.points - (a.max - a.points))
    .map((c) => ({
      code: `audit-${c.id}`,
      severity: c.status === 'fail' ? 'error' : 'review',
      url: input.start,
      observation: `${c.title}: ${c.evidence}`,
      verify: c.fix,
    }))
  return {
    score,
    points: {
      earned: got,
      possible: max,
      skipped: checks.filter((c) => c.status === 'skip').length,
    },
    areas,
    checks,
    topFixes: findings.slice(0, 3).map((f) => f.verify),
    findings,
  }
}

export async function seoAudit(
  input: { url: string; maxPages?: number },
  ctx: RunContext,
) {
  const start = webUrl(input.url)
  const maxPages = input.maxPages ?? 10
  const reasons = [
    `Checked a sample of up to ${maxPages} pages reached from the start URL, not the whole site.`,
  ]
  const notes = [
    'Scoring uses a fixed weight per check. The score measures technical and on-page hygiene. It cannot predict rankings.',
  ]
  const crawl = await crawlCore({
    ...ctx.network,
    url: start,
    maxPages,
    maxDepth: 2,
  })
  const { pages, attempted, failures } = crawl.result.data
  reasons.push(...coverageGaps(crawl.result.coverage))
  notes.push(...(crawl.result.coverage.notes ?? []))
  const startUrl = pages[0]?.url ?? start
  let crawlers: SeoAuditInput['crawlers'] = []
  let robotsFound = false
  let robotsChecked = false
  let declared: string[] = []
  try {
    const rules = await crawlerRules({ url: startUrl, paths: [startUrl] }, ctx)
    robotsFound = rules.data.robotsStatus === 200
    robotsChecked =
      robotsFound ||
      rules.data.robotsStatus === 404 ||
      rules.data.robotsStatus === 410
    if (!robotsChecked)
      reasons.push(
        'The robots response did not establish the published policy. Access checks were skipped.',
      )
    reasons.push(...coverageGaps(rules.coverage))
    notes.push(...(rules.coverage.notes ?? []))
    declared = rules.data.sitemaps
    crawlers = rules.data.crawlers.map((c) => ({
      agent: c.agent,
      purpose: c.purpose,
      allowed: c.paths.every((p) => p.allowed),
    }))
  } catch (e) {
    reasons.push(
      `robots.txt could not be evaluated (${e instanceof Error ? e.message : 'error'}); crawler access checks were skipped.`,
    )
  }
  const sitemapUrl = declared[0] ?? `${new URL(startUrl).origin}/sitemap.xml`
  const sitemap: SeoAuditInput['sitemap'] = { url: sitemapUrl, urls: 0 }
  try {
    const s = await inspectSitemap({
      ...ctx.network,
      url: sitemapUrl,
      maxUrls: 5000,
    })
    sitemap.urls = s.data.total
    sitemap.retained = s.data.entries.length
    sitemap.kind = s.data.type
    sitemap.invalid = s.data.invalidLocations > 0
    if (sitemap.invalid || sitemap.retained < sitemap.urls)
      reasons.push(...coverageGaps(s.coverage))
    notes.push(...(s.coverage.notes ?? []))
  } catch (e) {
    const absent =
      e instanceof SitemapHttpError && [404, 410].includes(e.status)
    const invalid =
      e instanceof GwgError &&
      ['SITEMAP_FORMAT', 'XML_INVALID', 'XML_DOCTYPE'].includes(e.code)
    sitemap.unknown =
      !invalid && (!absent || (!declared.length && !robotsChecked))
    sitemap.error =
      e instanceof SitemapHttpError
        ? e.message
        : e instanceof GwgError
          ? e.code
          : 'unreadable'
    if (sitemap.unknown)
      reasons.push(
        'Sitemap availability could not be established. Retry the request before inferring a missing file.',
      )
    if (absent && !declared.length && robotsChecked) sitemap.url = null
  }
  const a = scoreSeoAudit({
    start: startUrl,
    pages,
    robotsFound,
    sitemap,
    crawlers,
    robotsChecked,
  })
  const r = report(
    'site.seo-audit',
    {
      url: startUrl,
      score: a.score,
      points: a.points,
      sample: {
        attempted,
        returned: pages.length,
        usable: pages.filter((p) => p.status === 200).length,
        failures: failures.length,
        truncated: pages.filter((p) => p.truncated.length).length,
        limit: maxPages,
      },
      failures: failures.map(({ url, code }) => ({ url, code })),
      areas: a.areas,
      checks: a.checks,
      topFixes: a.topFixes,
      pages: pages.map((p) => ({
        url: p.url,
        status: p.status,
        truncated: p.truncated,
        title: p.title,
        titleLength: p.title.length,
        descriptionLength: p.description.length,
        h1: p.headings.length,
        words: p.wordCount,
        images: p.images.total,
        schemaBlocks: p.structuredData.blocks,
        canonical: p.canonicals[0] ?? null,
        indexable: indexable(p),
        schemaTypes: p.structuredData.types,
      })),
      sitemap,
    },
    reasons,
    a.findings,
    notes,
  )
  if (a.score === null) {
    r.coverage.status = 'unavailable'
    r.coverage.reasons.push(
      'The start page did not return inspectable HTTP 200 HTML. No overall score was calculated.',
    )
  }
  return r
}

export const reports = [
  define({
    id: 'site.seo-audit',
    category: 'site',
    requires: ['web'],
    description:
      'A scored SEO audit of a site from one URL: crawls a small sample of pages and checks indexing, titles and descriptions, headings, thin pages, status codes, redirects, structured data, the sitemap, and search and AI crawler access, with a 0 to 100 score, a score per area, and the fixes worth the most points.',
    schema: z.strictObject({
      url: z.string().url().max(4096),
      maxPages: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Pages to crawl from the start URL (default 10)'),
    }),
    run: seoAudit,
  }),
]
