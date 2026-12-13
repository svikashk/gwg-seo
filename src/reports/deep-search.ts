import { z } from 'zod'
import { type Finding, GwgError, report } from '../model.js'
import {
  type Audience,
  CLASSIFIER_DEFAULTS,
  classifyQuery,
  SIGNALS,
} from './deep-search-classify.js'
import { buildTopics } from './deep-search-topics.js'
import {
  analyzeQueryFile,
  diagnosticRow,
  queryThresholds,
} from './query-file.js'
import { queryReview, queryReviewReport } from './query-review-report.js'
import { cmp, fetchRows, finding, pct, type Row, totals } from './search-lib.js'
import {
  define,
  type ReportDefinition,
  resolveWindow,
  round,
  site,
  window,
} from './shared.js'

const rowCap = z
  .number()
  .int()
  .min(1)
  .max(10000)
  .optional()
  .describe('Search Console query+page rows to read (default 5000)')
const searchType = z.enum(['web', 'image', 'video', 'news']).optional()
const base = { site, ...window, maxRows: rowCap, searchType }
const limit = z.number().int().min(1).max(500).optional()
const minImpressions = z.number().int().min(1).max(1_000_000_000).optional()

type QueryAgg = {
  query: string
  clicks: number
  impressions: number
  weighted: number
  pages: Map<string, { clicks: number; impressions: number }>
}
function byQuery(rows: Row[]) {
  const map = new Map<string, QueryAgg>()
  for (const r of rows) {
    const q = r.query ?? ''
    const a = map.get(q) ?? {
      query: q,
      clicks: 0,
      impressions: 0,
      weighted: 0,
      pages: new Map(),
    }
    a.clicks += r.clicks
    a.impressions += r.impressions
    a.weighted += r.position * r.impressions
    if (r.page) {
      const p = a.pages.get(r.page) ?? { clicks: 0, impressions: 0 }
      p.clicks += r.clicks
      p.impressions += r.impressions
      a.pages.set(r.page, p)
    }
    map.set(q, a)
  }
  return [...map.values()]
}

