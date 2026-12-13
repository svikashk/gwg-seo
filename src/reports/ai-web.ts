import { z } from 'zod'
import { parseSitemap } from '../crawl.js'
import { searchConsole } from '../google.js'
import {
  coverageGaps,
  type Finding,
  failure,
  GwgError,
  integer,
  report,
  webUrl,
} from '../model.js'
import {
  AiFetcher,
  authorOf,
  collectPages,
  datesOf,
  editorialPage,
  FETCHED_HTML_ONLY,
  hostOf,
  isHtml,
  linkState,
  llmsSeeds,
  NO_VISIBILITY_CLAIM,
  type ParsedPage,
  pageLinks,
  parsePage,
  QUESTION,
  text,
  textEvidence,
  unknownPolicy,
} from './ai-html.js'
import { define, resolveWindow, round, site, url, window } from './shared.js'

import { CRAWLERS } from './technical-site.js'

/** Share the token list with site.bot-access. */
export const AI_CRAWLERS = CRAWLERS.filter(([, purpose]) =>
  purpose.startsWith('ai-'),
).map(([agent]) => agent)

type Check = {
  check: string
  status: 'pass' | 'review' | 'unknown'
  detail: string
}
function finder(findings: Finding[]) {
  return (
    code: string,
    url: string,
    observation: string,
    verify: string,
    severity: Finding['severity'] = 'review',
  ) => findings.push({ code, severity, url, observation, verify })
}
function inspectFile(
  file: ReturnType<typeof textEvidence>,
  reasons: string[],
  add: ReturnType<typeof finder>,
) {
  const { state, status, url, error } = file
  const path = new URL(url).pathname
  const detail = status ? `HTTP ${status} (${state})` : `No response (${error})`
  if (state === 'unknown')
    reasons.push(
      `${path} could not be verified. ${detail}. Check access and the response content type.`,
    )
  if (path === '/llms.txt') {
    if (state === 'absent')
      add(
        'llms-txt-absent',
        url,
        `/llms.txt returned HTTP ${status}.`,
        'The file is optional. Run ai.llms-txt-draft if you want to curate one.',
      )
    if (state === 'html')
      add(
        'llms-txt-html',
        url,
        '/llms.txt returned HTTP 200 with HTML markup or an HTML content type.',
        'Check for a catch-all route. Serve the intended file as plain text or Markdown.',
      )
    if (state === 'empty')
      add(
        'llms-txt-empty',
        url,
        '/llms.txt returned HTTP 200 with no non-whitespace content.',
        'Inspect the published file and the build step that writes it.',
      )
  }
  return detail
}
const origin = (u: string) => new URL(u).origin

function headingSkips(page: ParsedPage) {
  let skips = 0,
    prev = 0
  for (const h of page.headings) {
    if (prev && h.level > prev + 1) skips++
    prev = h.level
  }
  return skips
}
function markdownVariant(pageUrl: string) {
  const u = new URL(pageUrl)
  u.search = ''
  u.pathname =
    u.pathname === '/' || u.pathname.endsWith('/')
      ? `${u.pathname}index.md`
      : `${u.pathname}.md`
  return u.href
}

