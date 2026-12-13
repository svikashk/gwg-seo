import { z } from 'zod'
import { ga4Rows, googleErrorStatus, type SearchFilter } from '../google.js'
import { type Finding, GwgError, type Report, report } from '../model.js'
import { LocalStore } from '../store.js'
import { assistant } from './ai-sources.js'
import { withAudienceInput } from './deep-search-audience.js'
import { classifyIntent, toPrompt } from './query-prompts.js'
import {
  cannibalization,
  ctrGaps,
  decay,
  quickWins,
  strikingDistance,
} from './search-analysis.js'
import {
  type ConversionInput,
  clickDrivers,
  conversionInput,
  conversionWeights,
  latestCompleted,
  queryBreakdown,
  queryGroups,
  seasonality,
} from './search-diagnostics.js'
import { forecast } from './search-forecast.js'
import {
  aggregate,
  change,
  cmp,
  compare,
  ctrCurve,
  curveTable,
  fetchRows,
  finding,
  group,
  median,
  pct,
  type Row,
  type Segment,
  segmenter,
  tokens,
  totals,
  type Window,
} from './search-lib.js'
import {
  addDays,
  day,
  daysBetween,
  define,
  isoDay,
  previousWindow,
  property,
  type RunContext,
  ratio,
  resolveWindow,
  round,
  site,
  window,
} from './shared.js'

const MATCHED =
  'Changes by key compare only rows observed in both windows. Missing rows can reflect filtering or row caps.'
const limit = z.number().int().min(1).max(1000).optional()
const rowCap = z
  .number()
  .int()
  .min(1)
  .max(10000)
  .optional()
  .describe('Search Console rows to read per request (default 5000)')
const searchType = z.enum(['web', 'image', 'video', 'news']).optional()
const base = { site, ...window, maxRows: rowCap, searchType }
const minImpressions = z.number().int().min(1).max(1_000_000_000).optional()
const pattern = z.string().min(1).max(300)
const segments = z
  .array(z.strictObject({ name: z.string().min(1).max(80), pattern }))
  .max(50)
  .optional()
  .describe(
    'Named page-URL regexes; first match wins. Defaults to first path directory.',
  )
const month = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .optional()

const HEURISTIC =
  'Thresholds are heuristics computed from this property’s own data, not forecasts of clicks or rankings.'
const NOT_CAUSAL =
  'Timing coincidence is not proof of cause. Seasonality, site changes, tracking, and SERP layout also move these numbers.'

function regex(source: string, name = 'pattern') {
  try {
    return new RegExp(source, 'i')
  } catch {
    throw new GwgError(
      'INVALID_INPUT',
      `${name} is not a valid regular expression.`,
    )
  }
}
function checkSegments(list: Segment[] | undefined) {
  for (const s of list ?? []) regex(s.pattern, `segment ${s.name}`)
  return segmenter(list)
}
function latestDay(ctx: RunContext) {
  return addDays(isoDay(ctx.now ?? new Date()), -3)
}
function windowMeta(w: Window) {
  return {
    startDate: w.startDate,
    endDate: w.endDate,
    days: daysBetween(w.startDate, w.endDate),
  }
}
/** Equal before/after windows around an event day, shortened to available data. */
function eventWindows(
  eventDate: string,
  requested: number,
  ctx: RunContext,
  label: string,
  endDate = eventDate,
) {
  if (
    !z.iso.date().safeParse(eventDate).success ||
    !z.iso.date().safeParse(endDate).success ||
    endDate < eventDate ||
    daysBetween(eventDate, endDate) > 120
  )
    throw new GwgError(
      'INVALID_DATE',
      'Use valid rollout dates in order spanning at most 120 days.',
    )
  const reasons: string[] = []
  const available = daysBetween(addDays(endDate, 1), latestDay(ctx))
  if (available < 1)
    throw new GwgError(
      'INVALID_DATE',
      `No post-${label} data is available yet; Search Console lags about three days.`,
    )
  let days = requested
  if (available < days) {
    reasons.push(
      `Only ${available} post-${label} days are available; both windows were shortened to match.`,
    )
    days = available
  }
  return {
    days,
    reasons,
    before: {
      startDate: addDays(eventDate, -days),
      endDate: addDays(eventDate, -1),
    },
    after: {
      startDate: addDays(endDate, 1),
      endDate: addDays(endDate, days),
    },
  }
}
type EventWindows = ReturnType<typeof eventWindows>
type EventScope = { site: string; searchType?: z.infer<typeof searchType> }

// Read the whole calendar once, including the rollout for context. Only a
// single valid daily observation can count toward a comparison window.
async function eventTimeline(
  ctx: RunContext,
  input: EventScope,
  e: EventWindows,
  filters?: SearchFilter[],
) {
  const window = { startDate: e.before.startDate, endDate: e.after.endDate }
  const daily = await fetchRows(ctx, {
    ...input,
    window,
    dimensions: ['date'],
    maxRows: 400,
    filters,
  })
  const reasons = [...daily.reasons]
  const unique = new Map<string, Row | null>()
  for (const row of daily.rows) {
    const date = row.date
    if (
      !date ||
      date < window.startDate ||
      date > window.endDate ||
      !z.iso.date().safeParse(date).success
    )
      continue
    unique.set(date, unique.has(date) ? null : row)
  }
  const rows = [...unique.values()].filter((r): r is Row => r !== null)
  if (rows.length !== daily.rows.length)
    reasons.push(
      'Repeated, invalid or out-of-range daily observations were excluded, including every copy of a repeated date.',
    )
  const sample = (win: Window) =>
    rows.filter(
      (r) => r.date && r.date >= win.startDate && r.date <= win.endDate,
    )
  const before = sample(e.before),
    after = sample(e.after)
  const missing = (win: Window) =>
    Array.from({ length: e.days }, (_, i) => addDays(win.startDate, i)).filter(
      (day) => !unique.get(day),
    )
  const missingDays = { before: missing(e.before), after: missing(e.after) }
  const complete =
    before.length === e.days &&
    after.length === e.days &&
    daily.rows.length < 400
  if (!complete)
    reasons.push(
      'Incomplete daily series. Comparisons and findings are withheld until each day in both windows has one observation and the daily read is below its row limit.',
    )
  return { rows, before, after, missingDays, complete, reasons }
}

// An empty cohort has no observed count. Keep a measured zero but do
// not assign a position or a click-through rate without impressions.
function eventTotals(rows: Row[]) {
  if (!rows.length)
    return { clicks: null, impressions: null, ctr: null, position: null }
  const t = totals(rows)
  return t.impressions ? t : { ...t, ctr: null, position: null }
}
function eventChange(before: Row[], after: Row[]) {
  const a = totals(before),
    b = totals(after)
  const delta = change(a, b)
  return a.impressions && b.impressions
    ? delta
    : { ...delta, ctr: null, position: null }
}
// Each page or device should occur once in a window-level dimension read.
// Exclude ambiguous keys rather than summing repeated provider rows.
function eventKeys(rows: Row[], key: 'page' | 'device', reasons: string[]) {
  const unique = new Map<string, Row | null>()
  for (const r of rows) {
    const value = r[key]
    if (!value?.trim()) continue
    unique.set(value, unique.has(value) ? null : r)
  }
  const kept = [...unique.values()].filter((r): r is Row => r !== null)
  if (kept.length !== rows.length)
    reasons.push(
      `Empty or repeated ${key} keys were excluded from the affected window.`,
    )
  return kept
}

type PageScope = { filters: SearchFilter[]; urls?: Set<string> }
async function eventPages(
  ctx: RunContext,
  input: EventScope & { maxRows?: number },
  e: EventWindows,
  scopes: PageScope[],
) {
  const cap = input.maxRows ?? 5000
  const reasons = [...e.reasons, MATCHED, NOT_CAUSAL]
  const missingBefore = new Set<string>(),
    missingAfter = new Set<string>()
  const before: Row[] = [],
    after: Row[] = []
  let complete = true,
    readBefore = 0,
    readAfter = 0,
    checked = 0,
    atLimit = false
  for (const scope of scopes) {
    if (readBefore >= cap || readAfter >= cap) break
    const pageRead = (window: Window, remaining: number) =>
      fetchRows(ctx, {
        ...input,
        window,
        filters: scope.filters,
        dimensions: ['page'],
        maxRows: remaining,
      })
    const [timeline, b, a] = await Promise.all([
      eventTimeline(ctx, input, e, scope.filters),
      pageRead(e.before, cap - readBefore),
      pageRead(e.after, cap - readAfter),
    ])
    checked++
    reasons.push(...timeline.reasons, ...b.reasons, ...a.reasons)
    complete &&= timeline.complete
    for (const day of timeline.missingDays.before) missingBefore.add(day)
    for (const day of timeline.missingDays.after) missingAfter.add(day)
    readBefore += b.rows.length
    readAfter += a.rows.length
    atLimit ||= readBefore >= cap || readAfter >= cap
    const keep = (r: Row) => !scope.urls || scope.urls.has(r.page ?? '')
    const scopedBefore = b.rows.filter(keep),
      scopedAfter = a.rows.filter(keep)
    if (
      scopedBefore.length !== b.rows.length ||
      scopedAfter.length !== a.rows.length
    ) {
      reasons.push(
        'Unexpected URLs outside the requested filter batch were excluded. Its daily coverage could not be confirmed.',
      )
      complete = false
    }
    before.push(...scopedBefore)
    after.push(...scopedAfter)
  }
  if (atLimit)
    reasons.push(
      'Page row limit reached. Totals and movement describe only the matched sample. Use fewer URLs or increase maxRows before prioritizing losses.',
    )
  if (checked < scopes.length)
    reasons.push(
      'Row limit reached before all URL filters were checked. Later batches were skipped on both sides.',
    )
  reasons.push(
    'Daily checks cover the requested scope in each checked batch. A complete scope cannot establish daily observations for every individual page.',
  )
  const bb = eventKeys(before, 'page', reasons),
    aa = eventKeys(after, 'page', reasons)
  const matchedPages = compare(bb, aa, (r) => r.page)
  const matched = new Set(matchedPages.map((row) => row.key))
  const seen = new Set(
    [...before, ...after].flatMap((r) => (r.page ? [r.page] : [])),
  )
  const oneWindowOnly = [
    ...new Set([...bb, ...aa].map((r) => r.page as string)),
  ]
    .filter((u) => !matched.has(u))
    .sort()
  if (oneWindowOnly.length)
    reasons.push(
      `${oneWindowOnly.length} pages had a usable row in only one window. They are excluded from both matched totals.`,
    )
  if (oneWindowOnly.length > 500)
    reasons.push('Only the first 500 one-sided page addresses are shown.')
  const data = {
    matchedPages: matched.size,
    oneWindowOnly: oneWindowOnly.slice(0, 500),
    oneWindowOnlyCount: oneWindowOnly.length,
    rowsAtLimit: atLimit,
    filterBatches: { checked, requested: scopes.length },
    daysObserved: {
      before: e.days - missingBefore.size,
      after: e.days - missingAfter.size,
    },
    missingDays: {
      before: [...missingBefore].sort(),
      after: [...missingAfter].sort(),
    },
    dailyComplete: complete,
  }
  return {
    pages: complete ? matchedPages : [],
    data,
    reasons,
    seen,
    before: bb.filter((r) => matched.has(r.page ?? '')),
    after: aa.filter((r) => matched.has(r.page ?? '')),
  }
}
function done(
  id: string,
  data: unknown,
  reasons: string[],
  findings: Finding[] = [],
  empty = false,
): Report {
  const r = report(id, data, reasons, findings)
  if (empty) {
    r.coverage.status = 'unavailable'
    r.coverage.reasons.push(
      'There were no usable or comparable Search Console observations. Check the property, dates, permissions and row limits before inferring zero traffic.',
    )
  }
  return r
}