const agentQueries = define({
  id: 'search.agent-queries',
  category: 'search',
  requires: ['google-search-console'],
  description:
    'Classify Search Console query patterns as human-like, agent-like or uncertain using wording and click signals. Review page shares or score wording offline against two reviewer files. Patterns cannot identify who searched.',
  schema: z.strictObject({
    ...base,
    site: site
      .optional()
      .describe(
        'Search Console property for live reads. Omit for offline review.',
      ),
    sourceCsv: z
      .string()
      .min(1)
      .max(2_000_000)
      .optional()
      .describe(
        'Classify one local export offline. CSV or TSV with Query, optional Page, Clicks, Impressions. Keep volume estimates in query-only lists. Omit site and review.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .max(9999)
      .optional()
      .describe(
        'Zero-based first distinct query for the local file, in input order.',
      ),
    includeQueries: z
      .boolean()
      .optional()
      .describe(
        'Include private query text in diagnostic rows only on explicit request. Live Search Console results also have legacy query previews.',
      ),
    review: queryReview
      .optional()
      .describe('Offline wording review. No Google access. Omit live options.'),
    limit,
    minImpressions: minImpressions.describe(
      'Minimum page impressions for the agent-share page table (default 50)',
    ),
    agentThreshold: z.number().min(0).max(20).optional(),
    humanThreshold: z.number().min(-10).max(20).optional(),
  }),
  run: async (input, ctx) => {
    if (input.review) {
      if (
        Object.entries(input).some(
          ([key, value]) =>
            key !== 'review' && key !== 'limit' && value !== undefined,
        )
      )
        throw new GwgError(
          'INVALID_INPUT',
          'For offline review supply only review and an optional display limit.',
        )
      return queryReviewReport(input.review, input.limit ?? 50)
    }
    let options: ReturnType<typeof queryThresholds>
    try {
      options = queryThresholds(input)
    } catch {
      throw new GwgError(
        'INVALID_INPUT',
        'Choose humanThreshold strictly below agentThreshold.',
      )
    }
    const top = input.limit ?? 50
    if (input.sourceCsv !== undefined) {
      const allowed = new Set([
        'sourceCsv',
        'offset',
        'limit',
        'includeQueries',
        'agentThreshold',
        'humanThreshold',
      ])
      if (
        Object.entries(input).some(
          ([k, v]) => v !== undefined && !allowed.has(k),
        )
      )
        throw new GwgError(
          'INVALID_INPUT',
          'For offline classification omit site, dates, live options and review. Use sourceCsv with optional offset, limit, includeQueries or thresholds.',
        )
      const offset = input.offset ?? 0
      let analysis: ReturnType<typeof analyzeQueryFile>
      try {
        analysis = analyzeQueryFile(input.sourceCsv, {
          ...options,
          includeQueries: input.includeQueries,
        })
      } catch (e) {
        throw new GwgError(
          'INVALID_INPUT',
          e instanceof Error ? e.message : 'Check the local query export.',
        )
      }
      const { rows, gaps, ...result } = analysis
      if (offset >= rows.length)
        throw new GwgError(
          'INVALID_INPUT',
          'Offset is outside this file. Start with offset 0 and use nextOffset from each result.',
        )
      const slice = rows.slice(offset, offset + top)
      const nextOffset =
        offset + slice.length < rows.length ? offset + slice.length : null
      return report(
        'search.agent-queries',
        {
          mode: 'file',
          costUsd: 0,
          scope: 'supplied-file',
          sampleOnly: true,
          ...result,
          offset,
          nextOffset,
          hidden: rows.length - slice.length,
          rows: slice,
        },
        gaps,
        [],
        [
          'The supplied file is a sample. Coverage describes file processing only. Labels estimate wording patterns and cannot identify a visitor or its source. Volume is separate from Search Console impressions.',
          'Record points to the first data row per exact query. Identical measurements for a repeated key count once. A missing value leaves the corresponding query total unknown. Summary counts use the entire file.',
          'The wording comparison uses default thresholds. Custom thresholds affect the diagnostic only. Never use click-adjusted labels to assign groups for a click comparison.',
          input.includeQueries
            ? 'Treat this result as private. It includes the original query wording.'
            : 'Query text is omitted. Set includeQueries only for a private output.',
        ],
      )
    }
    if (!input.site || input.offset !== undefined)
      throw new GwgError(
        'INVALID_INPUT',
        'Use site for a Google read without offset, sourceCsv for a local file or review for independent scoring.',
      )
    const w = resolveWindow(input, ctx)
    const minImpr = input.minImpressions ?? 50
    const { rows, notes, gaps } = await fetchRows(ctx, {
      site: input.site,
      window: w,
      dimensions: ['query', 'page'],
      maxRows: input.maxRows,
      searchType: input.searchType,
    })
    const queries = byQuery(rows).map((q) => ({
      ...q,
      verdict: classifyQuery(
        q.query,
        { clicks: q.clicks, impressions: q.impressions },
        options,
      ),
    }))
    const audiences: Audience[] = ['human', 'uncertain', 'agent']
    const byAudience = Object.fromEntries(
      audiences.map((a) => {
        const list = queries.filter((q) => q.verdict.audience === a)
        const clicks = list.reduce((s, q) => s + q.clicks, 0)
        const impressions = list.reduce((s, q) => s + q.impressions, 0)
        return [
          a,
          {
            queries: list.length,
            clicks: round(clicks),
            impressions: round(impressions),
            ctr: impressions ? round(clicks / impressions, 4) : null,
          },
        ]
      }),
    ) as Record<
      Audience,
      {
        queries: number
        clicks: number
        impressions: number
        ctr: number | null
      }
    >
    const all = totals(rows)
    const agentShare = all.impressions
      ? byAudience.agent.impressions / all.impressions
      : 0
    // Default thresholds match the audience filter, even when this diagnostic
    // was run with a custom threshold. Isolate the click effect separately.
    const wordingOnly = {
      queries: 0,
      clicks: 0,
      impressions: 0,
      agentImpressionShare: null as number | null,
      defaultThreshold: CLASSIFIER_DEFAULTS.agentThreshold,
      changedByClickSignals: 0,
    }
    for (const q of queries) {
      const text = classifyQuery(q.query).audience
      if (text === 'agent') {
        wordingOnly.queries++
        wordingOnly.clicks += q.clicks
        wordingOnly.impressions += q.impressions
      }
      if (
        (text === 'agent') !==
        (classifyQuery(q.query, q).audience === 'agent')
      )
        wordingOnly.changedByClickSignals++
    }
    if (all.impressions)
      wordingOnly.agentImpressionShare = round(
        wordingOnly.impressions / all.impressions,
        3,
      )
    const signalCounts = new Map<string, number>()
    for (const q of queries)
      for (const s of q.verdict.signals)
        signalCounts.set(s.id, (signalCounts.get(s.id) ?? 0) + 1)

    const topAgent = queries
      .filter((q) => q.verdict.audience === 'agent')
      .sort((a, b) => b.impressions - a.impressions || cmp(a.query, b.query))
      .slice(0, top)
      .map((q) => ({
        query: q.query.slice(0, 500),
        score: q.verdict.score,
        signals: q.verdict.signals.map((s) => s.id),
        clicks: round(q.clicks),
        impressions: round(q.impressions),
        position: round(q.impressions ? q.weighted / q.impressions : 0),
        pages: [...q.pages]
          .sort(
            (a, b) => b[1].impressions - a[1].impressions || cmp(a[0], b[0]),
          )
          .slice(0, 5)
          .map(([page, m]) => ({ page, impressions: round(m.impressions) })),
      }))
    const topUncertain = queries
      .filter((q) => q.verdict.audience === 'uncertain')
      .sort((a, b) => b.impressions - a.impressions || cmp(a.query, b.query))
      .slice(0, Math.min(top, 25))
      .map((q) => ({
        query: q.query.slice(0, 500),
        score: q.verdict.score,
        signals: q.verdict.signals.map((s) => s.id),
        impressions: round(q.impressions),
      }))

    const verdictOf = new Map(queries.map((q) => [q.query, q.verdict.audience]))
    const pageMap = new Map<
      string,
      {
        impressions: number
        agent: number
        clicks: number
        agentQueries: number
      }
    >()
    for (const r of rows) {
      if (!r.page) continue
      const p = pageMap.get(r.page) ?? {
        impressions: 0,
        agent: 0,
        clicks: 0,
        agentQueries: 0,
      }
      p.impressions += r.impressions
      p.clicks += r.clicks
      if (verdictOf.get(r.query ?? '') === 'agent') {
        p.agent += r.impressions
        p.agentQueries++
      }
      pageMap.set(r.page, p)
    }
    const pages = [...pageMap]
      .filter(([, p]) => p.impressions >= minImpr && p.agent > 0)
      .map(([page, p]) => ({
        page,
        impressions: round(p.impressions),
        agentImpressions: round(p.agent),
        agentShare: round(p.agent / p.impressions, 5),
        agentQueries: p.agentQueries,
        clicks: round(p.clicks),
      }))
      .sort(
        (a, b) =>
          b.agentShare - a.agentShare ||
          b.agentImpressions - a.agentImpressions ||
          cmp(a.page, b.page),
      )
      .slice(0, top)

    const recordOf = new Map<string, number>()
    for (const [i, r] of rows.entries())
      if (r.query && !recordOf.has(r.query)) recordOf.set(r.query, i + 1)
    const diagnostic = queries.slice(0, top).map((q) =>
      diagnosticRow(
        {
          record: recordOf.get(q.query) ?? 0,
          query: q.query,
          clicks: q.clicks,
          impressions: q.impressions,
          pairs: q.pages.size,
          volume: null,
        },
        true,
        { ...options, includeQueries: input.includeQueries },
      ),
    )
    const findings: Finding[] = []
    if (all.impressions && agentShare >= 0.5)
      findings.push(
        finding(
          'agent-traffic-dominant',
          input.site,
          `${pct(agentShare)} of impressions in the read rows come from queries with agent-like patterns (${byAudience.agent.queries} queries, ${byAudience.agent.clicks} clicks).`,
          'Spot-check the top agent-like queries. Compare the unfiltered report with audience "human" to see how sensitive CTR and position are to the classification.',
        ),
      )
    for (const p of pages
      .filter((x) => {
        const raw = pageMap.get(x.page)
        return raw && raw.agent / raw.impressions >= 0.8
      })
      .slice(0, 25))
      findings.push(
        finding(
          'agent-research-page',
          p.page,
          `${pct(p.agentShare)} of this page's ${p.impressions} impressions come from ${p.agentQueries} agent-like queries.`,
          'Review the query patterns and check crawler logs separately for observed fetches. Check that facts, prices and dates are current in the HTML.',
        ),
      )

    const result = report(
      'search.agent-queries',
      {
        site: input.site,
        startDate: w.startDate,
        endDate: w.endDate,
        mode: 'live',
        scope: 'returned-query-page-pairs',
        basis: 'wording-and-clicks',
        observedRows: rows.length,
        hidden: queries.length - diagnostic.length,
        rows: diagnostic,
        thresholds: options,
        sampleOnly: Boolean(gaps.length),
        searchType: input.searchType ?? 'web',
        signalCatalog: SIGNALS,
        totals: { all, ...byAudience },
        wordingOnly,
        agentImpressionShare: all.impressions ? round(agentShare, 3) : null,
        humanOnly: {
          ...byAudience.human,
          note: 'This estimate counts human-like queries only. The human filter on other reports includes uncertain queries.',
        },
        signalFrequency: [...signalCounts]
          .sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))
          .map(([signal, queries]) => ({ signal, queries })),
        topAgentQueries: topAgent,
        topUncertainQueries: topUncertain,
        pagesByAgentShare: pages,
      },
      [
        ...gaps,
        ...(gaps.length && rows.length
          ? [
              'Agent share findings withheld for an incomplete sample. Shorten the period or increase maxRows before comparing audiences.',
            ]
          : []),
      ],
      gaps.length ? [] : findings,
      [
        ...notes,
        'The diagnostic rows show distinct queries in first-observed order. Record refers to the first usable pair. The display limit does not change totals. The CSV omits query text unless includeQueries is true.',
        'wordingOnly uses the default audience filter on these query pairs. changedByClickSignals counts queries that cross its default agent threshold after adding click signals. Custom thresholds affect the diagnostic only.',
        'Classification is a heuristic built from query wording and click patterns; Google does not label automated queries. Review uncertain queries before acting.',
        'Rows are query+page pairs, so anonymized queries are not included in these totals.',
      ],
    )
    if (!rows.length) result.coverage.status = 'unavailable'
    return result
  },
})