// ---------------------------------------------------------------- crawlability
const agentReadiness = define({
  id: 'ai.crawlability',
  category: 'ai',
  requires: ['web'],
  description:
    'Check whether AI crawlers and agents can read a site: robots rules per AI crawler, llms.txt, sitemaps, content present in raw HTML, structured data, markdown alternates, heading structure, and response times for the homepage plus up to 5 pages.',
  schema: z.strictObject({
    url,
    maxPages: z.number().int().min(0).max(5).optional(),
    urls: z.array(url).max(5).optional(),
  }),
  run: async (input, ctx) => {
    const start = webUrl(input.url),
      home = origin(start)
    const fetcher = new AiFetcher(ctx.network)
    const reasons = [FETCHED_HTML_ONLY, NO_VISIBILITY_CLAIM]
    const findings: Finding[] = [],
      add = finder(findings),
      checks: Check[] = []
    // robots
    const crawlers: { userAgent: string; homepageAllowed: boolean | null }[] =
      []
    let declaredSitemaps: string[] = []
    let allowedAt: (url: string, agent: string) => boolean | null = () => null
    try {
      const policy = await fetcher.session.policy(start)
      reasons.push(...fetcher.session.policyNotes)
      declaredSitemaps = policy.getSitemaps().slice(0, 20)
      if (!unknownPolicy(fetcher.session))
        allowedAt = (url, agent) =>
          origin(url) === home ? (policy.isAllowed(url, agent) ?? null) : null
      for (const ua of AI_CRAWLERS) {
        const allowed = allowedAt(start, ua)
        crawlers.push({ userAgent: ua, homepageAllowed: allowed })
        if (allowed === false)
          add(
            'ai-crawler-blocked',
            start,
            `robots.txt disallows ${ua} from the starting URL.`,
            `Confirm blocking ${ua} is an intended policy; it limits that operator's crawler, not necessarily all AI products.`,
          )
      }
    } catch (error) {
      reasons.push(
        `robots.txt could not be evaluated (${failure(error).code}); crawler rules are unknown.`,
      )
      for (const ua of AI_CRAWLERS)
        crawlers.push({ userAgent: ua, homepageAllowed: null })
    }
    const rulesUnknown = crawlers.some((c) => c.homepageAllowed === null)
    const blocked = crawlers.filter((c) => c.homepageAllowed === false)
    checks.push({
      check: 'ai-crawler-access',
      status: rulesUnknown ? 'unknown' : blocked.length ? 'review' : 'pass',
      detail: blocked.length
        ? `Disallowed: ${blocked.map((c) => c.userAgent).join(', ')}`
        : rulesUnknown
          ? 'Could not evaluate crawler rules for the starting URL.'
          : 'No listed AI crawler is disallowed from the starting URL by the observed rules.',
    })
    // llms.txt
    const llmsTxt = textEvidence(await fetcher.probe(`${home}/llms.txt`))
    checks.push({
      check: 'llms-txt',
      status:
        llmsTxt.present === null
          ? 'unknown'
          : llmsTxt.present
            ? 'pass'
            : 'review',
      detail: inspectFile(llmsTxt, reasons, add),
    })
    // A declaration is evidence of discovery only. Inspect XML when testing the fallback.
    if (declaredSitemaps.length) {
      checks.push({
        check: 'sitemap',
        status: 'pass',
        detail: `${declaredSitemaps.length} sitemap(s) declared in robots.txt. Contents were not checked.`,
      })
    } else {
      const probe = await fetcher.probe(`${home}/sitemap.xml`)
      const absent = linkState(probe.status) === 'dead' && !rulesUnknown
      let valid = false
      if (probe.status === 200 && probe.response) {
        try {
          parseSitemap(probe.response.body, 1)
          valid = true
        } catch {
          reasons.push(
            '/sitemap.xml returned HTTP 200 without a parseable XML sitemap.',
          )
        }
      }
      const detail = `${rulesUnknown ? 'Declarations unknown' : 'No sitemap declared'}. /sitemap.xml returned ${probe.status ? `HTTP ${probe.status}` : `no response (${probe.error})`}${probe.status === 200 ? (valid ? ' with sitemap XML' : ' without usable sitemap XML') : ''}.`
      checks.push({
        check: 'sitemap',
        status: valid ? 'pass' : absent ? 'review' : 'unknown',
        detail,
      })
      if (!valid && !absent) reasons.push(detail)
      if (absent)
        add(
          'sitemap-missing',
          home,
          detail,
          'Check alternate sitemap locations. Declare the preferred XML sitemap in robots.txt, then re-run.',
        )
    }
    // pages
    const count = input.urls?.length ? input.urls.length : (input.maxPages ?? 3)
    const {
      home: startPage,
      pages,
      failures,
    } = await collectPages(fetcher, start, input.urls, count, reasons)
    const inspected = [
      ...new Set([
        start,
        ...(input.urls ?? []).map((u) => webUrl(u)),
        ...pages.map((p) => p.url),
        ...failures.map((f) => f.url),
      ]),
    ]
    const crawlerAccess = inspected.map((url) => {
      const rules = AI_CRAWLERS.map((userAgent) => ({
        userAgent,
        allowed: allowedAt(url, userAgent),
      }))
      const denied = rules.filter((r) => r.allowed === false)
      if (url !== start && denied.length)
        add(
          'ai-crawler-blocked',
          url,
          `robots.txt disallows ${denied.length} listed crawler tokens for this path: ${denied.map((r) => r.userAgent).join(', ')}.`,
          'Check that the restriction is intentional for this exact path. A rule does not establish an actual visit.',
        )
      return { url, rules }
    })
    if (inspected.length > 1) {
      const restricted = crawlerAccess.filter((item) =>
        item.rules.some((rule) => rule.allowed === false),
      ).length
      const unknown = crawlerAccess.filter((item) =>
        item.rules.some((rule) => rule.allowed === null),
      ).length
      checks.push({
        check: 'sampled-path-access',
        status: restricted ? 'review' : unknown ? 'unknown' : 'pass',
        detail: `${restricted} of ${inspected.length} sampled URLs restrict a listed crawler. ${unknown} have unknown rules. Only the starting origin's policy is evaluated.`,
      })
      if (unknown)
        reasons.push(
          'Some sampled URLs have unknown rules. Check each origin separately.',
        )
    }
    reasons.push(
      'Robots directives describe declared policy by path. They do not verify crawler visits, successful fetches or citations.',
    )
    let markdownHome: ReturnType<typeof textEvidence> | undefined
    if (startPage) {
      const declared = startPage.alternates.find((a) =>
        a.type.includes('markdown'),
      )
      const candidate = declared?.url || markdownVariant(startPage.url)
      markdownHome = textEvidence(await fetcher.probe(candidate))
    }
    const summaries = pages.map((p) => {
      const clientRendered =
        p.wordCount < 80 &&
        (p.scripts >= 3 ||
          !!p.document.querySelector('#root,#__next,#app,[data-reactroot]'))
      const markdownAlternate =
        p.alternates.find((a) => a.type.includes('markdown'))?.url ?? ''
      const h1 = p.headings.filter((h) => h.level === 1).length
      const skips = headingSkips(p)
      if (clientRendered)
        add(
          'client-rendered-shell',
          p.url,
          `Only ${p.wordCount} words are present in the raw HTML with ${p.scripts} scripts; content likely depends on JavaScript.`,
          'Fetch the URL with JavaScript disabled (curl) and confirm the main content; consider server rendering or prerendering.',
          'error',
        )
      if (h1 !== 1)
        add(
          'heading-h1',
          p.url,
          `${h1} H1 headings in raw HTML.`,
          'Review whether one clear page-level heading describes the content.',
        )
      if (skips)
        add(
          'heading-skips',
          p.url,
          `${skips} heading level jumps (for example H2 to H4).`,
          'Review heading nesting so sections form a readable outline.',
        )
      if (!p.jsonLd.length)
        add(
          'structured-data-absent',
          p.url,
          'No parseable JSON-LD was found.',
          'Decide which schema.org types describe this page and validate them with the Rich Results Test.',
        )
      if (p.ms > 3000)
        add(
          'slow-response',
          p.url,
          `HTML took ${p.ms} ms to download.`,
          'Measure server response time from several locations before acting; one sample can be noise.',
        )
      return {
        url: p.url,
        status: p.status,
        responseMs: p.ms,
        title: p.title,
        language: p.language,
        wordCount: p.wordCount,
        mainWordCount: p.mainWordCount,
        hasMainLandmark: p.hasMain,
        scripts: p.scripts,
        likelyClientRendered: clientRendered,
        h1Count: h1,
        headingSkips: skips,
        jsonLdTypes: [...new Set(p.jsonLd.flatMap((n) => n.types))].sort(),
        markdownAlternate,
      }
    })
    checks.push({
      check: 'content-in-raw-html',
      status: !summaries.length
        ? 'unknown'
        : summaries.some((s) => s.likelyClientRendered || !s.wordCount)
          ? 'review'
          : 'pass',
      detail: summaries.length
        ? `${summaries.filter((s) => !s.likelyClientRendered && s.wordCount).length} of ${summaries.length} pages contain raw text and avoid the client shell heuristic`
        : 'No pages fetched',
    })
    checks.push({
      check: 'structured-data',
      status: !summaries.length
        ? 'unknown'
        : summaries.every((s) => s.jsonLdTypes.length)
          ? 'pass'
          : 'review',
      detail: `${summaries.filter((s) => s.jsonLdTypes.length).length} of ${summaries.length} pages carry JSON-LD`,
    })
    checks.push({
      check: 'markdown-alternate',
      status:
        markdownHome?.present == null
          ? 'unknown'
          : markdownHome.present
            ? 'pass'
            : 'review',
      detail: markdownHome
        ? `Optional Markdown candidate for the starting URL. ${markdownHome.status ? `HTTP ${markdownHome.status}` : 'No response'} (${markdownHome.state}).`
        : 'No usable starting page to inspect for a Markdown alternate.',
    })
    const result = report(
      'ai.crawlability',
      {
        url: start,
        checks,
        crawlers,
        crawlerAccess,
        llmsTxt,
        sitemaps: declaredSitemaps,
        markdownHome,
        pages: summaries,
        failures,
        requests: fetcher.session.network.requests,
      },
      reasons,
      findings,
    )
    if (!pages.length) result.coverage.status = 'unavailable'
    return result
  },
})