/* ---------------------------- overview ---------------------------- */

type OverviewInput = {
  site: string
  startDate?: string
  endDate?: string
  maxRows?: number
  searchType?: 'web' | 'image' | 'video' | 'news'
  top?: number
}
async function computeOverview(input: OverviewInput, ctx: RunContext) {
  const w = resolveWindow(input, ctx),
    p = previousWindow(w),
    top = input.top ?? 20
  const opts = {
    site: input.site,
    maxRows: input.maxRows,
    searchType: input.searchType,
  }
  const [dc, dp, qc, qp, pc, pp] = await Promise.all([
    fetchRows(ctx, { ...opts, window: w, dimensions: ['date'] }),
    fetchRows(ctx, { ...opts, window: p, dimensions: ['date'] }),
    fetchRows(ctx, { ...opts, window: w, dimensions: ['query'] }),
    fetchRows(ctx, { ...opts, window: p, dimensions: ['query'] }),
    fetchRows(ctx, { ...opts, window: w, dimensions: ['page'] }),
    fetchRows(ctx, { ...opts, window: p, dimensions: ['page'] }),
  ])
  const current = totals(dc.rows),
    previous = totals(dp.rows)
  const pages = compare(pp.rows, pc.rows, (r) => r.page)
  const queries = compare(qp.rows, qc.rows, (r) => r.query)
  const byClicks = (rows: Row[], key: 'query' | 'page', list: typeof pages) => {
    const deltas = new Map(list.map((item) => [item.key, item.change.clicks]))
    return aggregate(rows, (r) => r[key])
      .slice(0, top)
      .map((item) => ({ ...item, clicksChange: deltas.get(item.key) ?? null }))
  }
  const complete = [dc, dp].every(
    (f) =>
      f.rows.length === w.days &&
      new Set(f.rows.map((r) => r.date)).size === w.days,
  )
  const data = {
    site: input.site,
    daysObserved: { current: dc.rows.length, previous: dp.rows.length },
    window: windowMeta(w),
    previousWindow: windowMeta(p),
    totals: {
      current,
      previous,
      change: complete ? change(previous, current) : null,
    },
    topQueries: byClicks(qc.rows, 'query', queries),
    topPages: byClicks(pc.rows, 'page', pages),
    movers: {
      pagesUp: pages.filter((x) => x.change.clicks > 0).slice(0, top),
      pagesDown: pages.filter((x) => x.change.clicks < 0).slice(0, top),
      queriesUp: queries.filter((x) => x.change.clicks > 0).slice(0, top),
      queriesDown: queries.filter((x) => x.change.clicks < 0).slice(0, top),
    },
  }
  const reasons = [
    ...(complete
      ? []
      : [
          'Date series incomplete. Window changes require every day in both windows.',
        ]),
    ...dc.reasons,
    ...dp.reasons,
    ...pp.reasons,
    ...qp.reasons,
    MATCHED,
    ...qc.reasons,
    ...pc.reasons,
    'Totals come from the date dimension; query and page tables omit anonymized queries, so they do not sum to the totals.',
  ]
  return { data, reasons, empty: !dc.rows.length && !qc.rows.length }
}

/* ---------------------------- narrative ---------------------------- */

function narrate(data: Awaited<ReturnType<typeof computeOverview>>['data']) {
  const { current, previous, change: c } = data.totals
  if (!c)
    return [
      'At least one date window was incomplete. Check reporting lag and row limits before measuring a traffic change.',
    ]
  const num = (n: number) => Math.round(n).toLocaleString('en-US')
  const dir = (n: number, up: string, down: string) =>
    n > 0 ? up : n < 0 ? down : 'held steady'
  const paragraphs: string[] = []
  paragraphs.push(
    `From ${data.window.startDate} to ${data.window.endDate}, ${data.site} received ${num(current.clicks)} clicks from ${num(current.impressions)} impressions in Google Search. ` +
      `Clicks ${dir(c.clicks, 'rose', 'fell')}${c.clicks ? ` by ${num(Math.abs(c.clicks))}` : ''}${c.clicksPct !== null && c.clicks ? ` (${Math.abs(c.clicksPct)}%)` : ''} compared with the previous ${data.window.days} days, ` +
      `and impressions ${dir(c.impressions, 'rose', 'fell')}${c.impressions ? ` by ${num(Math.abs(c.impressions))}` : ''}.`,
  )
  paragraphs.push(
    `Average CTR was ${pct(current.ctr)} (previously ${pct(previous.ctr)}). Average position was ${current.position} (previously ${previous.position}); a lower number means higher placement.`,
  )
  const up = data.movers.pagesUp[0],
    down = data.movers.pagesDown[0]
  if (up || down)
    paragraphs.push(
      [
        up
          ? `The largest page gain was ${up.key}, up ${num(up.change.clicks)} clicks.`
          : '',
        down
          ? `The largest page loss was ${down.key}, down ${num(Math.abs(down.change.clicks))} clicks.`
          : '',
      ]
        .filter(Boolean)
        .join(' '),
    )
  const q = data.topQueries[0]
  if (q)
    paragraphs.push(
      `The top query by clicks was "${q.key}" with ${num(q.clicks)} clicks at an average position of ${q.position}.`,
    )
  paragraphs.push(
    'These are observations from Search Console. Check the movers against recent site changes before deciding what caused them.',
  )
  return paragraphs
}

/* ---------------------------- AI sources --------------------------- */

const AI_FILTER =
  'chatgpt\\.com|openai\\.com|perplexity|claude\\.ai|gemini\\.google|bard\\.google|copilot|deepseek|meta\\.ai|you\\.com|phind|grok\\.com|mistral'
/** GA4 default channel group for sessions from AI assistants. */
export const AI_CHANNEL = 'AI Assistant'

type Ga4Row = Record<string, string | number>
/**
 * Compare GWG's referrer-list matching with GA4's own "AI Assistant" default
 * channel group. `gwgRows` are sessionSource (+ any other dimension) rows from
 * the source-list query; `channelRows` and `previousChannelRows` are
 * sessionSource rows already filtered to the AI Assistant channel.
 */
export function reconcileAiChannel(
  gwgRows: Ga4Row[],
  channelRows: Ga4Row[],
  previousChannelRows: Ga4Row[] = [],
) {
  const key = (v: unknown) =>
    String(v ?? '')
      .trim()
      .toLowerCase()
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  const bySource = (rows: Ga4Row[]) => {
    const m = new Map<
      string,
      { sessions: number; engagedSessions: number; keyEvents: number }
    >()
    for (const r of rows) {
      const k = key(r.sessionSource)
      const a = m.get(k) ?? { sessions: 0, engagedSessions: 0, keyEvents: 0 }
      a.sessions += n(r.sessions)
      a.engagedSessions += n(r.engagedSessions)
      a.keyEvents += n(r.keyEvents)
      m.set(k, a)
    }
    return m
  }
  const gwg = new Map(
    [...bySource(gwgRows)].filter(([s]) => assistant(s) !== undefined),
  )
  const ch = bySource(channelRows)
  const before = bySource(previousChannelRows)
  const total = (m: typeof ch) =>
    [...m.values()].reduce((s, x) => s + x.sessions, 0)
  const sources = [...ch]
    .map(([source, m]) => ({
      source,
      assistant: assistant(source) ?? null,
      ...m,
      keyEvents: round(m.keyEvents, 2),
      inSourceList: gwg.has(source),
    }))
    .sort((a, b) => b.sessions - a.sessions || cmp(a.source, b.source))
  const sessions = total(ch),
    previousSessions = total(before)
  const channel = {
    name: AI_CHANNEL,
    available: ch.size > 0,
    sessions,
    engagedSessions: sources.reduce((s, x) => s + x.engagedSessions, 0),
    keyEvents: round(
      sources.reduce((s, x) => s + x.keyEvents, 0),
      2,
    ),
    previousSessions,
    sessionsChange: sessions - previousSessions,
    bySource: sources,
  }
  const gwgSessions = total(gwg)
  const both = [...gwg.keys()].filter((s) => ch.has(s)).sort()
  const onlySourceList = [...gwg]
    .filter(([s]) => !ch.has(s))
    .map(([source, m]) => ({
      source,
      assistant: assistant(source) ?? null,
      sessions: m.sessions,
    }))
    .sort((a, b) => b.sessions - a.sessions || cmp(a.source, b.source))
  const onlyChannel = sources
    .filter((x) => !gwg.has(x.source))
    .map((x) => ({ source: x.source, sessions: x.sessions }))
  const list = (l: { source: string }[]) =>
    l.length ? l.map((x) => x.source).join(', ') : 'none'
  const line = channel.available
    ? `Source list: ${gwgSessions} sessions; GA4 ${AI_CHANNEL} channel: ${sessions} sessions (difference ${gwgSessions - sessions}). Only in the source list: ${list(onlySourceList)}. Only in the GA4 channel: ${list(onlyChannel)}.`
    : `Source list: ${gwgSessions} sessions; GA4 reported no ${AI_CHANNEL} channel rows for this property and window.`
  return {
    channel,
    reconciliation: {
      sourceListSessions: gwgSessions,
      channelSessions: sessions,
      difference: gwgSessions - sessions,
      sourcesInBoth: both,
      onlyInSourceList: onlySourceList,
      onlyInChannel: onlyChannel,
      line,
    },
  }
}
/* ------------------------------ intents ---------------------------- */

const COMMUNITY: [string, RegExp][] = [
  ['reddit', /\breddit\b/i],
  ['forum', /\b(forums?|quora|community|discord|stack ?overflow)\b/i],
  ['reviews', /\b(reviews?|ratings?|testimonials?)\b/i],
  ['comparison', /\b(vs\.?|versus|compare|comparison|compared)\b/i],
  ['best', /\b(best|top)\b/i],
  ['alternatives', /\b(alternatives?|competitors?|similar to)\b/i],
  ['experience', /\b(worth it|experience|honest|legit|scam|pros and cons)\b/i],
]
const LOCAL_MODIFIERS: [string, RegExp][] = [
  ['near me', /\bnear ?me\b|\bnearby\b|\bclose to me\b/i],
  ['open now', /\bopen (now|today)\b/i],
  ['directions', /\bdirections?\b|\bhow to get to\b/i],
  [
    'postcode',
    /\b(?:zip(?: code)? |postcode |in |near )\d{5}\b|\b\d{5}-\d{4}\b|\b[a-z]{1,2}\d[a-z\d]? ?\d[a-z]{2}\b/i,
  ],
]

export { classifyIntent, toPrompt } from './query-prompts.js'

/* ------------------------------ templates -------------------------- */

export function template(page: string) {
  try {
    const parts = new URL(page).pathname.split('/').filter(Boolean)
    if (parts.length < 2) return parts.length ? '/*' : '/'
    return `/${parts[0]}/${parts
      .slice(1)
      .map(() => '*')
      .join('/')}`
  } catch {
    return undefined
  }
}

/* ----------------------------- top fixes --------------------------- */

