import { z } from 'zod'
import { failure, GwgError, report, webUrl } from '../model.js'
import { reviewAnswers } from './competitor-answers.js'
import { reviewPages } from './competitor-pages.js'
import { hostMatches } from './deep-offsite-links.js'
import { normalizeDomain } from './keywords.js'
import { day, isoDay, type RunContext } from './shared.js'

const snapshot = z.string().regex(/^snapshot-[a-z0-9-]{1,70}$/i)
const label = (max: number) => z.string().trim().min(1).max(max)
export const competitorReview = z
  .strictObject({
    source: label(120),
    date: day,
    market: label(120).describe(
      'One location, language and device for the whole sample',
    ),
    queries: z
      .array(
        z.strictObject({
          keyword: label(80),
          priority: z
            .number()
            .int()
            .min(1)
            .max(5)
            .describe('Business priority supplied by you. 5 is highest.'),
          results: z
            .array(
              z.strictObject({
                position: z.number().int().min(1).max(10),
                url: label(1024),
              }),
            )
            .max(10),
          question: label(300).optional(),
          answerSnapshot: snapshot.optional(),
          pageSnapshot: snapshot.optional(),
        }),
      )
      .min(1)
      .max(30),
  })
  .describe(
    'Offline only. Supply dated organic results and optional local evidence. Omit paid settings and checkPages.',
  )

type Review = z.infer<typeof competitorReview>
function invalid(message: string): never {
  throw new GwgError('INVALID_INPUT', message)
}

function ranking(rows: Review['queries'][number]['results']) {
  const positions = new Set<number>()
  const urls = new Set<string>()
  return rows
    .map(({ position, url }) => {
      const page = new URL(webUrl(url))
      if (
        page.search ||
        url.includes('#') ||
        url.includes('?') ||
        page.href.length > 1024
      )
        invalid(
          'Use clean public ranking URLs without query strings or fragments. Omit parameter-dependent pages.',
        )
      const domain = normalizeDomain(page.hostname)
      if (positions.has(position) || urls.has(page.href))
        invalid('Record each organic position and URL only once per keyword.')
      positions.add(position)
      urls.add(page.href)
      return { position, url: page.href, domain }
    })
    .sort((a, b) => a.position - b.position)
}

const advice: Record<string, string> = {
  answerFirst: 'Test a direct, sourced answer in the opening paragraph.',
  questionHeadings:
    'Check whether a question heading would help readers find the answer.',
  schemaTypes:
    'Check which visible facts qualify for markup and validate any change.',
  freshness:
    'Verify the facts and show the actual review date if the page was updated.',
  author:
    'Identify who wrote or reviewed the answer and show relevant expertise.',
  citations: 'Check the claims and link to the primary evidence behind them.',
  listsOrTables:
    'Test a list of steps or a table if the question calls for a comparison.',
  citationReadiness:
    'Review the underlying citation-readiness checks before editing.',
  wordCount:
    'Check which buyer questions remain unanswered. Avoid a word-count target.',
}