// ---------------------------------------------------------------- readiness
const readiness = define({
  id: 'ai.answerability',
  category: 'ai',
  requires: ['web'],
  description:
    'Assess whether up to 5 pages are easy to quote as answers: question-style headings with direct answers, lists and tables, FAQ/HowTo schema, author and dates, outbound citations, and entity schema.',
  schema: z.strictObject({
    url,
    maxPages: z.number().int().min(0).max(4).optional(),
    urls: z.array(url).max(5).optional(),
  }),
  run: async (input, ctx) => {
    const start = webUrl(input.url)
    const fetcher = new AiFetcher(ctx.network)
    const reasons = [FETCHED_HTML_ONLY, NO_VISIBILITY_CLAIM]
    const findings: Finding[] = [],
      add = finder(findings)
    const supplied = (input.urls ?? []).map((u) => webUrl(u))
    const first = supplied[0] ?? start
    const rest = supplied.slice(1)
    const { pages, failures } = await collectPages(
      fetcher,
      first,
      supplied.length ? rest : undefined,
      supplied.length ? rest.length : (input.maxPages ?? 2),
      reasons,
    )
    reasons.push(
      'Direct answers measure the length of the next recognised block after a question. Relevance and the quality of external links are not verified.',
    )
    const rows = pages.map((page) => {
      const p = editorialPage(page)
      const host = hostOf(p.url)
      const questions = p.headings.filter(
        (h) => h.level >= 2 && QUESTION.test(h.text),
      )
      const scope = p.scope
      const blocks = Array.from(
        scope.querySelectorAll(
          'h1,h2,h3,h4,h5,h6,p,ul,ol,dl,table,blockquote,pre',
        ),
      ).filter(
        (el) => !el.parentElement?.closest('ul,ol,dl,table,blockquote,pre'),
      )
      const answers = questions.map((q) => {
        const at = blocks.indexOf(q.element)
        const next = at < 0 ? undefined : blocks[at + 1]
        const words =
          next && /^(P|UL|OL|DL|TABLE)$/.test(next.tagName)
            ? text(next.textContent, 5000).split(/\s+/).filter(Boolean).length
            : null
        return {
          heading: q.text,
          words,
          direct: words !== null && words >= 8 && words <= 80,
        }
      })
      const directAnswers = answers.filter((a) => a.direct).length
      const lists = scope?.querySelectorAll('ul,ol').length ?? 0
      const tables = scope?.querySelectorAll('table').length ?? 0
      const types = new Set(p.jsonLd.flatMap((n) => n.types))
      const author = authorOf(p)
      const { published, modified } = datesOf(p)
      const outbound = [
        ...new Set(
          p.links
            .filter(
              (l) =>
                (!p.main || p.main.contains(l.element)) &&
                hostOf(l.url) !== host,
            )
            .map((l) => hostOf(l.url)),
        ),
      ].sort()
      const entityTypes = [...types].filter((t) =>
        [
          'Organization',
          'Person',
          'Product',
          'SoftwareApplication',
          'LocalBusiness',
          'Corporation',
        ].includes(t),
      )
      if (!questions.length)
        add(
          'no-question-headings',
          p.url,
          `0 of ${p.headings.filter((h) => h.level >= 2).length} subheadings match a question pattern.`,
          'If readers ask specific questions about this topic, consider sections that state the question and answer it directly.',
        )
      else if (!directAnswers)
        add(
          'no-direct-answers',
          p.url,
          `${questions.length} question headings, none followed by a short direct answer (8-80 words).`,
          'Read each question section and check whether the first paragraph answers it plainly.',
        )
      if (!author)
        add(
          'author-missing',
          p.url,
          'No author signal (meta author, byline, or schema author) was found.',
          'Decide whether this page should show who wrote or reviewed it.',
        )
      if (!published && !modified)
        add(
          'dates-missing',
          p.url,
          'No publication or revision date was declared in metadata, structured data or a labelled time element.',
          'For time-sensitive content, show and mark up when it was published and last updated.',
        )
      if (!outbound.length)
        add(
          'no-outbound-citations',
          p.url,
          'No links to other websites were found in the main content.',
          'Where claims rely on sources, link to them; skip this for pages where citations do not apply.',
        )
      return {
        url: p.url,
        title: p.title,
        wordCount: text(scope.textContent, 400000).split(/\s+/).filter(Boolean)
          .length,
        questionHeadings: questions.length,
        answers,
        directAnswers,
        lists,
        tables,
        faqSchema: types.has('FAQPage'),
        howToSchema: types.has('HowTo'),
        author,
        datePublished: published,
        dateModified: modified,
        outboundDomains: outbound.slice(0, 50),
        entityTypes,
        schemaTypes: [...types].sort(),
      }
    })
    const result = report(
      'ai.answerability',
      { url: start, pages: rows, failures },
      reasons,
      findings,
    )
    if (!rows.length) result.coverage.status = 'unavailable'
    return result
  },
})