type Action = {
  rank: number
  type: 'quick-win' | 'ctr-gap' | 'decay' | 'cannibalization'
  target: string
  query?: string
  score: number
  evidence: string
  action: string
  verify: string
}
type FixInput = {
  site: string
  startDate?: string
  endDate?: string
  maxRows?: number
  searchType?: 'web' | 'image' | 'video' | 'news'
  minImpressions?: number
  conversions?: ConversionInput
}
async function computeTopFixes(input: FixInput, ctx: RunContext, max: number) {
  const w = resolveWindow(input, ctx),
    p = previousWindow(w),
    min = input.minImpressions ?? 50
  const weight = conversionWeights(input.conversions, w)
  const opts = {
    site: input.site,
    maxRows: input.maxRows,
    searchType: input.searchType,
  }
  const [qp, pc, pp] = await Promise.all([
    fetchRows(ctx, { ...opts, window: w, dimensions: ['query', 'page'] }),
    fetchRows(ctx, { ...opts, window: w, dimensions: ['page'] }),
    fetchRows(ctx, { ...opts, window: p, dimensions: ['page'] }),
  ])
  const actions: Omit<Action, 'rank'>[] = []
  const pool = weight ? qp.rows.length : 200
  const seen = new Set<string>()
  for (const r of quickWins(qp.rows, min, pool).rows) {
    seen.add(`${r.query}\n${r.page}`)
    actions.push({
      type: 'quick-win',
      target: r.page,
      query: r.query,
      score: r.clickGap,
      evidence: `"${r.query}" at position ${r.position}, CTR ${pct(r.ctr)} vs site median ${pct(r.siteMedianCtr)} at that position, ${r.impressions} impressions.`,
      action:
        'Rewrite the title and meta description to answer this query directly.',
      verify:
        'Search the query, compare the live snippet with competitors, then measure CTR after 28 days with search.before-after.',
    })
  }
  for (const r of ctrGaps(qp.rows, min, 0.5, pool).rows) {
    if (seen.has(`${r.query}\n${r.page}`)) continue
    actions.push({
      type: 'ctr-gap',
      target: r.page,
      query: r.query,
      score: r.clickGap,
      evidence: `"${r.query}": CTR ${pct(r.ctr)} is ${r.ctrRatio}x the site median ${pct(r.expectedCtr)} at position ${r.position}, ${r.impressions} impressions.`,
      action:
        'Check the results page for features (AI overview, video, shopping) and match the snippet to intent.',
      verify:
        'Inspect the live results page for this query before editing; SERP features can explain low CTR.',
    })
  }
  for (const r of decay(pp.rows, pc.rows, 10, 25, weight ? pc.rows.length : 100)
    .rows)
    actions.push({
      type: 'decay',
      target: r.page,
      score: r.lostClicks,
      evidence: `Clicks fell from ${r.before.clicks} to ${r.after.clicks} (${r.dropPct}%), position change ${r.positionChange}.`,
      action:
        'Review the page for outdated content and compare it with pages now ranking above it.',
      verify:
        'Run search.page-queries for this URL to see which queries dropped.',
    })
  for (const r of cannibalization(qp.rows, 0.1, min, 100).rows)
    actions.push({
      type: 'cannibalization',
      target: r.pages.map((x) => x.page).join(' | '),
      query: r.query,
      score: 0,
      evidence: `${r.pages.length} pages split ${r.impressions} impressions for "${r.query}".`,
      action:
        'Decide which page should own the query; consolidate or differentiate the others.',
      verify:
        'Confirm the pages serve the same intent before merging or redirecting.',
    })
  const ranked = actions
    .map((a) => ({
      ...a,
      conversion:
        weight && a.type !== 'cannibalization'
          ? weight(a.target, a.score)
          : null,
    }))
    .sort(
      (a, b) =>
        (b.conversion?.weightedScore ?? -1) -
          (a.conversion?.weightedScore ?? -1) ||
        b.score - a.score ||
        cmp(a.target, b.target),
    )
  return {
    window: w,
    conversionRanking: input.conversions
      ? {
          goal: input.conversions.goal,
          minSessions: input.conversions.minSessions ?? 30,
          eligibleActions: ranked.filter((a) => a.conversion).length,
          formula:
            'Click score times the share of supplied organic sessions that converted on that landing page. Exact URLs only. Unmeasured actions follow the eligible set in click-score order.',
        }
      : null,
    actions: ranked.slice(0, max).map((a, i) => ({ rank: i + 1, ...a })),
    available: actions.length,
    reasons: [
      ...qp.reasons,
      ...pc.reasons,
      ...pp.reasons,
      MATCHED,
      HEURISTIC,
      'Score uses click shortfall against the site CTR curve or measured clicks lost for decay. Split impressions alone provide no click estimate and receive a zero priority score. Signals can overlap across actions.',
      ...(weight
        ? [
            'Conversion rates are supplied landing-page context. Search clicks and sessions differ. These scores cannot establish keyword conversions, attribution or incremental lift.',
          ]
        : []),
    ],
    empty: !qp.rows.length && !pc.rows.length,
  }
}

/* ------------------------------- reports --------------------------- */

const range = (a: number, b: number) => z.number().min(a).max(b)
type KeywordList = { name: string; keywords: string[]; updatedAt?: string }
const shapeRow = (r: Row) => ({
  query: r.query ?? '',
  clicks: r.clicks,
  impressions: r.impressions,
  ctr: round(r.ctr, 4),
  position: round(r.position, 2),
})