const topicMap = define({
  id: 'search.topic-map',
  category: 'search',
  requires: ['google-search-console'],
  description:
    'Cluster Search Console queries and pages into topics (TF-IDF over query words and page paths, deterministic). Per topic: pages, queries, clicks, impressions, position. Flags thin topics, demand without a dedicated page, and topics split across pages.',
  schema: z.strictObject({
    ...base,
    limit,
    minImpressions: minImpressions.describe(
      'Minimum topic impressions before a topic is flagged (default 100)',
    ),
    similarity: z
      .number()
      .min(0.1)
      .max(0.95)
      .optional()
      .describe('Cosine similarity needed to join a topic (default 0.35)'),
    maxQueries: z
      .number()
      .int()
      .min(10)
      .max(3000)
      .optional()
      .describe('Queries clustered, by impressions (default 1500)'),
  }),
  run: async (input, ctx) => {
    const w = resolveWindow(input, ctx)
    const { rows, gaps, notes } = await fetchRows(ctx, {
      site: input.site,
      window: w,
      dimensions: ['query', 'page'],
      maxRows: input.maxRows,
      searchType: input.searchType,
    })
    const usable = rows.filter(
      (r) =>
        r.query?.trim() &&
        r.page?.trim() &&
        r.impressions > 0 &&
        r.position >= 1,
    )
    if (usable.length !== rows.length)
      gaps.push(
        'Rows without query, page, impressions or a usable position were excluded.',
      )
    const built = buildTopics(usable, {
      similarity: input.similarity ?? 0.35,
      maxQueries: input.maxQueries ?? 1500,
      minImpressions: input.minImpressions ?? 100,
    })
    const top = input.limit ?? 100
    // A missing query or landing page can reverse share, fit and average position.
    // A short display or one opaque URL does not remove other observations.
    const sampleOnly =
      gaps.length > 0 ||
      built.omittedQueries > 0 ||
      built.summary.unclustered > 0 ||
      !built.topics.length
    const topics = built.topics
      .slice(0, top)
      .map((t) => (sampleOnly ? { ...t, flags: [] } : t))
    if (sampleOnly)
      gaps.push(
        'Topic flags and findings were withheld because the query or page mix is incomplete. Check row quality and unclustered queries, narrow the dates or raise maxRows or maxQueries. A larger display limit alone cannot recover missing inputs.',
      )
    const findings: Finding[] = []
    for (const t of topics) {
      const url = t.pages[0]?.page ?? input.site
      if (t.flags.includes('thin'))
        findings.push(
          finding(
            'topic-thin',
            url,
            `Topic "${t.label}" has ${t.impressions} impressions with one page holding at least 5% of them. Topic average position is ${t.position}.`,
            'Check whether that page fully covers the topic queries listed, and whether supporting pages or internal links would help.',
          ),
        )
      if (t.flags.includes('no-dedicated-page'))
        findings.push(
          finding(
            'topic-without-page',
            url,
            `Topic "${t.label}" has ${t.impressions} impressions. URL paths with at least 10% share showed little word overlap with the queries (best page fit ${t.bestPageFit}).`,
            'Search the topic queries yourself. If the ranking page only mentions the topic in passing, consider a dedicated page.',
          ),
        )
      if (t.flags.includes('split'))
        findings.push(
          finding(
            'topic-split',
            url,
            `Topic "${t.label}" splits impressions across ${t.splitPages} pages with 20%+ share each.`,
            'Compare intent of the competing pages. Merge, differentiate, or link them so one page clearly owns the topic.',
          ),
        )
    }
    const result = report(
      'search.topic-map',
      {
        site: input.site,
        startDate: w.startDate,
        endDate: w.endDate,
        method: built.method,
        sampleOnly,
        observedRows: usable.length,
        hidden: built.topics.length - topics.length,
        omittedQueries: built.omittedQueries,
        flagsWithheld: sampleOnly,
        summary: sampleOnly
          ? { ...built.summary, thin: null, split: null, noDedicatedPage: null }
          : built.summary,
        topics,
      },
      [
        ...gaps,
        ...built.reasons,
        ...(built.topics.length > top
          ? [
              `Showing ${top} of ${built.topics.length} topics. Summary counts cover all clustered topics.`,
            ]
          : []),
        ...(findings.length > 300
          ? [
              'Showing only the first 300 findings. Check individual topic flags for additional matches.',
            ]
          : []),
      ],
      findings.slice(0, 300),
      [
        ...notes,
        'Topics use shared query and URL words. Synonyms can form separate topics. Each label uses the leading query. Top queries and pages show up to ten entries each. URL fit measures wording only. Verify content and search intent manually.',
      ],
    )
    if (!built.topics.length) result.coverage.status = 'unavailable'
    return result
  },
})

export const reports: ReportDefinition[] = [agentQueries, topicMap]
