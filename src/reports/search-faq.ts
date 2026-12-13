import { z } from 'zod'
import { type Finding, failure, GwgError, report } from '../model.js'
import {
  AiFetcher,
  editorialPage,
  FETCHED_HTML_ONLY,
  isHtml,
  parsePage,
  text,
} from './ai-html.js'
import {
  type AnswerCheck,
  buildFaqBrief,
  checkAnswer,
  type PageText,
} from './search-faq-analysis.js'
import { fetchRows, finding } from './search-lib.js'
import { define, resolveWindow, site, window } from './shared.js'

/** Headings and paragraph-like blocks from fetched HTML, bounded. */
async function pageText(fetcher: AiFetcher, url: string) {
  const { response } = await fetcher.get(url)
  if (response.status !== 200)
    throw new GwgError(
      `HTTP_${response.status}`,
      'Expected a complete HTTP 200 response.',
    )
  if (response.redirects.length)
    throw new GwgError(
      'REDIRECTED',
      'The requested page redirected to another URL.',
    )
  if (!isHtml(response))
    throw new GwgError('NOT_HTML', 'Response was not served as HTML.')
  if (!response.body.trim())
    throw new GwgError('NO_TEXT', 'No HTML to inspect.')
  const p = editorialPage(parsePage(response))
  let clipped = false
  const blocks = (selector: string, count: number, length: number) => {
    const elements = p.scope.querySelectorAll(selector)
    if (elements.length > count) clipped = true
    return Array.from(elements)
      .slice(0, count)
      .map((el) => {
        const body = text(el.textContent, length + 1)
        if (body.length > length) clipped = true
        return body.slice(0, length)
      })
      .filter(Boolean)
  }
  const out: PageText & { faqSchema: boolean; clipped: boolean } = {
    headings: blocks('h2,h3', 300, 200),
    paragraphs: blocks('p,li,dt,dd,summary,blockquote', 3000, 1000),
    faqSchema: p.jsonLd.some((n) => n.types.includes('FAQPage')),
    clipped,
  }
  if (!out.headings.length && !out.paragraphs.length)
    throw new GwgError('NO_TEXT', 'No readable headings or answer blocks.')
  return out
}

