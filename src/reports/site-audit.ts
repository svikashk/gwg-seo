import { z } from 'zod'
import { crawlCore, inspectSitemap } from '../crawl.js'
import type { Page } from '../html.js'
import { type Finding, report, webUrl } from '../model.js'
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
}
export type SeoAuditInput = {
  start: string
  pages: Page[]
  robotsFound: boolean
  sitemap: { url: string | null; urls: number; error?: string | null }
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

const indexable = (p: Page) => p.status === 200 && !googleNoindex(p.robots)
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
  ) =>
    checks.push({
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
      'Start page can be indexed',
      8,
      indexable(home) ? 'pass' : 'fail',
      indexable(home)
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
    input.sitemap.url && !input.sitemap.error && input.sitemap.urls > 0
      ? 'pass'
      : input.sitemap.url && !input.sitemap.error
        ? 'warn'
        : 'fail',
    input.sitemap.url && !input.sitemap.error
      ? `${input.sitemap.url} lists ${input.sitemap.urls} entries.`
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
  const errors = input.pages.filter((p) => p.status >= 400)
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
    errors.length
      ? `${errors.length} linked pages return an error: ${list(errors.map((p) => `${p.url} (${p.status})`))}.`
      : `All ${input.pages.length} crawled pages load.`,
    'Fix or redirect internal links that lead to error pages.',
  )
  const chained = input.pages.filter((p) => p.redirects.length > 1)
  add(
    'redirects',
    'technical',
    'No redirect chains',
    4,
    chained.length ? 'warn' : 'pass',
    chained.length
      ? `${chained.length} pages are reached through 2 or more redirects: ${list(chained.map((p) => p.url))}.`
      : 'No page was reached through more than one redirect.',
    'Link straight to the final URL and collapse chains into a single 301.',
  )
  add(
    'https',
    'technical',
    'Served over HTTPS',
    5,
    input.start.startsWith('https://') ? 'pass' : 'fail',
    input.start.startsWith('https://')
      ? 'The site resolves to HTTPS.'
      : 'The site is served over plain HTTP.',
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
    add(
      'schema-home',
      'structured-data',
      'Homepage identifies the organization',
      5,
      t.some((x) => /^(Organization|Corporation|LocalBusiness|Person)$/.test(x))
        ? 'pass'
        : home.structuredData.blocks
          ? 'warn'
          : 'fail',
      home.structuredData.blocks
        ? `JSON-LD types on the start page: ${t.join(', ') || 'none recognised'}.`
        : 'No JSON-LD on the start page.',
      'Add Organization (or Person) and WebSite JSON-LD with name, url, logo and sameAs profiles that match the visible page.',
    )
  }
  const invalid = ok.filter((p) => p.structuredData.invalidBlocks > 0)
  add(
    'schema-valid',
    'structured-data',
    'Structured data parses',
    4,
    invalid.length ? 'fail' : 'pass',
    invalid.length
      ? `${invalid.length} pages have JSON-LD that is not valid JSON: ${list(invalid.map((p) => p.url))}.`
      : 'Every JSON-LD block found parses as JSON.',
    'Fix the JSON syntax; invalid blocks are ignored by search engines.',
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
  const blocked = (purpose: string) =>
    input.crawlers.filter((c) => c.purpose === purpose && !c.allowed)
  if (input.robotsChecked === false) {
    for (const [id, title, max] of [
      ['search-crawlers', 'Search crawlers are allowed', 10],
      ['answer-crawlers', 'AI search and assistant fetchers are allowed', 5],
    ] as const)
      add(
        id,
        'ai-access',
        title,
        max,
        'skip',
        'robots.txt could not be evaluated.',
        'Open /robots.txt in a browser; it should return HTTP 200 or 404, not a server error.',
      )
  } else {
    const search = blocked('search')
    add(
      'search-crawlers',
      'ai-access',
      'Search crawlers are allowed',
      10,
      search.length ? 'fail' : 'pass',
      search.length
        ? `robots.txt blocks ${search.map((c) => c.agent).join(', ')} from the start page.`
        : input.robotsFound
          ? 'Googlebot, Bingbot and Applebot may fetch the start page.'
          : 'No rules available. The evaluator assumes no crawl restrictions.',
      'Check the intended policy before changing any rule that matches this path.',
    )
    const answer = [...blocked('ai-search'), ...blocked('ai-user')]
    add(
      'answer-crawlers',
      'ai-access',
      'AI search and assistant fetchers are allowed',
      5,
      answer.length ? 'warn' : 'pass',
      answer.length
        ? `robots.txt blocks ${answer.map((c) => c.agent).join(', ')}, which fetch pages for ChatGPT, Claude, Perplexity or Amazon answers.`
        : 'The evaluator found no rule blocking the tested assistant fetchers on this path.',
      'Check the rule against the intended policy. A disallow rule alone cannot establish whether an assistant mentions or cites this page.',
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
    'Fetched HTML only; JavaScript was not executed, which is also how most AI crawlers read pages.',
    'Scoring uses GWG’s fixed rubric (each check has a fixed weight); it measures technical and on-page hygiene, not rankings.',
  ]
  const crawl = await crawlCore({
    ...ctx.network,
    url: start,
    maxPages,
    maxDepth: 2,
  })
  const pages = (crawl.result.data as { pages: Page[] }).pages
  reasons.push(...crawl.result.coverage.reasons)
  const startUrl = pages[0]?.url ?? start
  let crawlers: SeoAuditInput['crawlers'] = []
  let robotsFound = false
  let declared: string[] = []
  try {
    const rules = await crawlerRules({ url: startUrl, paths: [startUrl] }, ctx)
    robotsFound = !rules.coverage.reasons.some((r) => /No robots\.txt/.test(r))
    reasons.push(...rules.coverage.reasons)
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
    sitemap.urls = (s.data as { total: number }).total
  } catch (e) {
    if (!declared.length) sitemap.url = null
    else sitemap.error = e instanceof Error ? e.message : 'unreadable'
  }
  const a = scoreSeoAudit({
    start: startUrl,
    pages,
    robotsFound,
    sitemap,
    crawlers,
    robotsChecked: crawlers.length > 0,
  })
  const r = report(
    'site.seo-audit',
    {
      url: startUrl,
      score: a.score,
      areas: a.areas,
      checks: a.checks,
      topFixes: a.topFixes,
      pages: pages.map((p) => ({
        url: p.url,
        status: p.status,
        title: p.title,
        titleLength: p.title.length,
        descriptionLength: p.description.length,
        h1: p.headings.length,
        words: p.wordCount,
        canonical: p.canonicals[0] ?? null,
        indexable: indexable(p),
        schemaTypes: p.structuredData.types,
      })),
      sitemap,
    },
    reasons,
    a.findings,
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