const definitions = [
  forecast,
  define({
    id: 'search.overview',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Clicks, impressions, CTR, and position for a window versus the previous equal window, with top queries, top pages, and the biggest movers.',
    schema: z.strictObject({
      ...base,
      top: z.number().int().min(1).max(100).optional(),
    }),
    run: async (input, ctx) => {
      const o = await computeOverview(input, ctx)
      return done(
        'search.overview',
        o.data,
        o.reasons,
        o.data.movers.pagesDown
          .slice(0, 5)
          .map((x) =>
            finding(
              'page-clicks-down',
              x.key,
              `Clicks fell from ${x.before.clicks} to ${x.after.clicks}. Impressions moved from ${x.before.impressions} to ${x.after.impressions} and CTR from ${pct(x.before.ctr)} to ${pct(x.after.ctr)}.`,
              'Open the page and run search.page-queries to see which queries moved.',
            ),
          ),
        o.empty,
      )
    },
  }),
  define({
    id: 'search.quick-wins',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Query and page pairs at average positions 4-10 whose CTR is below this site’s own median CTR for that position.',
    schema: z.strictObject({ ...base, minImpressions, limit }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['query', 'page'],
      })
      const q = quickWins(
        f.rows,
        input.minImpressions ?? 50,
        input.limit ?? 100,
      )
      const reasons = [...f.reasons, HEURISTIC]
      if (!q.curve.size)
        reasons.push(
          'Too few rows per position to compute a CTR curve, so no row could be judged.',
        )
      return done(
        'search.quick-wins',
        {
          site: input.site,
          window: windowMeta(w),
          ctrCurve: curveTable(q.curve),
          total: q.total,
          rows: q.rows,
        },
        reasons,
        q.rows
          .slice(0, 25)
          .map((r) =>
            finding(
              'quick-win',
              r.page,
              `"${r.query}" at position ${r.position} has CTR ${pct(r.ctr)} vs median ${pct(r.siteMedianCtr)}.`,
              'Search the query, compare your snippet with the results around it, then rewrite the title or description if it does not match intent.',
            ),
          ),
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.striking-distance',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Query and page pairs ranking just off page one (default average position 11-20) with meaningful impressions.',
    schema: z.strictObject({
      ...base,
      minPosition: range(1, 100).optional(),
      maxPosition: range(1, 100).optional(),
      minImpressions,
      limit,
    }),
    run: async (input, ctx) => {
      const lo = input.minPosition ?? 11,
        hi = input.maxPosition ?? 20
      if (lo > hi)
        throw new GwgError(
          'INVALID_INPUT',
          'minPosition must not exceed maxPosition.',
        )
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['query', 'page'],
      })
      const rows = strikingDistance(f.rows, lo, hi, input.minImpressions ?? 50)
      const kept = rows.slice(0, input.limit ?? 100)
      return done(
        'search.striking-distance',
        {
          site: input.site,
          window: windowMeta(w),
          criteria: { minPosition: lo, maxPosition: hi },
          total: rows.length,
          rows: kept,
        },
        [...f.reasons, HEURISTIC],
        kept
          .slice(0, 25)
          .map((r) =>
            finding(
              'striking-distance',
              r.page,
              `"${r.query}" averages position ${r.position} with ${r.impressions} impressions.`,
              'Check whether the page fully covers the query intent and has internal links from related pages.',
            ),
          ),
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.page-two',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Pages whose impression-weighted average position is 10-20, with the queries that drive their impressions.',
    schema: z.strictObject({ ...base, minImpressions, limit }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const [pages, qp] = await Promise.all([
        fetchRows(ctx, { ...input, window: w, dimensions: ['page'] }),
        fetchRows(ctx, { ...input, window: w, dimensions: ['query', 'page'] }),
      ])
      const byPage = group(qp.rows, (r) => r.page)
      const rows = pages.rows
        .filter(
          (r) =>
            r.position >= 10 &&
            r.position <= 20 &&
            r.impressions >= (input.minImpressions ?? 100),
        )
        .sort(
          (a, b) =>
            b.impressions - a.impressions || cmp(a.page ?? '', b.page ?? ''),
        )
        .slice(0, input.limit ?? 100)
        .map((r) => ({
          page: r.page ?? '',
          clicks: r.clicks,
          impressions: r.impressions,
          ctr: round(r.ctr, 4),
          position: round(r.position, 2),
          topQueries: [...(byPage.get(r.page ?? '') ?? [])]
            .sort(
              (a, b) =>
                b.impressions - a.impressions ||
                cmp(a.query ?? '', b.query ?? ''),
            )
            .slice(0, 10)
            .map(shapeRow),
        }))
      return done(
        'search.page-two',
        { site: input.site, window: windowMeta(w), rows },
        [
          ...pages.reasons,
          ...qp.reasons,
          'A page average blends many queries; check the query list before acting.',
        ],
        rows
          .slice(0, 25)
          .map((r) =>
            finding(
              'page-two',
              r.page,
              `Average position ${r.position} across ${r.impressions} impressions.`,
              'Compare the page with the top three results for its main query and note what they cover that it does not.',
            ),
          ),
        !pages.rows.length,
      )
    },
  }),
  define({
    id: 'search.ctr-gaps',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Builds this site’s CTR-by-position curve, then lists query and page pairs whose CTR is below a fraction of it.',
    schema: z.strictObject({
      ...base,
      minImpressions,
      factor: range(0.05, 1)
        .optional()
        .describe('Flag rows below factor x median CTR (default 0.5)'),
      limit,
    }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['query', 'page'],
      })
      const g = ctrGaps(
        f.rows,
        input.minImpressions ?? 50,
        input.factor ?? 0.5,
        input.limit ?? 100,
      )
      const reasons = [
        ...f.reasons,
        HEURISTIC,
        'Low CTR can be caused by SERP features, brand effects, or intent mismatch rather than the snippet.',
      ]
      if (g.uncovered)
        reasons.push(
          `${g.uncovered} rows sat at positions without enough samples to set an expectation.`,
        )
      return done(
        'search.ctr-gaps',
        {
          site: input.site,
          window: windowMeta(w),
          ctrCurve: curveTable(g.curve),
          total: g.total,
          rows: g.rows,
        },
        reasons,
        g.rows
          .slice(0, 25)
          .map((r) =>
            finding(
              'ctr-gap',
              r.page,
              `"${r.query}": CTR ${pct(r.ctr)} at position ${r.position}, ${r.ctrRatio}x the site median.`,
              'Look at the live results page for SERP features and competing snippets before rewriting.',
            ),
          ),
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.cannibalization',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Queries where two or more of your pages each take a meaningful share of impressions.',
    schema: z.strictObject({
      ...base,
      minShare: range(0.01, 0.5)
        .optional()
        .describe('Minimum impression share per page (default 0.1)'),
      minImpressions,
      limit,
    }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['query', 'page'],
      })
      const c = cannibalization(
        f.rows,
        input.minShare ?? 0.1,
        input.minImpressions ?? 50,
        input.limit ?? 100,
      )
      return done(
        'search.cannibalization',
        {
          site: input.site,
          window: windowMeta(w),
          total: c.total,
          rows: c.rows,
        },
        [
          ...f.reasons,
          'Several pages ranking for one query is often fine (for example sitelinks or different intents). Treat these as candidates to review.',
        ],
        c.rows
          .slice(0, 25)
          .map((r) =>
            finding(
              'cannibalization',
              r.pages[0]?.page ?? input.site,
              `"${r.query}" splits ${r.impressions} observed impressions across ${r.pages.length} qualifying pages. The top two shares are ${pct(r.pages[0]?.share ?? 0)} and ${pct(r.pages[1]?.share ?? 0)}.`,
              'Search the query and confirm whether both pages appear and serve the same intent before consolidating.',
            ),
          ),
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.decay',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Pages losing clicks versus the previous equal window, and optionally versus the same window a year earlier.',
    schema: z.strictObject({
      ...base,
      minClickLoss: z.number().min(1).max(1_000_000).optional(),
      minDropPct: range(1, 100).optional(),
      yearAgo: z.boolean().optional(),
      limit,
    }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx),
        p = previousWindow(w)
      const [c, b] = await Promise.all([
        fetchRows(ctx, { ...input, window: w, dimensions: ['page'] }),
        fetchRows(ctx, { ...input, window: p, dimensions: ['page'] }),
      ])
      const min = input.minClickLoss ?? 5,
        drop = input.minDropPct ?? 20,
        max = input.limit ?? 100
      const d = decay(b.rows, c.rows, min, drop, max)
      const reasons = [
        ...c.reasons,
        ...b.reasons,
        MATCHED,
        HEURISTIC,
        'Seasonal pages can look like decay against the previous window; use yearAgo to check.',
      ]
      let yoy: ReturnType<typeof decay> | undefined
      let yearWindow: Window | undefined
      const observedYear = new Set<string>()
      const priorPairs = new Map<string, ReturnType<typeof compare>[number]>()
      let priorPrevious: Window | null = null
      if (input.yearAgo) {
        yearWindow = {
          startDate: addDays(w.startDate, -364),
          endDate: addDays(w.endDate, -364),
        }
        priorPrevious = {
          startDate: addDays(p.startDate, -364),
          endDate: addDays(p.endDate, -364),
        }
        const priorRead = async (window: Window) => {
          if (window.startDate < addDays(isoDay(ctx.now ?? new Date()), -480)) {
            reasons.push(
              'A year-ago comparison window starts over 480 days ago and was skipped to reduce retention bias.',
            )
            return []
          }
          try {
            const read = await fetchRows(ctx, {
              ...input,
              window,
              dimensions: ['page'],
            })
            reasons.push(...read.reasons)
            return read.rows
          } catch {
            reasons.push(
              'A year-ago window could not be read. Verify Search Console access and dates before retrying.',
            )
            return []
          }
        }
        const [y, yp] = await Promise.all([
          priorRead(yearWindow),
          priorRead(priorPrevious),
        ])
        reasons.push(
          'Seasonal expectation scales previous clicks by the ratio of the same two windows 52 weeks earlier. Changes in position or content last year can confound this estimate.',
        )
        for (const row of y) if (row.page) observedYear.add(row.page)
        for (const pair of compare(yp, y, (r) => r.page))
          priorPairs.set(pair.key, pair)
        yoy = decay(y, c.rows, min, drop, y.length)
        if (!y.length)
          reasons.push(
            'No year-ago rows were returned. The property may be newer than a year.',
          )
      }
      const both = yoy ? new Set(yoy.rows.map((r) => r.page)) : undefined
      return done(
        'search.decay',
        {
          site: input.site,
          window: windowMeta(w),
          previousWindow: windowMeta(p),
          yearAgoWindow: yearWindow ?? null,
          yearAgoPreviousWindow: priorPrevious,
          total: d.total,
          unmatched: {
            previousOnly: d.previousOnly,
            currentOnly: d.currentOnly,
          },

          rows: d.rows.map((r) => ({
            ...r,
            drivers: clickDrivers(r.before, r.after),
            seasonal: seasonality(
              r.before,
              r.after,
              priorPairs.get(r.page)?.before,
              priorPairs.get(r.page)?.after,
            ),
            alsoDownYearOverYear:
              both && observedYear.has(r.page) ? both.has(r.page) : null,
          })),
          yearOverYear: yoy?.rows.slice(0, max) ?? null,
        },
        reasons,
        d.rows
          .slice(0, 25)
          .map((r) =>
            finding(
              'page-decay',
              r.page,
              `Clicks fell ${r.dropPct}% (${r.before.clicks} to ${r.after.clicks}).`,
              clickDrivers(r.before, r.after)?.verify ??
                'Check impressions and data coverage before revising the page.',
            ),
          ),
        !c.rows.length || !b.rows.length || d.matched === 0,
      )
    },
  }),
  define({
    id: 'search.query-clusters',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Groups queries by their most common shared term (stopwords removed, light stemming) and totals each cluster.',
    schema: z.strictObject({
      ...base,
      exclude: z
        .array(z.string().min(1).max(80))
        .max(50)
        .optional()
        .describe('Terms to ignore, such as your brand'),
      minQueries: z.number().int().min(1).max(1000).optional(),
      limit,
    }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['query'],
      })
      const excluded = new Set((input.exclude ?? []).flatMap((t) => tokens(t)))
      const tokenized = f.rows.map((r) => ({
        row: r,
        terms: tokens(r.query ?? '').filter((t) => !excluded.has(t)),
      }))
      const frequency = new Map<string, number>()
      for (const t of tokenized)
        for (const term of t.terms)
          frequency.set(term, (frequency.get(term) ?? 0) + 1)
      const head = (terms: string[]) =>
        [...terms].sort(
          (a, b) =>
            (frequency.get(b) ?? 0) - (frequency.get(a) ?? 0) || cmp(a, b),
        )[0]
      const clusters = group(tokenized, (t) => head(t.terms) ?? '(unclustered)')
      const rows = [...clusters]
        .map(([term, list]) => ({
          cluster: term,
          queries: list.length,
          ...totals(list.map((x) => x.row)),
          topQueries: list
            .map((x) => x.row)
            .sort(
              (a, b) =>
                b.clicks - a.clicks ||
                b.impressions - a.impressions ||
                cmp(a.query ?? '', b.query ?? ''),
            )
            .slice(0, 10)
            .map(shapeRow),
        }))
        .filter((c) => c.queries >= (input.minQueries ?? 2))
        .sort(
          (a, b) => b.impressions - a.impressions || cmp(a.cluster, b.cluster),
        )
      return done(
        'search.query-clusters',
        {
          site: input.site,
          window: windowMeta(w),
          clusters: rows.length,
          rows: rows.slice(0, input.limit ?? 100),
        },
        [
          ...f.reasons,
          'Clusters are lexical (shared words), not semantic; synonyms land in separate clusters.',
        ],
        [],
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.query-pages',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Which of your pages rank for a query (exact) or a query regex, with each page’s metrics.',
    schema: z.strictObject({
      ...base,
      query: z.string().min(1).max(500).optional(),
      queryRegex: pattern.optional(),
      limit,
    }),
    run: async (input, ctx) => {
      if (!input.query === !input.queryRegex)
        throw new GwgError(
          'INVALID_INPUT',
          'Provide exactly one of query or queryRegex.',
        )
      if (input.queryRegex) regex(input.queryRegex, 'queryRegex')
      const w = resolveWindow(input, ctx)
      const filter: SearchFilter = input.query
        ? { dimension: 'query', operator: 'equals', expression: input.query }
        : {
            dimension: 'query',
            operator: 'includingRegex',
            expression: input.queryRegex ?? '',
          }
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['query', 'page'],
        filters: [filter],
      })
      const rows = [...group(f.rows, (r) => r.query)]
        .map(([query, list]) => ({
          query,
          ...totals(list),
          pages: [...list]
            .sort(
              (a, b) =>
                b.impressions - a.impressions ||
                cmp(a.page ?? '', b.page ?? ''),
            )
            .map((r) => ({
              page: r.page ?? '',
              clicks: r.clicks,
              impressions: r.impressions,
              ctr: round(r.ctr, 4),
              position: round(r.position, 2),
            })),
        }))
        .sort((a, b) => b.impressions - a.impressions || cmp(a.query, b.query))
        .slice(0, input.limit ?? 100)
      return done(
        'search.query-pages',
        { site: input.site, window: windowMeta(w), filter, rows },
        [
          ...f.reasons,
          'Search Console regex uses RE2 syntax; a pattern valid here can still be rejected by Google.',
        ],
        [],
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.page-queries',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'For one page, splits its queries into current wins (top 3), striking distance (4-20), and CTR gaps against the site curve.',
    schema: z.strictObject({
      ...base,
      page: z.string().url().max(4096),
      minImpressions,
      limit,
    }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const [pageRows, siteRows] = await Promise.all([
        fetchRows(ctx, {
          ...input,
          window: w,
          dimensions: ['query'],
          filters: [
            { dimension: 'page', operator: 'equals', expression: input.page },
          ],
        }),
        fetchRows(ctx, { ...input, window: w, dimensions: ['query', 'page'] }),
      ])
      const curve = ctrCurve(siteRows.rows)
      const min = input.minImpressions ?? 10,
        max = input.limit ?? 100
      const sorted = [...pageRows.rows].sort(
        (a, b) =>
          b.impressions - a.impressions || cmp(a.query ?? '', b.query ?? ''),
      )
      const wins = sorted
        .filter((r) => r.position < 3.5 && r.impressions >= min)
        .map(shapeRow)
      const striking = sorted
        .filter(
          (r) => r.position >= 3.5 && r.position <= 20 && r.impressions >= min,
        )
        .map(shapeRow)
      const gaps = sorted
        .filter((r) => r.impressions >= min)
        .flatMap((r) => {
          const e = curve.get(Math.max(1, Math.round(r.position)))
          return e && r.ctr < e.ctr * 0.5
            ? [{ ...shapeRow(r), expectedCtr: round(e.ctr, 4) }]
            : []
        })
      return done(
        'search.page-queries',
        {
          site: input.site,
          page: input.page,
          window: windowMeta(w),
          totals: totals(pageRows.rows),
          wins: wins.slice(0, max),
          strikingDistance: striking.slice(0, max),
          ctrGaps: gaps.slice(0, max),
        },
        [
          ...pageRows.reasons,
          ...siteRows.reasons,
          HEURISTIC,
          'The page filter is an exact URL match; parameter or protocol variants are separate pages.',
        ],
        striking
          .slice(0, 10)
          .map((r) =>
            finding(
              'page-striking-query',
              input.page,
              `"${r.query}" at position ${r.position}, ${r.impressions} impressions.`,
              'Check whether the page answers this query in a heading and the opening paragraph.',
            ),
          ),
        !pageRows.rows.length,
      )
    },
  }),
  define({
    id: 'search.refresh-queue',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Scores pages for a content refresh from lost clicks, striking-distance impressions, and CTR shortfall, and explains each score.',
    schema: z.strictObject({ ...base, limit }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx),
        p = previousWindow(w)
      const [c, b, qp] = await Promise.all([
        fetchRows(ctx, { ...input, window: w, dimensions: ['page'] }),
        fetchRows(ctx, { ...input, window: p, dimensions: ['page'] }),
        fetchRows(ctx, { ...input, window: w, dimensions: ['query', 'page'] }),
      ])
      const lost = new Map(
        compare(b.rows, c.rows, (r) => r.page).map((x) => [
          x.key,
          Math.max(0, -x.change.clicks),
        ]),
      )
      const striking = new Map<string, number>()
      for (const r of strikingDistance(qp.rows, 4, 20, 10))
        striking.set(r.page, (striking.get(r.page) ?? 0) + r.impressions)
      const gap = new Map<string, number>()
      for (const r of ctrGaps(qp.rows, 10, 1, 100000).rows)
        gap.set(r.page, (gap.get(r.page) ?? 0) + r.clickGap)
      const pages = new Set([...lost.keys(), ...striking.keys(), ...gap.keys()])
      const rows = [...pages]
        .map((page) => {
          const components = {
            lostClicks: round(lost.get(page) ?? 0, 1),
            strikingImpressions: round(striking.get(page) ?? 0, 0),
            ctrClickGap: round(gap.get(page) ?? 0, 1),
          }
          const score = Math.max(components.lostClicks, components.ctrClickGap)
          const explanation = [
            components.lostClicks
              ? `${components.lostClicks} clicks lost vs previous window`
              : '',
            components.strikingImpressions
              ? `${components.strikingImpressions} impressions at positions 4-20 (context only)`
              : '',
            components.ctrClickGap
              ? `${components.ctrClickGap} clicks short of the site CTR curve`
              : '',
          ]
            .filter(Boolean)
            .join('; ')
          return { page, score, components, explanation }
        })
        .filter((r) => r.score > 0 || r.components.strikingImpressions > 0)
        .sort(
          (a, b) =>
            b.score - a.score ||
            b.components.strikingImpressions -
              a.components.strikingImpressions ||
            cmp(a.page, b.page),
        )
        .slice(0, input.limit ?? 50)
      return done(
        'search.refresh-queue',
        {
          site: input.site,
          window: windowMeta(w),
          formula:
            'score = max(lostClicks, ctrClickGap). Striking impressions only break ties to avoid counting one query twice.',
          rows,
        },
        [...c.reasons, ...b.reasons, ...qp.reasons, MATCHED, HEURISTIC],
        rows
          .slice(0, 15)
          .map((r) =>
            finding(
              'refresh-candidate',
              r.page,
              r.explanation,
              'Read the page against its top queries and the current top results before rewriting.',
            ),
          ),
        !c.rows.length && !qp.rows.length,
      )
    },
  }),
  define({
    id: 'search.daily-anomalies',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Daily clicks or impressions with anomalies flagged against a rolling median and median absolute deviation.',
    schema: z.strictObject({
      site,
      ...window,
      searchType,
      metric: z.enum(['clicks', 'impressions']).optional(),
      threshold: range(1, 20)
        .optional()
        .describe('Robust z-score threshold (default 3.5)'),
      lookback: z
        .number()
        .int()
        .min(7)
        .max(60)
        .optional()
        .describe('Days in the rolling baseline (default 14)'),
    }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx, 90)
      const f = await fetchRows(ctx, {
        site: input.site,
        searchType: input.searchType,
        window: w,
        dimensions: ['date'],
        maxRows: 1000,
      })
      const metric = input.metric ?? 'clicks',
        lookback = input.lookback ?? 14,
        threshold = input.threshold ?? 3.5
      const byDay = new Map(f.rows.map((r) => [r.date ?? '', r[metric]]))
      const series: { date: string; value: number | null }[] = []
      for (let d = w.startDate; d <= w.endDate; d = addDays(d, 1))
        series.push({ date: d, value: byDay.get(d) ?? null })
      const missing = series.filter((s) => s.value === null).length
      const anomalies = []
      const gaps: { startDate: string; endDate: string; days: number }[] = []
      for (const point of series)
        if (point.value === null) {
          const last = gaps.at(-1)
          if (last && point.date === addDays(last.endDate, 1)) {
            last.endDate = point.date
            last.days++
          } else
            gaps.push({ startDate: point.date, endDate: point.date, days: 1 })
        }
      let flat = 0
      for (let i = lookback; i < series.length; i++) {
        const point = series[i]
        if (!point || point.value === null) continue
        const prior = series
          .slice(i - lookback, i)
          .map((s) => s.value)
          .filter((v): v is number => v !== null)
        if (prior.length < Math.ceil(lookback / 2)) continue
        const m = median(prior),
          mad = median(prior.map((v) => Math.abs(v - m)))
        if (!mad) flat++
        const score = mad
          ? (0.6745 * (point.value - m)) / mad
          : (point.value - m) / Math.sqrt(Math.max(1, m))
        if (Math.abs(score) >= threshold)
          anomalies.push({
            date: point.date,
            value: point.value,
            baselineMedian: m,
            robustZ: mad ? round(score, 2) : null,
            countDeviation: mad ? null : round(score, 2),
            direction: score > 0 ? 'spike' : 'drop',
          })
      }
      const reasons = [
        ...f.reasons,
        'Anomalies are statistical outliers against recent days; they do not identify a cause.',
      ]
      if (missing)
        reasons.push(
          `${missing} days had no row (zero activity or not yet reported).`,
        )
      if (flat)
        reasons.push(
          `${flat} days had zero median absolute deviation. These use (observed minus median) / sqrt(max(1, median)) as a count heuristic.`,
        )
      if (series.length <= lookback)
        reasons.push(
          'The window is not longer than the lookback, so no day could be scored.',
        )
      return done(
        'search.daily-anomalies',
        {
          site: input.site,
          window: windowMeta(w),
          metric,
          lookback,
          threshold,
          series,
          gaps,
          anomalies,
        },
        reasons,
        [
          ...anomalies.map((a) =>
            finding(
              `traffic-${a.direction}`,
              input.site,
              `${a.date}: ${metric} ${a.value} vs baseline median ${a.baselineMedian} (${a.robustZ === null ? `count deviation ${a.countDeviation}` : `robust z ${a.robustZ}`}).`,
              'Check deploy logs, tracking changes, robots or noindex changes, and known Google updates around this date.',
            ),
          ),
          ...gaps
            .filter((g) => g.days >= 2)
            .slice(0, 10)
            .map((g) =>
              finding(
                'traffic-data-gap',
                input.site,
                `No rows from ${g.startDate} to ${g.endDate}. Traffic is unknown for ${g.days} consecutive days.`,
                'Check Search Console reporting lag and property scope. Cross-check logs and indexing before declaring an outage.',
              ),
            ),
        ],
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.segment-trends',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Compares a window with the previous one by URL segment, device and country. Set queryGroups to include brand, category and commercial intent trends.',
    schema: z.strictObject({ ...base, segments, limit, queryGroups }),
    run: async (input, ctx) => {
      const seg = checkSegments(input.segments)
      const w = resolveWindow(input, ctx),
        p = previousWindow(w)
      const [pc, pp, dc, dp, cc, cp] = await Promise.all([
        fetchRows(ctx, { ...input, window: w, dimensions: ['page'] }),
        fetchRows(ctx, { ...input, window: p, dimensions: ['page'] }),
        fetchRows(ctx, { ...input, window: w, dimensions: ['device'] }),
        fetchRows(ctx, { ...input, window: p, dimensions: ['device'] }),
        fetchRows(ctx, { ...input, window: w, dimensions: ['country'] }),
        fetchRows(ctx, { ...input, window: p, dimensions: ['country'] }),
      ])
      const queryReasons: string[] = []
      let querySegments = null
      if (input.queryGroups) {
        const split = queryBreakdown(input.queryGroups)
        try {
          const [before, after] = await Promise.all(
            [p, w].map((window) =>
              fetchRows(ctx, { ...input, window, dimensions: ['query'] }),
            ),
          )
          if (before && after) {
            querySegments = split(before.rows, after.rows)
            queryReasons.push(
              ...before.reasons,
              ...after.reasons,
              'Query groups use literal normalized phrases. Intent is a heuristic. Compare observed query samples only. Each breakdown overlaps the other breakdowns.',
            )
          }
        } catch {
          queryReasons.push(
            'Optional query segments unavailable. Check quota and property access.',
          )
        }
      }
      const max = input.limit ?? 50
      const segs = compare(pp.rows, pc.rows, (r) => seg(r.page)).slice(0, max)
      return done(
        'search.segment-trends',
        {
          site: input.site,
          window: windowMeta(w),
          previousWindow: windowMeta(p),
          segments: segs,
          querySegments,
          devices: compare(dp.rows, dc.rows, (r) => r.device),
          countries: compare(cp.rows, cc.rows, (r) => r.country).slice(0, max),
        },
        [
          ...pc.reasons,
          ...pp.reasons,
          ...dc.reasons,
          ...dp.reasons,
          ...cc.reasons,
          ...cp.reasons,
          ...queryReasons,
          MATCHED,
          'Page rows can be capped or anonymized; segment totals are lower bounds.',
        ],
        segs
          .filter((s) => s.change.clicks < 0)
          .slice(0, 10)
          .map((s) =>
            finding(
              'segment-down',
              input.site,
              `Segment ${s.key}: clicks ${s.before.clicks} to ${s.after.clicks}.`,
              'Run search.decay and filter its rows to this segment to find the pages behind the change.',
            ),
          ),
        !pc.rows.length && !pp.rows.length,
      )
    },
  }),
  define({
    id: 'search.before-after',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Before and after a change date for a list of URLs or a page regex, using equal windows that exclude the change day.',
    schema: z.strictObject({
      site,
      searchType,
      maxRows: rowCap,
      changeDate: day,
      days: z.number().int().min(3).max(90).optional(),
      urls: z.array(z.string().url().max(4096)).min(1).max(500).optional(),
      pageRegex: pattern.optional(),
    }),
    run: async (input, ctx) => {
      if (!input.urls && !input.pageRegex)
        throw new GwgError('INVALID_INPUT', 'Provide urls or pageRegex.')
      if (input.pageRegex) regex(input.pageRegex, 'pageRegex')
      const e = eventWindows(input.changeDate, input.days ?? 28, ctx, 'change')
      const filters: SearchFilter[] = input.pageRegex
        ? [
            {
              dimension: 'page',
              operator: 'includingRegex',
              expression: input.pageRegex,
            },
          ]
        : []
      const set = input.urls ? new Set(input.urls) : undefined
      for (const url of set ?? []) {
        const parsed = new URL(url)
        if (
          !['http:', 'https:'].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password
        )
          throw new GwgError(
            'INVALID_INPUT',
            'Use HTTP or HTTPS page URLs without credentials.',
          )
      }
      // Push exact URLs to Search Console before its click-ordered limit.
      // Split escaped expressions conservatively and bound the request count.
      const scopes: PageScope[] = []
      let batch = new Set<string>()
      let terms: string[] = []
      const flush = () => {
        if (!terms.length) return
        scopes.push({
          urls: batch,
          filters: [
            ...filters,
            {
              dimension: 'page',
              operator: 'includingRegex',
              expression: `^(${terms.join('|')})$`,
            },
          ],
        })
        batch = new Set<string>()
        terms = []
      }
      for (const url of set ?? []) {
        const term = url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (term.length > 3900) {
          flush()
          scopes.push({
            urls: new Set([url]),
            filters: [
              ...filters,
              { dimension: 'page', operator: 'equals', expression: url },
            ],
          })
          continue
        }
        if (terms.join('|').length + term.length > 3900) flush()
        terms.push(term)
        batch.add(url)
      }
      flush()
      if (!scopes.length) scopes.push({ filters })
      if (scopes.length > 32)
        throw new GwgError(
          'INVALID_INPUT',
          'Split long URL lists into smaller runs to stay within 32 filter batches.',
        )
      const { pages, data, before, after, reasons, seen } = await eventPages(
        ctx,
        input,
        e,
        scopes,
      )
      const t = { before: eventTotals(before), after: eventTotals(after) }
      const uncheckedUrls = scopes
        .slice(data.filterBatches.checked)
        .flatMap((scope) => [...(scope.urls ?? [])])
        .sort()
      const unseen = set
        ? [...set]
            .filter((u) => !seen.has(u) && !uncheckedUrls.includes(u))
            .sort()
        : []
      if (unseen.length)
        reasons.push(
          `${unseen.length} requested URLs had no returned rows. Check exact spelling, supplied filters, coverage and skipped batches before interpreting these gaps.`,
        )
      if (pages.length > 500)
        reasons.push(
          'Only the first 500 matched page changes are shown. Totals include all matched pages.',
        )
      return done(
        'search.before-after',
        {
          site: input.site,
          changeDate: input.changeDate,
          before: windowMeta(e.before),
          after: windowMeta(e.after),
          totals: {
            ...t,
            change: pages.length ? eventChange(before, after) : null,
          },
          ...data,
          pages: pages.slice(0, 500),
          unseenUrls: unseen,
          uncheckedUrls,
        },
        reasons,
        [],
        !data.matchedPages,
      )
    },
  }),
  define({
    id: 'search.update-impact',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Compare equal windows outside a ranking rollout. Supply dates or use latestCompleted to discover a finished Google update from the public status feed.',
    schema: z.strictObject({
      site,
      searchType,
      updateDate: z.iso.date().optional(),
      updateEndDate: z.iso.date().optional(),
      latestCompleted: z.boolean().optional(),
      updateName: z.string().min(1).max(120).optional(),
      days: z.number().int().min(3).max(60).optional(),
    }),
    run: async (input, ctx) => {
      if (
        input.latestCompleted
          ? input.updateDate || input.updateEndDate || input.updateName
          : !input.updateDate
      )
        throw new GwgError(
          'INVALID_INPUT',
          'Choose latestCompleted alone or provide updateDate and optional updateEndDate and updateName.',
        )
      const update = input.latestCompleted
        ? await latestCompleted(ctx, latestDay(ctx))
        : {
            start: input.updateDate as string,
            end: (input.updateEndDate ?? input.updateDate) as string,
            name: input.updateName ?? null,
            source: null,
          }
      const e = eventWindows(
        update.start,
        input.days ?? 14,
        ctx,
        'update',
        update.end,
      )
      const o = { site: input.site, searchType: input.searchType }
      const readDevices = async (window: Window) => {
        try {
          return {
            ...(await fetchRows(ctx, { ...o, window, dimensions: ['device'] })),
            available: true,
          }
        } catch (error) {
          const status = googleErrorStatus(error)
          if (
            !(
              status === 408 ||
              status === 429 ||
              (status && status >= 500) ||
              error instanceof TypeError ||
              (error instanceof Error &&
                ['TimeoutError', 'AbortError'].includes(error.name)) ||
              (error instanceof GwgError &&
                ['GOOGLE_RESPONSE', 'GOOGLE_LIMIT'].includes(error.code))
            )
          )
            throw error
          return {
            available: false,
            rows: [],
            reasons: [
              `Device breakdown unavailable for ${window.startDate} through ${window.endDate}. Retry after checking the provider response and quota. Daily totals are independent.`,
            ],
          }
        }
      }
      const [daily, db, da] = await Promise.all([
        eventTimeline(ctx, o, e),
        readDevices(e.before),
        readDevices(e.after),
      ])
      const { before, after, complete } = daily
      const pre = totals(before),
        post = totals(after)
      const devicesBefore = eventKeys(db.rows, 'device', e.reasons)
      const devicesAfter = eventKeys(da.rows, 'device', e.reasons)
      const deviceChanges = compare(
        devicesBefore,
        devicesAfter,
        (r) => r.device,
      )
      const compared = new Set(deviceChanges.map((d) => d.key))
      const devicesOneWindowOnly =
        db.available && da.available
          ? [
              ...new Set(
                [...devicesBefore, ...devicesAfter].flatMap((r) =>
                  r.device && !compared.has(r.device) ? [r.device] : [],
                ),
              ),
            ].sort()
          : []
      if (devicesOneWindowOnly.length)
        e.reasons.push(
          'Devices observed in only one window have no comparable change. See devicesOneWindowOnly.',
        )
      if (complete && (!pre.impressions || !post.impressions))
        e.reasons.push(
          'At least one window has no observed impressions. Rate and position comparisons are withheld.',
        )
      const c =
        complete && pre.impressions && post.impressions
          ? change(pre, post)
          : null
      return done(
        'search.update-impact',
        {
          site: input.site,
          update: {
            date: update.start,
            endDate: update.end,
            name: update.name,
            source: update.source,
          },
          daysObserved: { before: before.length, after: after.length },
          missingDays: daily.missingDays,
          dailyComplete: complete,
          devicesOneWindowOnly,
          deviceReadAvailable: { before: db.available, after: da.available },
          drivers: c ? clickDrivers(pre, post) : null,
          before: windowMeta(e.before),
          after: windowMeta(e.after),
          totals: {
            before: eventTotals(before),
            after: eventTotals(after),
            change: c,
          },
          devices: c ? deviceChanges : [],
          daily: daily.rows
            .map((r) => ({
              date: r.date ?? '',
              clicks: r.clicks,
              impressions: r.impressions,
              position: r.impressions ? round(r.position, 2) : null,
            }))
            .sort((x, y) => cmp(x.date, y.date)),
        },
        [
          ...daily.reasons,
          ...db.reasons,
          ...da.reasons,
          MATCHED,
          ...e.reasons,
          NOT_CAUSAL,
          update.source
            ? 'The Google status feed identifies this completed ranking update in Pacific time. Other updates can overlap the comparison windows.'
            : 'User-supplied rollout dates have no independent verification here.',
        ],
        c &&
          c.clicksPct !== null &&
          Math.abs(post.clicks - pre.clicks) * 10 >= pre.clicks
          ? [
              finding(
                c.clicks < 0 ? 'update-loss' : 'update-gain',
                input.site,
                `Clicks ${c.clicks < 0 ? 'fell' : 'rose'} ${Math.abs(c.clicksPct)}% in the ${e.days} days after ${update.end}.`,
                'Run search.update-winners-losers to see which pages and segments moved, then compare with the same dates last year.',
              ),
            ]
          : [],
        !before.length && !after.length,
      )
    },
  }),
  define({
    id: 'search.update-winners-losers',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Page and segment winners and losers around an update date, with patterns by segment and starting position band.',
    schema: z.strictObject({
      site,
      searchType,
      maxRows: rowCap,
      updateDate: day,
      updateEndDate: z.iso.date().optional(),
      days: z.number().int().min(3).max(60).optional(),
      segments,
      limit,
    }),
    run: async (input, ctx) => {
      const seg = checkSegments(input.segments)
      const e = eventWindows(
        input.updateDate,
        input.days ?? 14,
        ctx,
        'update',
        input.updateEndDate,
      )
      const { pages, data, reasons, before, after } = await eventPages(
        ctx,
        input,
        e,
        [{ filters: [] }],
      )
      const max = input.limit ?? 25
      const up = pages.filter((x) => x.change.clicks > 0)
      const down = pages.filter((x) => x.change.clicks < 0)
      const band = (pos: number) =>
        pos === 0
          ? 'unknown starting position'
          : pos <= 3
            ? '1-3'
            : pos <= 10
              ? '4-10'
              : pos <= 20
                ? '11-20'
                : '21+'
      const summarize = (m: Map<string, typeof pages>) =>
        [...m]
          .map(([key, l]) => ({
            key,
            pages: l.length,
            clicksChange: round(
              l.reduce((s, x) => s + x.change.clicks, 0),
              1,
            ),
          }))
          .sort(
            (p, q) =>
              Math.abs(q.clicksChange) - Math.abs(p.clicksChange) ||
              cmp(p.key, q.key),
          )
      const patterns = (list: typeof pages) => ({
        bySegment: summarize(group(list, (x) => seg(x.key))),
        byStartingPosition: summarize(
          group(list, (x) => band(x.before.position)),
        ),
      })
      return done(
        'search.update-winners-losers',
        {
          site: input.site,
          updateDate: input.updateDate,
          updateEndDate: input.updateEndDate ?? input.updateDate,
          before: windowMeta(e.before),
          after: windowMeta(e.after),
          totals: {
            before: eventTotals(before),
            after: eventTotals(after),
          },
          ...data,
          segments: data.dailyComplete
            ? compare(before, after, (r) => seg(r.page))
            : [],
          winners: up.slice(0, max),
          losers: down.slice(0, max),
          patterns: { winners: patterns(up), losers: patterns(down) },
        },
        reasons,
        data.rowsAtLimit
          ? []
          : down
              .slice(0, 10)
              .map((x) =>
                finding(
                  'update-loser',
                  x.key,
                  `Clicks ${x.before.clicks} to ${x.after.clicks}, position ${x.before.position} to ${x.after.position}.`,
                  'Compare this page with the pages that replaced it for its main queries.',
                ),
              ),
        !data.matchedPages,
      )
    },
  }),
  define({
    id: 'search.local-queries',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Queries with local modifiers (near me, open now, postcode patterns and your own place list), grouped by modifier and place.',
    schema: z.strictObject({
      ...base,
      places: z.array(z.string().min(2).max(80)).max(200).optional(),
      limit,
    }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['query'],
      })
      const places = (input.places ?? []).map((p) => ({
        name: p,
        re: new RegExp(
          `\\b${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`,
          'i',
        ),
      }))
      const matched: {
        query: string
        modifiers: string[]
        place: string | null
        clicks: number
        impressions: number
        position: number
      }[] = []
      for (const r of f.rows) {
        const q = r.query ?? ''
        const modifiers = LOCAL_MODIFIERS.filter(([, re]) => re.test(q)).map(
          ([n]) => n,
        )
        const place =
          places.find((p) => p.re.test(q))?.name ??
          /\bnear\s+([a-z][a-z .'-]{2,40})$/i
            .exec(q)?.[1]
            ?.trim()
            .replace(/^me$/i, '')
        if (place) modifiers.push('place')
        if (!modifiers.length) continue
        matched.push({
          query: q,
          modifiers,
          place: place || null,
          clicks: r.clicks,
          impressions: r.impressions,
          position: round(r.position, 2),
        })
      }
      matched.sort(
        (a, b) => b.impressions - a.impressions || cmp(a.query, b.query),
      )
      const summary = (key: (m: (typeof matched)[number]) => string[]) => {
        const out = new Map<
          string,
          { queries: number; clicks: number; impressions: number }
        >()
        for (const m of matched)
          for (const k of key(m)) {
            const o = out.get(k) ?? { queries: 0, clicks: 0, impressions: 0 }
            o.queries++
            o.clicks += m.clicks
            o.impressions += m.impressions
            out.set(k, o)
          }
        return [...out]
          .map(([k, v]) => ({ key: k, ...v }))
          .sort((a, b) => b.impressions - a.impressions || cmp(a.key, b.key))
      }
      return done(
        'search.local-queries',
        {
          site: input.site,
          window: windowMeta(w),
          matched: matched.length,
          byModifier: summary((m) => m.modifiers),
          byPlace: summary((m) => (m.place ? [m.place.toLowerCase()] : [])),
          rows: matched.slice(0, input.limit ?? 200),
        },
        [
          ...f.reasons,
          'Detection is pattern based; queries with implicit local intent (no modifier) are not counted.',
        ],
        [],
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.forum-queries',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Separate community and review signals from comparison, shortlist and alternatives queries.',
    schema: z.strictObject({ ...base, limit }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['query', 'page'],
      })
      const pageOf = new Map<string, string>()
      for (const r of [...f.rows].sort(
        (a, b) =>
          b.impressions - a.impressions || cmp(a.page ?? '', b.page ?? ''),
      ))
        if (!pageOf.has(r.query ?? '')) pageOf.set(r.query ?? '', r.page ?? '')
      const rows = aggregate(f.rows, (r) => r.query)
        .map((q) => ({
          query: q.key,
          signals: COMMUNITY.filter(([, re]) => re.test(q.key)).map(([n]) => n),
          clicks: q.clicks,
          impressions: q.impressions,
          position: q.position,
          topPage: pageOf.get(q.key) ?? '',
        }))
        .filter((r) => r.signals.length)
        .sort((a, b) => b.impressions - a.impressions || cmp(a.query, b.query))
      const bySignal = COMMUNITY.map(([name]) => {
        const l = rows.filter((r) => r.signals.includes(name))
        return {
          signal: name,
          queries: l.length,
          clicks: round(
            l.reduce((s, r) => s + r.clicks, 0),
            1,
          ),
          impressions: round(
            l.reduce((s, r) => s + r.impressions, 0),
            1,
          ),
        }
      }).filter((x) => x.queries)
      return done(
        'search.forum-queries',
        {
          site: input.site,
          window: windowMeta(w),
          bySignal,
          rows: rows.slice(0, input.limit ?? 200).map((r) => ({
            ...r,
            communitySignal: r.signals.some((s) =>
              ['reddit', 'forum', 'reviews', 'experience'].includes(s),
            ),
          })),
        },
        [
          ...f.reasons,
          'Signals overlap. Comparison, best and alternatives queries alone do not establish demand for community proof.',
        ],
        rows
          .filter(
            (r) =>
              r.position > 10 &&
              r.signals.some((s) =>
                ['reddit', 'forum', 'reviews', 'experience'].includes(s),
              ),
          )
          .slice(0, 10)
          .map((r) =>
            finding(
              'community-query-weak',
              r.topPage || input.site,
              `"${r.query}" (${r.signals.join(', ')}) averages position ${r.position}.`,
              'Search the query and note which forums or review sites rank; consider adding first-hand evidence to your page.',
            ),
          ),
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.prompt-drafts',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Turns your top search queries into conversational prompts grouped by intent, for testing in AI assistants. Template based; no model is called.',
    schema: z.strictObject({ ...base, limit }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['query'],
      })
      const prompts = [...f.rows]
        .sort(
          (a, b) =>
            b.impressions - a.impressions || cmp(a.query ?? '', b.query ?? ''),
        )
        .slice(0, input.limit ?? 100)
        .map((r) => {
          const intent = classifyIntent(r.query ?? '')
          return {
            query: r.query ?? '',
            intent,
            prompt: toPrompt(r.query ?? '', intent),
            impressions: r.impressions,
            clicks: r.clicks,
          }
        })
      const byIntent = [...group(prompts, (p) => p.intent)]
        .map(([intent, list]) => ({
          intent,
          count: list.length,
          prompts: list,
        }))
        .sort((a, b) => b.count - a.count || cmp(a.intent, b.intent))
      return done(
        'search.prompt-drafts',
        { site: input.site, window: windowMeta(w), byIntent },
        [
          ...f.reasons,
          'Prompts are drafts from templates. People phrase assistant prompts differently; edit them before measuring visibility.',
        ],
        [],
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.template-performance',
    category: 'search',
    requires: ['google-search-console'],
    description:
      'Groups pages into URL templates (for example /tools/*), totals each template, and flags templates where most pages earn no clicks.',
    schema: z.strictObject({
      ...base,
      minPages: z.number().int().min(2).max(10000).optional(),
      limit,
    }),
    run: async (input, ctx) => {
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        window: w,
        dimensions: ['page'],
      })
      const minPages = input.minPages ?? 5
      const rows = [...group(f.rows, (r) => template(r.page ?? ''))]
        .filter(([, l]) => l.length >= minPages)
        .map(([tpl, l]) => {
          const t = totals(l)
          const zero = l.filter((r) => r.clicks === 0).length
          const sorted = [...l].sort(
            (a, b) => b.clicks - a.clicks || cmp(a.page ?? '', b.page ?? ''),
          )
          return {
            template: tpl,
            pages: l.length,
            ...t,
            clicksPerPage: round(ratio(t.clicks, l.length), 2),
            zeroClickShare: round(zero / l.length, 3),
            weak: zero / l.length >= 0.8 || t.position > 20,
            best: sorted.slice(0, 5).map((r) => ({
              page: r.page ?? '',
              clicks: r.clicks,
              position: round(r.position, 2),
            })),
            worst: sorted
              .slice(-5)
              .reverse()
              .map((r) => ({
                page: r.page ?? '',
                impressions: r.impressions,
                position: round(r.position, 2),
              })),
          }
        })
        .sort(
          (a, b) =>
            b.impressions - a.impressions || cmp(a.template, b.template),
        )
        .slice(0, input.limit ?? 100)
      return done(
        'search.template-performance',
        { site: input.site, window: windowMeta(w), minPages, templates: rows },
        [
          ...f.reasons,
          'Only pages with impressions appear in Search Console, so templates look healthier than they are. Compare page counts with your sitemap.',
          'Templates use the first path directory plus depth; different page types can share a template.',
        ],
        rows
          .filter((r) => r.weak)
          .map((r) =>
            finding(
              'weak-template',
              input.site,
              `${r.template}: ${r.pages} pages, ${pct(r.zeroClickShare)} with no clicks, average position ${r.position}.`,
              'Sample pages from this template and check for thin or duplicated content and index status.',
            ),
          ),
        !f.rows.length,
      )
    },
  }),
  define({
    id: 'search.rank-tracking',
    category: 'search',
    requires: ['google-search-console', 'snapshots'],
    description:
      'Search Console positions for a saved keyword list (keywords-<list> in local storage), optionally saved and compared with the previous saved run.',
    schema: z.strictObject({
      ...base,
      list: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,60}$/i),
      save: z.boolean().optional(),
    }),
    run: async (input, ctx) => {
      const store = ctx.store ?? new LocalStore()
      const saved = await store.read<KeywordList>(`keywords-${input.list}`)
      if (!saved || !Array.isArray(saved.keywords))
        throw new GwgError(
          'KEYWORDS_MISSING',
          `No saved keyword list named ${input.list}. Save one with a keywords report first.`,
        )
      const keywords = [
        ...new Set(
          saved.keywords
            .filter((k) => typeof k === 'string')
            .map((k) => k.trim().toLowerCase())
            .filter(Boolean),
        ),
      ].slice(0, 500)
      const w = resolveWindow(input, ctx)
      const f = await fetchRows(ctx, {
        ...input,
        maxRows: input.maxRows ?? 10000,
        window: w,
        dimensions: ['query', 'page'],
      })
      const byQuery = group(f.rows, (r) => r.query?.toLowerCase())
      let previous: Report | undefined
      for (const id of (await store.ids('snapshot-')).reverse().slice(0, 200)) {
        const r = await store.read<Report>(id)
        const d = r?.data as
          | {
              list?: string
              site?: string
              searchType?: string
              window?: Window
            }
          | undefined
        if (
          r?.id === 'search.rank-tracking' &&
          d?.list === input.list &&
          d?.site === input.site &&
          (d.searchType ?? 'web') === (input.searchType ?? 'web') &&
          d.window?.days === w.days &&
          d.window.endDate <= w.endDate
        ) {
          previous = r
          break
        }
      }
      const priorWindow = (previous?.data as { window?: Window } | undefined)
        ?.window
      const overlapping = !!priorWindow && priorWindow.endDate >= w.startDate
      const before = new Map(
        (
          (
            previous?.data as
              | { rows?: { keyword: string; position: number | null }[] }
              | undefined
          )?.rows ?? []
        ).map((r) => [r.keyword, r.position]),
      )
      const rows = keywords.map((keyword) => {
        const list = byQuery.get(keyword)
        const prior = before.get(keyword) ?? null
        if (!list)
          return {
            keyword,
            observed: false,
            clicks: null,
            impressions: null,
            position: null,
            topPage: null,
            previousPosition: prior,
            positionChange: null,
          }
        const t = totals(list)
        const top = [...list].sort(
          (a, b) =>
            b.impressions - a.impressions || cmp(a.page ?? '', b.page ?? ''),
        )[0]
        return {
          keyword,
          observed: true,
          clicks: t.clicks,
          impressions: t.impressions,
          position: t.position,
          topPage: top?.page ?? null,
          previousPosition: prior,
          positionChange: prior === null ? null : round(t.position - prior, 2),
        }
      })
      const reasons = [
        ...f.reasons,
        'Positions are Search Console averages over the window, not a live results-page check.',
      ]
      if (overlapping)
        reasons.push(
          'The saved ranking window overlaps this one. Position changes are descriptive only and decline findings are withheld.',
        )
      const unobserved = rows.filter((r) => !r.observed).length
      if (unobserved)
        reasons.push(
          `${unobserved} keywords had no rows: no impressions, anonymized, or beyond the row limit. Not observed is not position zero.`,
        )
      if (saved.keywords.length > 500)
        reasons.push('Only the first 500 keywords were tracked.')
      const result = done(
        'search.rank-tracking',
        {
          site: input.site,
          list: input.list,
          window: windowMeta(w),
          comparedWith: previous ? previous.generatedAt : null,
          searchType: input.searchType ?? 'web',
          previousWindow: priorWindow ?? null,
          overlapping,
          rows,
        },
        reasons,
        rows
          .filter(
            (r) =>
              !overlapping &&
              (r.impressions ?? 0) >= 10 &&
              r.positionChange !== null &&
              r.positionChange >= 3,
          )
          .map((r) =>
            finding(
              'keyword-dropped',
              r.topPage ?? input.site,
              `"${r.keyword}" moved from position ${r.previousPosition} to ${r.position}.`,
              'Search the keyword and compare the ranking page with what now ranks above it.',
            ),
          ),
        !f.rows.length,
      )
      if (input.save) await store.save(result)
      return result
    },
  }),
  define({
    id: 'reporting.action-list',
    category: 'reporting',
    requires: ['google-search-console'],
    description:
      'One ranked action list combining quick wins, CTR gaps, decaying pages, and cannibalization, with optional conversion weighting from supplied organic session counts, evidence and a verification step.',
    schema: z.strictObject({
      ...base,
      minImpressions,
      limit,
      conversions: conversionInput,
    }),
    run: async (input, ctx) => {
      const t = await computeTopFixes(input, ctx, input.limit ?? 25)
      return done(
        'reporting.action-list',
        {
          site: input.site,
          window: windowMeta(t.window),
          available: t.available,
          conversionRanking: t.conversionRanking,
          actions: t.actions,
        },
        t.reasons,
        t.actions.map((a) =>
          finding(`fix-${a.type}`, a.target, a.evidence, a.verify),
        ),
        t.empty,
      )
    },
  }),
  define({
    id: 'reporting.month-plan',
    category: 'reporting',
    requires: ['google-search-console'],
    description:
      'Lays the top fixes out as four weekly batches for a month, with a measurement step for each batch.',
    schema: z.strictObject({
      ...base,
      minImpressions,
      conversions: conversionInput,
      month: month.describe('Plan month YYYY-MM (default next month)'),
      perWeek: z.number().int().min(1).max(20).optional(),
    }),
    run: async (input, ctx) => {
      const perWeek = input.perWeek ?? 5
      const t = await computeTopFixes(input, ctx, perWeek * 4)
      const now = ctx.now ?? new Date()
      const planMonth =
        input.month ??
        isoDay(
          new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
        ).slice(0, 7)
      const first = `${planMonth}-01`
      const weeks = [0, 1, 2, 3].map((i) => {
        const start = addDays(first, i * 7)
        const actions = t.actions.slice(i * perWeek, (i + 1) * perWeek)
        const targets = [...new Set(actions.map((a) => a.target))].slice(0, 5)
        return {
          week: i + 1,
          startDate: start,
          endDate: addDays(start, 6),
          actions,
          measure: actions.length
            ? `About four weeks after shipping, run search.before-after with changeDate set to the ship date for: ${targets.join(', ')}`
            : null,
        }
      })
      return done(
        'reporting.month-plan',
        {
          site: input.site,
          month: planMonth,
          basedOn: windowMeta(t.window),
          conversionRanking: t.conversionRanking,
          weeks,
        },
        [
          ...t.reasons,
          'Review suggested priorities against effort and business goals before scheduling.',
        ],
        [],
        t.empty,
      )
    },
  }),
  define({
    id: 'reporting.month-review',
    category: 'reporting',
    requires: ['google-search-console'],
    description:
      'A calendar month versus the previous month and the same month a year earlier: totals, page and query movers, devices, and segments.',
    schema: z.strictObject({
      site,
      searchType,
      maxRows: rowCap,
      month: month.describe('YYYY-MM (default the last complete month)'),
      segments,
      limit,
    }),
    run: async (input, ctx) => {
      const seg = checkSegments(input.segments)
      const latest = latestDay(ctx)
      const monthWindow = (y: number, m: number) => ({
        startDate: isoDay(new Date(Date.UTC(y, m, 1))),
        endDate: isoDay(new Date(Date.UTC(y, m + 1, 0))),
      })
      let year: number, mon: number
      if (input.month) {
        year = Number(input.month.slice(0, 4))
        mon = Number(input.month.slice(5)) - 1
      } else {
        const l = new Date(`${latest}T00:00:00Z`)
        year = l.getUTCFullYear()
        mon = l.getUTCMonth()
        if (monthWindow(year, mon).endDate > latest) mon--
      }
      const cur = monthWindow(year, mon),
        prev = monthWindow(year, mon - 1),
        yoy = monthWindow(year - 1, mon)
      if (cur.startDate > latest)
        throw new GwgError(
          'INVALID_DATE',
          'That month has no Search Console data yet.',
        )
      const reasons: string[] = []
      if (cur.endDate > latest)
        reasons.push(`The month is incomplete; data ends ${latest}.`)
      const o = {
        site: input.site,
        searchType: input.searchType,
        maxRows: input.maxRows,
      }
      const [dc, dp, dy, pc, pp, qc, qp, dev] = await Promise.all([
        fetchRows(ctx, { ...o, window: cur, dimensions: ['date'] }),
        fetchRows(ctx, { ...o, window: prev, dimensions: ['date'] }),
        fetchRows(ctx, { ...o, window: yoy, dimensions: ['date'] }),
        fetchRows(ctx, { ...o, window: cur, dimensions: ['page'] }),
        fetchRows(ctx, { ...o, window: prev, dimensions: ['page'] }),
        fetchRows(ctx, { ...o, window: cur, dimensions: ['query'] }),
        fetchRows(ctx, { ...o, window: prev, dimensions: ['query'] }),
        fetchRows(ctx, { ...o, window: cur, dimensions: ['device'] }),
      ])
      if (!dy.rows.length) reasons.push('No year-ago data was returned.')
      const t = {
        month: totals(dc.rows),
        previousMonth: totals(dp.rows),
        yearAgo: totals(dy.rows),
      }
      const max = input.limit ?? 20
      const pages = compare(pp.rows, pc.rows, (r) => r.page)
      const queries = compare(qp.rows, qc.rows, (r) => r.query)
      return done(
        'reporting.month-review',
        {
          site: input.site,
          month: cur.startDate.slice(0, 7),
          windows: { month: cur, previousMonth: prev, yearAgo: yoy },
          totals: {
            ...t,
            vsPreviousMonth:
              dp.rows.length && dc.rows.length
                ? change(t.previousMonth, t.month)
                : null,
            vsYearAgo:
              dc.rows.length && dy.rows.length
                ? change(t.yearAgo, t.month)
                : null,
          },
          topPages: aggregate(pc.rows, (r) => r.page).slice(0, max),
          topQueries: aggregate(qc.rows, (r) => r.query).slice(0, max),
          movers: {
            pagesUp: pages.filter((x) => x.change.clicks > 0).slice(0, max),
            pagesDown: pages.filter((x) => x.change.clicks < 0).slice(0, max),
            queriesUp: queries.filter((x) => x.change.clicks > 0).slice(0, max),
            queriesDown: queries
              .filter((x) => x.change.clicks < 0)
              .slice(0, max),
          },
          devices: aggregate(dev.rows, (r) => r.device),
          segments: compare(pp.rows, pc.rows, (r) => seg(r.page)).slice(0, max),
        },
        [
          ...dc.reasons,
          ...dp.reasons,
          ...dy.reasons,
          ...pc.reasons,
          ...pp.reasons,
          ...qc.reasons,
          ...qp.reasons,
          ...dev.reasons,
          MATCHED,
          ...reasons,
          'Calendar months differ in length and weekday mix; compare per-day values when months differ.',
        ],
        [],
        !dc.rows.length,
      )
    },
  }),
  define({
    id: 'reporting.summary',
    category: 'reporting',
    requires: ['google-search-console'],
    description:
      'A plain-language summary of the overview (totals, change, biggest movers) written from the numbers by fixed rules. No model is called.',
    schema: z.strictObject({ ...base }),
    run: async (input, ctx) => {
      const o = await computeOverview({ ...input, top: 5 }, ctx)
      const paragraphs = narrate(o.data)
      return done(
        'reporting.summary',
        {
          site: input.site,
          window: o.data.window,
          previousWindow: o.data.previousWindow,
          totals: o.data.totals,
          paragraphs,
          text: paragraphs.join('\n\n'),
        },
        o.reasons,
        [],
        o.empty,
      )
    },
  }),
  define({
    id: 'search.ai-referrals',
    category: 'search',
    requires: ['google-analytics'],
    description:
      "GA4 sessions referred by AI assistants (ChatGPT, Perplexity, Claude, Gemini, Copilot and others), by assistant and landing page, versus the previous window, reconciled with GA4's own AI Assistant channel so you can see sources either side misses.",
    schema: z.strictObject({ property, ...window, maxRows: rowCap, limit }),
    run: async (input, ctx) => {
      const today = isoDay(ctx.now ?? new Date())
      const endDate = input.endDate ?? addDays(today, -1)
      const startDate = input.startDate ?? addDays(endDate, -27)
      if (startDate > endDate)
        throw new GwgError(
          'INVALID_DATE',
          'startDate must be on or before endDate.',
        )
      const w = { startDate, endDate, days: daysBetween(startDate, endDate) },
        p = previousWindow(w)
      const request = (r: Window) => ({
        dateRanges: [{ startDate: r.startDate, endDate: r.endDate }],
        dimensions: [
          { name: 'sessionSource' },
          { name: 'landingPagePlusQueryString' },
        ],
        metrics: [
          { name: 'sessions' },
          { name: 'engagedSessions' },
          { name: 'keyEvents' },
        ],
        dimensionFilter: {
          filter: {
            fieldName: 'sessionSource',
            stringFilter: {
              matchType: 'PARTIAL_REGEXP',
              value: AI_FILTER,
              caseSensitive: false,
            },
          },
        },
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        limit: input.maxRows ?? 5000,
      })
      // GA4's own classification: the "AI Assistant" default channel group.
      const channelRequest = (r: Window) => ({
        dateRanges: [{ startDate: r.startDate, endDate: r.endDate }],
        dimensions: [{ name: 'sessionSource' }],
        metrics: [
          { name: 'sessions' },
          { name: 'engagedSessions' },
          { name: 'keyEvents' },
        ],
        dimensionFilter: {
          filter: {
            fieldName: 'sessionDefaultChannelGroup',
            stringFilter: {
              matchType: 'EXACT',
              value: AI_CHANNEL,
              caseSensitive: false,
            },
          },
        },
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        limit: 1000,
      })
      const [cur, prev, chCur, chPrev] = await Promise.all([
        ga4Rows(input.property, request(w), ctx.google),
        ga4Rows(input.property, request(p), ctx.google),
        ga4Rows(input.property, channelRequest(w), ctx.google),
        ga4Rows(input.property, channelRequest(p), ctx.google),
      ])
      const label = (rows: Record<string, string | number>[]) =>
        rows.flatMap((r) => {
          const a = assistant(String(r.sessionSource ?? ''))
          return a
            ? [
                {
                  assistant: a,
                  landingPage: String(r.landingPagePlusQueryString ?? ''),
                  sessions: Number(r.sessions),
                  engagedSessions: Number(r.engagedSessions),
                  keyEvents: Number(r.keyEvents),
                },
              ]
            : []
        })
      const c = label(cur.rows),
        b = label(prev.rows)
      const sum = (l: typeof c) => ({
        sessions: l.reduce((s, r) => s + r.sessions, 0),
        engagedSessions: l.reduce((s, r) => s + r.engagedSessions, 0),
        keyEvents: round(
          l.reduce((s, r) => s + r.keyEvents, 0),
          2,
        ),
      })
      const prevBy = new Map(
        [...group(b, (r) => r.assistant)].map(([k, l]) => [k, sum(l).sessions]),
      )
      const curBy = group(c, (r) => r.assistant)
      const byAssistant = [...new Set([...curBy.keys(), ...prevBy.keys()])]
        .map((name) => {
          const s = sum(curBy.get(name) ?? []),
            before = prevBy.get(name) ?? 0
          return {
            assistant: name,
            ...s,
            previousSessions: before,
            sessionsChange: s.sessions - before,
          }
        })
        .sort(
          (x, y) => y.sessions - x.sessions || cmp(x.assistant, y.assistant),
        )
      const landingPages = [...group(c, (r) => r.landingPage)]
        .map(([page, l]) => ({
          landingPage: page,
          ...sum(l),
          assistants: [...new Set(l.map((r) => r.assistant))].sort(),
        }))
        .sort(
          (x, y) =>
            y.sessions - x.sessions || cmp(x.landingPage, y.landingPage),
        )
        .slice(0, input.limit ?? 50)
      const reasons = [
        'Only sessions with an AI assistant as the referrer are counted. Many assistant clicks arrive without a referrer and appear as direct traffic, so this is a lower bound.',
        'Assistant matching uses known referrer domains and can miss new or renamed assistants.',
      ]
      if (w.endDate > addDays(today, -3))
        reasons.push(
          'Recent GA4 days may still be processing. Set endDate at least three days ago for a more stable comparison.',
        )
      if (prev.totalRows > prev.rows.length)
        reasons.push('The previous GA4 source list was truncated.')
      if (chPrev.totalRows > chPrev.rows.length)
        reasons.push('The previous GA4 channel list was truncated.')
      if (cur.totalRows > cur.rows.length)
        reasons.push('More GA4 rows exist than were retrieved.')
      const { channel, reconciliation } = reconcileAiChannel(
        cur.rows,
        chCur.rows,
        chPrev.rows,
      )
      reasons.push(
        `GA4's "${AI_CHANNEL}" channel only includes sources GA4 recognizes as AI assistants; GA4 maintains that list and it can differ from the source list used here.`,
      )
      if (!channel.available)
        reasons.push(
          `The property has no "${AI_CHANNEL}" channel rows in this window. Either GA4 has not classified any sessions into that channel yet, or the property uses a custom channel group; the source-list count above still applies.`,
        )
      if (chCur.totalRows > chCur.rows.length)
        reasons.push(
          'More AI Assistant channel rows exist than were retrieved.',
        )
      return report(
        'search.ai-referrals',
        {
          property: input.property,
          window: windowMeta(w),
          previousWindow: windowMeta(p),
          totals: { current: sum(c), previous: sum(b) },
          byAssistant,
          landingPages,
          channel,
          reconciliation,
        },
        reasons,
      )
    },
  }),
]

const AUDIENCE_REPORTS = new Set([
  'search.overview',
  'search.quick-wins',
  'search.striking-distance',
  'search.page-two',
  'search.ctr-gaps',
  'search.cannibalization',
  'search.decay',
  'search.query-clusters',
  'search.page-queries',
  'search.refresh-queue',
  'reporting.action-list',
  'reporting.month-review',
  'reporting.summary',
])
export const reports = definitions.map((d) =>
  AUDIENCE_REPORTS.has(d.id) ? withAudienceInput(d) : d,
)