export const reports = [
  define({
    id: 'search.faq-brief',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'An FAQ brief per page from the question-shaped, long and agent-like queries it already appears for in Search Console: de-duplicated questions with impressions, a suggested FAQ wording for each, and (optionally) whether key words match a subheading or paragraph in the fetched HTML.',
    schema: z.strictObject({
      site,
      ...window,
      maxRows: z
        .number()
        .int()
        .min(1)
        .max(10000)
        .optional()
        .describe('Search Console query+page rows to read (default 5000)'),
      searchType: z.enum(['web', 'image', 'video', 'news']).optional(),
      pages: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe(
          'Pages to brief, ranked by question impressions (default 10)',
        ),
      questionsPerPage: z.number().int().min(1).max(50).optional(),
      minImpressions: z
        .number()
        .int()
        .min(1)
        .max(1_000_000_000)
        .optional()
        .describe('Impressions a de-duplicated question needs (default 5)'),
      highImpressions: z
        .number()
        .int()
        .min(1)
        .max(1_000_000_000)
        .optional()
        .describe(
          'Impressions at which an unanswered question counts toward the faq-unanswered finding (default 20)',
        ),
      overlap: z
        .number()
        .min(0.3)
        .max(1)
        .optional()
        .describe(
          'Token overlap at which two queries are merged into one question (default 0.6)',
        ),
      checkPages: z
        .boolean()
        .optional()
        .describe(
          'Fetch each briefed page and check whether its H2/H3s or paragraphs match the key words of each question',
        ),
    }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const high = input.highImpressions ?? 20
      const {
        rows: fetched,
        gaps,
        notes,
      } = await fetchRows(ctx, {
        site: input.site,
        window: w,
        dimensions: ['query', 'page'],
        maxRows: input.maxRows,
        searchType: input.searchType,
      })
      const rows = fetched.filter((r) => r.impressions > 0 && r.position >= 1)
      if (rows.length !== fetched.length)
        gaps.push(
          'Rows without positive impressions or a usable position were excluded. Check the source metrics before drafting answers.',
        )
      const brief = buildFaqBrief(
        rows.map((r) => ({
          query: r.query ?? '',
          page: r.page ?? '',
          clicks: r.clicks,
          impressions: r.impressions,
          position: r.position,
        })),
        {
          pages: input.pages,
          questionsPerPage: input.questionsPerPage,
          minImpressions: input.minImpressions,
          overlap: input.overlap,
        },
      )
      const sampleOnly = !rows.length || gaps.length > 0
      const out = [...gaps]
      if (sampleOnly && rows.length)
        out.push(
          'The query sample is incomplete. Low-click questions and variants can be missing. The brief shows sampled questions and withholds findings. Try a shorter window or a higher maxRows.',
        )
      const method = [
        ...notes,
        'Questions come from queries that are question-shaped (3+ words and start with a question word or end in "?"), 7+ words long, or classified as AI-agent by the same heuristic as the agent query report. Search Console hides rare queries, so long questions are under-counted.',
        'Templates suggest wording without calling a model. Edit it to match how your readers ask.',
      ]
      const findings: Finding[] = []
      const fetchFailures: { page: string; code: string }[] = []
      const pages = []
      const fetcher = input.checkPages ? new AiFetcher(ctx.network) : undefined
      for (const p of brief.pages) {
        let check:
          | { checked: false }
          | { checked: true; faqSchema: boolean; clipped?: boolean }
          | { checked: false; error: string } = { checked: false }
        let answers: (AnswerCheck | null)[] = p.questions.map(() => null)
        if (fetcher) {
          try {
            const t = await pageText(fetcher, p.page)
            answers = p.questions.map((q) => {
              if (!q.keyTokens.length) return null
              const match = checkAnswer(q.keyTokens, t)
              return !match.answered && t.clipped ? null : match
            })
            if (t.clipped)
              out.push(
                'At least one page exceeded a heading or text limit. Unmatched questions and the unanswered count are unknown for clipped pages.',
              )
            check = {
              checked: true,
              faqSchema: t.faqSchema,
              ...(t.clipped ? { clipped: true } : {}),
            }
          } catch (error) {
            const code = failure(error).code
            fetchFailures.push({ page: p.page, code })
            check = { checked: false, error: code }
          }
        }
        const questions = p.questions.map((q, i) => ({
          ...q,
          answered: answers[i]?.answered ?? null,
          matchedIn: answers[i]?.matchedIn ?? null,
          matchedText: answers[i]?.matchedText ?? '',
          missingTokens: answers[i]?.missingTokens ?? [],
        }))
        const unanswered = questions.filter(
          (q) => q.answered === false && q.impressions >= high,
        )
        if (!sampleOnly && unanswered.length >= 3)
          findings.push(
            finding(
              'faq-unanswered',
              p.page,
              `${unanswered.length} questions with ${high}+ impressions had no key word match in a checked subheading or text block: ${unanswered
                .slice(0, 5)
                .map((q) => `"${q.question}" (${q.impressions})`)
                .join(', ')}.`,
              'Open the page and look for each question. Where the answer is missing or buried, add an H2 or H3 using the suggested wording with a direct two or three sentence answer under it, then recheck the queries in four weeks.',
            ),
          )
        pages.push({
          ...p,
          check,
          unanswered:
            check.checked &&
            !check.clipped &&
            questions.every((q) => q.answered !== null)
              ? questions.filter((q) => q.answered === false).length
              : null,
          questions,
        })
      }
      if (input.checkPages) {
        method.push(
          FETCHED_HTML_ONLY,
          'A match requires one H2/H3 or text block with all key words for one or two terms, otherwise at least three quarters. Checks use main content after excluding navigation, footers and explicit hiding attributes. Checks sample up to 300 headings of 200 characters and 3000 text blocks of 1000 characters. Verify matches and misses manually. Wording alone cannot establish answer quality.',
        )
        if (fetchFailures.length)
          out.push(
            `${fetchFailures.length} page(s) lacked a usable direct HTML response. Inspect fetchFailures and retry after resolving the issue. Answer checks and unanswered counts are unknown for these pages.`,
          )
      } else
        method.push(
          'Pages were not fetched, so answers were not checked. Set checkPages to true to check each page and get faq-unanswered findings.',
        )
      if (rows.length && !brief.pages.length)
        out.push(
          'No question-shaped, long or agent-like queries met the impression minimum in this window.',
        )
      const hiddenQuestions = pages.reduce(
        (sum, p) => sum + p.hiddenQuestions,
        0,
      )
      const hidden = brief.pagesWithQuestions - pages.length
      method.push(
        'Unanswered counts apply only to displayed questions on checked pages. Question impressions include all eligible groups on each page. A wording match cannot establish answer quality.',
      )
      if (hidden || hiddenQuestions)
        method.push(
          `Display limits hid ${hidden} eligible pages and ${hiddenQuestions} questions on the displayed pages. Raise pages or questionsPerPage to review them.`,
        )
      const result = report(
        'search.faq-brief',
        {
          site: input.site,
          startDate: w.startDate,
          endDate: w.endDate,
          sampleOnly,
          observedRows: rows.length,
          hidden,
          hiddenQuestions,
          queries: brief.queries,
          candidateQueries: brief.candidateQueries,
          pagesWithQuestions: brief.pagesWithQuestions,
          pages,
          fetchFailures,
        },
        out,
        findings,
        method,
      )
      if (!rows.length) {
        result.coverage.status = 'unavailable'
        result.coverage.reasons.push(
          'No usable Search Console rows were available for this request. That is not proof of zero traffic; check the property, dates, and permissions.',
        )
      }
      return result
    },
  }),
]