export async function reviewCompetitors(
  input: Review,
  target: string,
  domains: string[],
  terms: string[],
  ctx: RunContext,
) {
  const date = new Date(`${input.date}T00:00:00Z`)
  if (
    !Number.isFinite(date.getTime()) ||
    isoDay(date) !== input.date ||
    input.date > isoDay(ctx.now ?? new Date())
  )
    invalid('Use an actual observation date through today (UTC).')
  if (
    domains.some((d, i) =>
      domains.some((other, j) => i !== j && hostMatches(d, other)),
    )
  )
    invalid(
      'Use distinct domains. A parent and its subdomain would count the same result twice.',
    )
  const seen = new Set<string>()
  const rows = input.queries.map((q) => {
    const keyword = q.keyword.replace(/\s+/g, ' ').toLowerCase()
    if (seen.has(keyword) || !terms.includes(keyword))
      invalid(
        'Use one review row per listed keyword. Check spelling and duplicates.',
      )
    seen.add(keyword)
    if ((q.pageSnapshot || q.answerSnapshot) && !q.question)
      invalid(
        'Include the exact question for each saved page or AI comparison.',
      )
    const results = ranking(q.results)
    const best = (domain: string) =>
      results.find((r) => hostMatches(r.domain, domain)) ?? null
    const own = best(target)
    const rival =
      results.find((row) =>
        domains.some((d) => d !== target && hostMatches(row.domain, d)),
      ) ?? null
    return {
      keyword,
      priority: q.priority,
      results,
      own,
      rival,
      question: q.question ?? null,
      pageSnapshot: q.pageSnapshot ?? null,
      answerSnapshot: q.answerSnapshot ?? null,
      pages: null as Awaited<ReturnType<typeof reviewPages>> | null,
      answers: null as Awaited<ReturnType<typeof reviewAnswers>> | null,
      missing: [] as string[],
    }
  })
  const frequency = domains
    .map((domain) => {
      const observed = rows.filter((row) => row.results.length)
      const hits = observed.flatMap(
        (row) => row.results.find((r) => hostMatches(r.domain, domain)) ?? [],
      )
      return {
        domain,
        queriesObserved: observed.length,
        queriesFound: hits.length,
        top3: hits.filter((r) => r.position <= 3).length,
      }
    })
    .sort(
      (a, b) =>
        b.queriesFound - a.queriesFound ||
        b.top3 - a.top3 ||
        a.domain.localeCompare(b.domain),
    )

  const missingQueries = terms.filter(
    (k) => !rows.some((row) => row.keyword === k && row.results.length),
  )
  const gaps: string[] = []
  if (missingQueries.length)
    gaps.push(
      'Some keywords lack observations and are excluded from frequency counts.',
    )
  if (rows.some((r) => r.results.length > 0 && r.results.length < 10))
    gaps.push(
      'Some result lists contain fewer than ten positions. Only supplied ranks are known.',
    )
  for (const row of rows) {
    const { answerSnapshot, pageSnapshot, question, own, rival } = row
    if (answerSnapshot && question) {
      try {
        row.answers = await reviewAnswers(
          answerSnapshot,
          question,
          domains,
          ctx,
        )
        if (!row.answers.matchedSamples)
          row.missing.push('No usable matching citation samples.')
        if (
          row.answers.snapshotCoverage !== 'complete' ||
          row.answers.matchedSamples < row.answers.expectedSamples
        )
          row.missing.push('Check the saved answer limitations.')
      } catch (error) {
        row.missing.push(
          `Answer comparison unavailable (${failure(error).code}).`,
        )
      }
    }
    if (pageSnapshot && question) {
      if (!own || !rival)
        row.missing.push('Page comparison requires both ranked URLs.')
      else
        try {
          row.pages = await reviewPages(
            pageSnapshot,
            question,
            own.url,
            rival.url,
            ctx,
          )
          if (!row.pages.matched || row.pages.limitations.length)
            row.missing.push('Check the saved page comparison and its scope.')
        } catch (error) {
          row.missing.push(
            `Page comparison unavailable (${failure(error).code}).`,
          )
        }
    }
  }
  if (rows.some((r) => r.missing.length))
    gaps.push(
      'Some requested snapshot evidence is missing or limited. Inspect rows before acting.',
    )
  const actions = rows
    .flatMap((row, i) => {
      const { own, rival, keyword, priority, pages, answers } = row
      if (!own || !rival || rival.position >= own.position) return []
      const gap = pages?.matched ? pages.gaps[0] : undefined
      const cited = answers?.domains.find((d) =>
        hostMatches(rival.domain, d.domain),
      )?.citedSamples
      return [
        {
          keyword,
          priority,
          own,
          rival,
          evidence: `/data/rows/${i}`,
          gap: gap ?? null,
          rivalDomainCitedSamples: answers?.matchedSamples
            ? (cited ?? null)
            : null,
          matchedCitationSamples: answers?.matchedSamples ?? null,
          expectedCitationSamples: answers?.expectedSamples ?? null,
          pageCompared: pages?.matched ?? false,
          confidence:
            'Observed in supplied ranks only. Check the buyer question and evidence before editing.',
          action:
            (gap ? advice[gap] : undefined) ??
            'Compare the two pages against the same buyer question before proposing edits.',
          citationCheck: cited
            ? 'Inspect the cited passages and their sources. A domain citation may refer to a different page.'
            : null,
          verify:
            'Keep the market fixed. Recheck both URLs and positions and compare your organic clicks and selected conversion event after the edit.',
        },
      ]
    })
    .sort(
      (a, b) =>
        b.priority - a.priority ||
        a.rival.position - b.rival.position ||
        a.keyword.localeCompare(b.keyword),
    )
  const result = report(
    'competitors.monitor',
    {
      mode: 'review',
      provider: 'supplied',
      costUsd: 0,
      savedBaseline: false,
      target,
      domains,
      terms,
      scope: { date: input.date, market: input.market, source: input.source },
      frequency,
      missingQueries,
      rows,
      actions,
      next: actions[0] ?? null,
      nextCheck: actions.length
        ? null
        : 'No paired ranks showed a rival ahead. Check coverage before collecting another sample.',
    },
    gaps,
    [],
    [
      'Each domain counts once per observed keyword, including subdomains. No match means unknown outside this sample.',
      'Only paired ranks with a rival ahead qualify. Sort by supplied priority descending, best rival position ascending, then keyword. Buyer identity, demand and revenue are unknown.',
      'Snapshot dates and audiences can differ. Page signals and cited domains are separate observations. Neither explains the ranking, proves a claim or establishes referral traffic.',
    ],
  )
  if (!frequency[0]?.queriesObserved) result.coverage.status = 'unavailable'
  return result
}