// ---------------------------------------------------------------- llms.txt audit
export function parseLlmsTxt(body: string, base: string) {
  const lines = body.split(/\r\n?|\n/, 5001)
  const truncated = lines.length > 5000
  if (truncated) lines.length = 5000
  const h1: string[] = [],
    summary: string[] = []
  const sections: {
    title: string
    links: { title: string; url: string; note: string }[]
  }[] = []
  const invalidLinks: string[] = []
  let firstContent = ''
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (!firstContent) firstContent = line
    if (/^#\s+/.test(line)) h1.push(line.replace(/^#\s+/, '').slice(0, 200))
    else if (/^##\s+/.test(line))
      sections.push({
        title: line.replace(/^##\s+/, '').slice(0, 200),
        links: [],
      })
    else if (/^>\s?/.test(line) && !sections.length)
      summary.push(line.replace(/^>\s?/, '').slice(0, 500))
    else {
      const m = line.match(/^[-*]\s*\[([^\]]*)\]\(([^)\s]+)\)\s*(?::\s*(.*))?$/)
      if (m && sections.length) {
        try {
          sections[sections.length - 1]?.links.push({
            title: (m[1] ?? '').slice(0, 200),
            url: webUrl(m[2] ?? '', base),
            note: (m[3] ?? '').slice(0, 300),
          })
        } catch {
          invalidLinks.push((m[2] ?? '').slice(0, 200))
        }
      } else if (/^[-*]\s*\[/.test(line)) invalidLinks.push(line.slice(0, 200))
    }
  }
  return {
    startsWithH1: /^#\s+/.test(firstContent),
    h1,
    summary: summary.join(' '),
    sections,
    truncated,
    linkCount: sections.reduce((n, s) => n + s.links.length, 0),
    invalidLinks: invalidLinks.slice(0, 50),
  }
}
const llmsAudit = define({
  id: 'ai.llms-txt-check',
  category: 'ai',
  requires: ['web'],
  description:
    'Fetch /llms.txt and /llms-full.txt, check the proposed structure (H1 title, blockquote summary, H2 sections of markdown link lists), and verify the HTTP status of up to N linked URLs. llms.txt is optional; absence is an observation.',
  schema: z.strictObject({
    url,
    maxLinks: z.number().int().min(0).max(50).optional(),
  }),
  run: async (input, ctx) => {
    const home = origin(webUrl(input.url))
    const maxLinks = input.maxLinks ?? 20
    const fetcher = new AiFetcher(ctx.network)
    const reasons = [
      'llms.txt is an informal proposal; AI products are not known to require it, and its presence does not guarantee use.',
    ]
    const findings: Finding[] = [],
      add = finder(findings)
    const files: ReturnType<typeof textEvidence>[] = []
    let parsed: ReturnType<typeof parseLlmsTxt> | undefined
    for (const path of ['/llms.txt', '/llms-full.txt']) {
      const target = `${home}${path}`
      const probe = await fetcher.probe(target, 4_000_000)
      const body = probe.response?.body ?? ''
      const file = textEvidence(probe)
      files.push(file)
      inspectFile(file, reasons, add)
      if (path === '/llms.txt') {
        if (!file.present) continue
        parsed = parseLlmsTxt(body, target)
        if (parsed.truncated)
          reasons.push('Only the first 5000 lines of llms.txt were inspected.')
        if (parsed.sections.length > 100)
          reasons.push(
            'Only the first 100 sections are displayed. The link count and status sample use all inspected sections.',
          )
        if (!parsed.startsWithH1 || parsed.h1.length !== 1)
          add(
            'llms-txt-h1',
            target,
            `Expected the file to open with exactly one H1; found ${parsed.h1.length}${parsed.startsWithH1 ? '' : ' and the first line is not an H1'}.`,
            'Start the file with "# Site or project name".',
            'error',
          )
        if (!parsed.summary)
          add(
            'llms-txt-summary',
            target,
            'No blockquote summary before the first section.',
            'Add a one-paragraph "> summary" under the H1.',
          )
        if (!parsed.sections.length)
          add(
            'llms-txt-sections',
            target,
            'No H2 sections were found.',
            'Group key links under "## Section" headings as markdown lists.',
          )
        for (const s of parsed.sections.slice(0, 100))
          if (!s.links.length)
            add(
              'llms-txt-empty-section',
              target,
              `Section "${s.title}" has no markdown links.`,
              'Add "- [Title](url): note" items or remove the section.',
            )
        if (parsed.invalidLinks.length)
          add(
            'llms-txt-invalid-links',
            target,
            `${parsed.invalidLinks.length} list items are not valid markdown links.`,
            'Use the form "- [Title](https://...)".',
          )
      }
    }
    const linkChecks: {
      url: string
      status: number
      error: string
      state: ReturnType<typeof linkState>
    }[] = []
    if (parsed) {
      const all = parsed.sections.flatMap((s) => s.links.map((l) => l.url))
      const unique = [...new Set(all)]
      for (const link of unique.slice(0, maxLinks)) {
        const probe = await fetcher.probe(link, 2_000_000)
        const state = linkState(probe.status)
        linkChecks.push({
          url: link,
          status: probe.status,
          error: probe.error,
          state,
        })
        if (state === 'dead')
          add(
            'llms-txt-broken-link',
            link,
            `Linked URL returned HTTP ${probe.status}.`,
            'Fix or remove the link in llms.txt.',
            'error',
          )
      }
      if (unique.length > maxLinks)
        reasons.push(`Checked ${maxLinks} of ${unique.length} linked URLs.`)
      if (linkChecks.some((l) => l.state === 'unknown'))
        reasons.push(
          'Some links remain unverified. Check response status and access before editing the file.',
        )
    }
    const result = report(
      'ai.llms-txt-check',
      {
        origin: home,
        files,
        structure: parsed
          ? { ...parsed, sections: parsed.sections.slice(0, 100) }
          : null,
        linkChecks,
      },
      reasons,
      findings,
    )
    if (files[0]?.present === null) result.coverage.status = 'unavailable'
    return result
  },
})

// ---------------------------------------------------------------- generate llms.txt
const generateLlms = define({
  id: 'ai.llms-txt-draft',
  category: 'ai',
  requires: ['web'],
  description:
    'Draft an llms.txt from sitemap (or homepage link) titles and descriptions, grouped by top-level path section. A draft for human editing, not a finished file.',
  schema: z.strictObject({
    url,
    maxPages: z.number().int().min(1).max(50).optional(),
    summary: z.string().max(500).optional(),
  }),
  run: async (input, ctx) => {
    const start = webUrl(input.url),
      home = origin(start)
    const maxPages = integer(input.maxPages, 20, 50, 'maxPages')
    const fetcher = new AiFetcher({
      ...ctx.network,
      maxRequests: ctx.network?.maxRequests ?? maxPages + 30,
    })
    const reasons = [
      'Draft generated from fetched titles and meta descriptions. Review wording, order, and which pages belong before publishing.',
    ]
    const failures: { url: string; code: string }[] = []
    let homePage: ParsedPage | undefined
    try {
      const { response } = await fetcher.get(start)
      if (response.status === 200 && isHtml(response))
        homePage = parsePage(response)
      else
        failures.push({
          url: start,
          code:
            response.status === 200 ? 'NOT_HTML' : `HTTP_${response.status}`,
        })
    } catch (error) {
      failures.push({ url: start, code: failure(error).code })
    }
    if (!homePage)
      reasons.push(
        'The starting URL did not yield HTTP 200 HTML. Its metadata and links were excluded.',
      )
    const seeds = await llmsSeeds(fetcher.session, start, home, reasons)
    const usable = (u: string) => u !== start && u !== `${home}/`
    let candidates = seeds.urls.filter(usable)
    let source = 'sitemap'
    if (!candidates.length && homePage) {
      candidates = pageLinks(homePage, home, homePage.links.length).filter(
        usable,
      )
      if (homePage.linksClipped)
        reasons.push(
          'Only the first 1,000 links in the starting HTML were inspected. Further candidates may exist.',
        )
      source = 'homepage-links'
    }
    candidates.sort()
    const selected = Math.min(candidates.length, maxPages)
    const selection = {
      candidates: candidates.length,
      selected,
      omitted: candidates.length - selected,
      discoveryComplete:
        source === 'sitemap' ? seeds.complete : !homePage?.linksClipped,
    }
    if (candidates.length > maxPages)
      reasons.push(
        `Used ${maxPages} of ${candidates.length} candidate URLs (sorted by URL).`,
      )
    const entries: {
      url: string
      title: string
      description: string
      section: string
    }[] = []
    for (const target of candidates.slice(0, maxPages)) {
      try {
        const { response } = await fetcher.get(target)
        if (response.status !== 200 || !isHtml(response)) {
          failures.push({
            url: target,
            code:
              response.status === 200 ? 'NOT_HTML' : `HTTP_${response.status}`,
          })
          continue
        }
        const p = parsePage(response)
        const segment =
          new URL(p.url).pathname.split('/').filter(Boolean)[0] ?? ''
        entries.push({
          url: p.url,
          title: (p.title || p.headings[0]?.text || p.url).replace(
            /[[\]]/g,
            '',
          ),
          description: p.description.replace(/\s+/g, ' '),
          section: segment
            ? segment
                .replace(/[-_]+/g, ' ')
                .replace(/^\w/, (c) => c.toUpperCase())
            : 'Pages',
        })
      } catch (error) {
        failures.push({ url: target, code: failure(error).code })
      }
    }
    if (failures.length)
      reasons.push('Some pages could not be fetched and were left out.')
    const name =
      homePage?.siteName ||
      homePage?.title.split(/\s[|\-–:]\s/)[0] ||
      new URL(home).hostname
    const summary = input.summary ?? homePage?.description ?? ''
    const groups = new Map<string, typeof entries>()
    for (const e of entries)
      groups.set(e.section, [...(groups.get(e.section) ?? []), e])
    const lines = [`# ${name}`, '']
    if (summary) lines.push(`> ${summary}`, '')
    for (const section of [...groups.keys()].sort()) {
      lines.push(`## ${section}`, '')
      for (const e of groups.get(section) ?? [])
        lines.push(
          `- [${e.title}](${e.url})${e.description ? `: ${e.description}` : ''}`,
        )
      lines.push('')
    }
    if (!entries.length)
      reasons.push(
        'No eligible pages supplied entries. No draft was generated.',
      )
    const result = report(
      'ai.llms-txt-draft',
      {
        origin: home,
        source,
        selection,
        pages: entries.length,
        llmsTxt: entries.length ? lines.join('\n').trimEnd() : '',
        entries,
        failures,
      },
      reasons,
    )
    if (!entries.length)
      result.coverage.status = homePage ? 'partial' : 'unavailable'
    return result
  },
})

// ---------------------------------------------------------------- entity readiness
const ENTITY_TYPES = [
  'Organization',
  'Corporation',
  'LocalBusiness',
  'Person',
  'WebSite',
  'Brand',
]
const entityReadiness = define({
  id: 'ai.entity-signals',
  category: 'ai',
  requires: ['web'],
  description:
    'Check how clearly a site identifies its organization or person: Organization/Person/WebSite JSON-LD, logo, sameAs profiles, name consistency across pages, and discoverable about and contact pages.',
  schema: z.strictObject({
    url,
    name: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Expected brand or person name'),
  }),
  run: async (input, ctx) => {
    const start = webUrl(input.url),
      home = origin(start)
    const fetcher = new AiFetcher(ctx.network)
    const reasons = [FETCHED_HTML_ONLY, NO_VISIBILITY_CLAIM]
    const findings: Finding[] = [],
      add = finder(findings)
    const pages: ParsedPage[] = []
    const failures: { url: string; code: string }[] = []
    const load = async (u: string) => {
      try {
        const { response } = await fetcher.get(u)
        if (response.status !== 200) {
          failures.push({ url: u, code: `HTTP_${response.status}` })
          return
        }
        if (!isHtml(response)) throw new GwgError('NOT_HTML', 'Not HTML')
        const p = parsePage(response)
        pages.push(p)
        return p
      } catch (error) {
        failures.push({ url: u, code: failure(error).code })
      }
    }
    const homePage = await load(start)
    const find = (re: RegExp) =>
      homePage?.links.find(
        (l) =>
          origin(l.url) === home &&
          (re.test(new URL(l.url).pathname) || re.test(l.text)),
      )?.url
    const about = find(/\babout\b|\bcompany\b|\bteam\b/i)
    const contact = find(/\bcontact\b/i)
    for (const u of new Set([about, contact]))
      if (u && u !== homePage?.url) await load(u)
    if (failures.length)
      reasons.push(
        'Some pages could not be inspected. Check failures and use the final hostname after any domain redirect.',
      )
    if (pages.some((p) => p.invalidJsonLd))
      reasons.push(
        'One or more JSON-LD blocks were unreadable. Missing fields may reflect parse errors.',
      )
    const normalName = (name: string) =>
      name.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
    const entities = pages.flatMap((p) =>
      p.jsonLd
        .filter((n) => n.types.some((t) => ENTITY_TYPES.includes(t)))
        .map((n) => {
          const logo = n.logo
          const sameAs = Array.isArray(n.sameAs)
            ? n.sameAs
            : n.sameAs
              ? [n.sameAs]
              : []
          return {
            page: p.url,
            role:
              p.nestedEntities.get(n) ??
              (typeof n['@id'] === 'string' && p.referencedAuthors.has(n['@id'])
                ? 'author'
                : 'root'),
            types: n.types,
            name: typeof n.name === 'string' ? n.name.slice(0, 200) : '',
            url: typeof n.url === 'string' ? n.url.slice(0, 500) : '',
            logo:
              typeof logo === 'string'
                ? logo.slice(0, 500)
                : logo && typeof logo === 'object'
                  ? String((logo as { url?: unknown }).url ?? '').slice(0, 500)
                  : '',
            sameAs: sameAs
              .filter(
                (s): s is string =>
                  typeof s === 'string' &&
                  /^https?:\/\//i.test(s) &&
                  !!p.abs(s),
              )
              .slice(0, 30),
          }
        }),
    )
    const principals = entities.filter(
      (e) => e.role === 'root' || e.role === 'publisher',
    )
    const businessCandidates = principals.filter((e) =>
      e.types.some(
        (t) => ENTITY_TYPES.includes(t) && !['Person', 'WebSite'].includes(t),
      ),
    )
    const primary = businessCandidates.filter((e) => e.role === 'root')
    const businesses = primary.length ? primary : businessCandidates
    const orgs = businesses.length
      ? businesses
      : principals.filter((e) => e.types.includes('Person'))
    const names = [
      ...new Set(
        (orgs.length
          ? orgs
          : principals.filter((e) => e.types.includes('WebSite'))
        )
          .map((e) => e.name.trim())
          .filter(Boolean),
      ),
    ].sort()
    const sameAs = [...new Set(orgs.flatMap((e) => e.sameAs))].sort()
    const logo = orgs.find((e) => e.logo)?.logo ?? ''
    const complete =
      !!homePage && !failures.length && !pages.some((p) => p.invalidJsonLd)
    if (complete && !orgs.length)
      add(
        'entity-schema-missing',
        start,
        'No site-level Organization or Person was identified in readable JSON-LD on the sampled pages.',
        'Add Organization (or Person) markup with name, url, logo, and sameAs, then validate it.',
        'error',
      )
    if (complete && !entities.some((e) => e.types.includes('WebSite')))
      add(
        'website-schema-missing',
        start,
        'No WebSite JSON-LD found.',
        'Consider WebSite markup with the site name so the preferred name is explicit.',
      )
    if (complete && businesses.length && !logo)
      add(
        'entity-logo-missing',
        start,
        'Organization markup has no logo.',
        'Add a logo URL to the Organization markup.',
      )
    if (complete && orgs.length && !sameAs.length)
      add(
        'entity-sameas-missing',
        start,
        'Organization or Person markup lists no sameAs profiles.',
        'List official profiles (LinkedIn, X, GitHub, Wikipedia, Crunchbase) that you control or that describe you.',
      )
    if (new Set(names.map(normalName)).size > 1)
      add(
        'entity-name-inconsistent',
        start,
        `Structured data uses ${names.length} different names: ${names.join(' | ')}.`,
        'Confirm one canonical name (alternateName can carry variants).',
      )
    if (
      input.name &&
      names.length &&
      !names.some((n) => normalName(n) === normalName(input.name ?? ''))
    )
      add(
        'entity-name-mismatch',
        start,
        `Expected name "${input.name}" does not appear in structured data names.`,
        'Check the name field in Organization/WebSite markup.',
      )
    if (homePage && !about)
      add(
        'about-page-missing',
        start,
        'No about page link was found on the homepage.',
        'Make an about page reachable from the homepage or footer.',
      )
    if (homePage && !contact)
      add(
        'contact-page-missing',
        start,
        'No contact page link was found on the homepage.',
        'Make contact details reachable from the homepage or footer.',
      )
    reasons.push(
      'The summary prefers root business nodes, then publisher businesses, then site-level Person nodes. Authors and embedded subjects are excluded. sameAs entries are declared HTTP(S) URLs, not verified ownership.',
    )
    const result = report(
      'ai.entity-signals',
      {
        url: start,
        aboutPage: about ?? '',
        contactPage: contact ?? '',
        names,
        logo,
        sameAs,
        entities,
        failures,
      },
      reasons,
      findings,
    )
    if (!pages.length) result.coverage.status = 'unavailable'
    return result
  },
})

// ---------------------------------------------------------------- content optimization
const STOP = new Set(
  'a an and are as at be best by can do does for from how i in is it my of on or the to vs what when where which who why will with you your near me'.split(
    ' ',
  ),
)
export function terms(value: string) {
  return [
    ...new Set(
      value
        .toLowerCase()
        .normalize('NFKC')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(/\s+/)
        .filter((t) => t.length > 1 && !STOP.has(t)),
    ),
  ]
}
const contentOptimization = define({
  id: 'ai.query-coverage',
  category: 'ai',
  requires: ['web', 'google-search-console'],
  description:
    'Compare one page with the Search Console queries it already appears for: which query terms are missing from the title, H1, subheadings, or body text. Term coverage is a review aid, not a ranking formula.',
  schema: z.strictObject({
    url,
    site,
    ...window,
    maxQueries: z.number().int().min(1).max(500).optional(),
  }),
  run: async (input, ctx) => {
    const page = webUrl(input.url)
    const w = resolveWindow(input, ctx)
    const maxQueries = input.maxQueries ?? 100
    const search = await searchConsole(
      {
        site: input.site,
        startDate: w.startDate,
        endDate: w.endDate,
        dimensions: ['query'],
        maxRows: maxQueries,
        filters: [{ dimension: 'page', operator: 'equals', expression: page }],
      },
      ctx.google,
    )
    const fetcher = new AiFetcher(ctx.network)
    const { response } = await fetcher.get(page)
    if (response.status !== 200)
      throw new GwgError(
        'PAGE_UNAVAILABLE',
        `Page returned HTTP ${response.status}. Check the published URL before comparing terms.`,
      )
    if (!isHtml(response))
      throw new GwgError('NOT_HTML', 'Response was not served as HTML.')
    if (page !== response.url)
      throw new GwgError(
        'PAGE_REDIRECT',
        'The requested page redirected. Rerun with the final URL as listed in Search Console.',
      )
    const p = editorialPage(parsePage(response))
    const title = new Set(terms(p.title))
    const h1 = new Set(
      terms(
        p.headings
          .filter((h) => h.level === 1)
          .map((h) => h.text)
          .join(' '),
      ),
    )
    const subs = new Set(
      terms(
        p.headings
          .filter((h) => h.level > 1)
          .map((h) => h.text)
          .join(' '),
      ),
    )
    const body = new Set(
      terms(text((p.main ?? p.document.body)?.textContent, 400_000)),
    )
    if (!body.size)
      throw new GwgError(
        'NO_PAGE_TEXT',
        'No usable body terms in the raw HTML. Check the page and compare rendered content before evaluating query coverage.',
      )
    const findings: Finding[] = [],
      add = finder(findings)
    const rows = search.data.rows
      .map((r) => {
        const query = r.keys[0] ?? ''
        const qt = terms(query)
        const missing = qt.filter((t) => !body.has(t))
        return {
          query,
          clicks: r.clicks,
          impressions: r.impressions,
          position: round(r.position, 1),
          terms: qt,
          inTitle: qt.filter((t) => title.has(t)),
          inH1: qt.filter((t) => h1.has(t)),
          inSubheadings: qt.filter((t) => subs.has(t)),
          missingFromBody: missing,
          bodyCoverage: qt.length
            ? round((qt.length - missing.length) / qt.length, 2)
            : null,
        }
      })
      .sort(
        (a, b) =>
          b.impressions - a.impressions || a.query.localeCompare(b.query),
      )
    const missingTerms = new Map<string, number>()
    for (const r of rows)
      for (const t of r.missingFromBody)
        missingTerms.set(t, (missingTerms.get(t) ?? 0) + r.impressions)
    const gaps = [...missingTerms.entries()]
      .map(([term, impressions]) => ({ term, impressions }))
      .sort(
        (a, b) => b.impressions - a.impressions || a.term.localeCompare(b.term),
      )
      .slice(0, 50)
    const comparableQueries = rows.filter((r) => r.bodyCoverage !== null).length
    const sampleOnly = Boolean(
      coverageGaps(search.coverage).length ||
        !comparableQueries ||
        (p.canonical && p.canonical !== page),
    )
    for (const g of sampleOnly ? [] : gaps.slice(0, 10))
      add(
        'query-term-missing',
        page,
        `"${g.term}" appears in queries with ${g.impressions} impressions but not in the page text.`,
        'Check whether the page actually answers queries using this term before adding it; do not insert terms that do not fit.',
      )
    const reasons = [
      ...coverageGaps(search.coverage),
      ...(sampleOnly && comparableQueries
        ? [
            'The query sample is incomplete or the canonical differs. Missing terms remain visible for review. Findings are withheld.',
          ]
        : []),
      ...(rows.length && !comparableQueries
        ? [
            'No returned queries contained comparable terms. The empty comparison cannot establish that the content covers demand.',
          ]
        : []),
      ...(p.canonical && p.canonical !== page
        ? [
            'The declared canonical differs from the requested page. Confirm the exact Search Console URL before interpreting gaps.',
          ]
        : []),
    ]
    const notes = [
      ...(search.coverage.notes ?? []),
      FETCHED_HTML_ONLY,
      'Term matching uses lowercased Unicode words, skipping single-character terms and common English words. No comparison is available for an empty term set. Headings inside the content count toward the body.',
    ]
    const result = report(
      'ai.query-coverage',
      {
        url: p.url,
        site: input.site,
        startDate: w.startDate,
        endDate: w.endDate,
        title: p.title,
        h1: p.headings.filter((h) => h.level === 1).map((h) => h.text),
        queries: rows,
        comparableQueries,
        sampleOnly,
        canonical: p.canonical,
        missingTerms: gaps,
      },
      reasons,
      findings,
      notes,
    )
    if (!rows.length)
      result.coverage.reasons.push(
        'No usable queries for this exact page URL. Verify the property, canonical, hostname, trailing slash and date window in Search Console. Missing rows do not establish zero demand.',
      )
    if (!comparableQueries) result.coverage.status = 'unavailable'
    return result
  },
})

export const webReports = [
  agentReadiness,
  readiness,
  llmsAudit,
  generateLlms,
  entityReadiness,
  contentOptimization,
]
