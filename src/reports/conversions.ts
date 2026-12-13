import { z } from 'zod'
import {
  checkpointStatus,
  rankingKey,
  readApproval,
  sameSelection,
} from '../conversion-consent.js'
import {
  dateRange,
  type Ga4Request,
  ga4Limitations,
  ga4Rows,
} from '../google.js'
import { GwgError, report } from '../model.js'
import { LocalStore } from '../store.js'
import { AI_SOURCES, assistant, assistantEvidence } from './ai-sources.js'
import {
  addDays,
  day,
  define,
  isoDay,
  property as propertyId,
  type RunContext,
} from './shared.js'

const eventPattern = /^[\p{L}][\p{L}\p{N}_]{0,39}$/u
const maxRows = 500
export function triggerGuidance(event: string) {
  return /^(page_view|session_start|user_engagement|first_visit|scroll|form_start|click|view_item|begin_checkout)$/i.test(
    event,
  )
    ? 'This often records browsing or an attempt. Check whether it really marks success.'
    : 'Verify the trigger and repeat submissions before using this event as a business outcome.'
}
export const eventSchema = z
  .string()
  .regex(
    eventPattern,
    'Use the exact case-sensitive GA4 event name. Start with a letter and use at most 40 letters, numbers or underscores.',
  )
const schema = z.strictObject({
  project: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,71}$/i)
    .optional()
    .describe(
      'Local project name. A saved event applies only to its configured analytics property.',
    ),
  property: propertyId.optional(),
  summaryOnly: z
    .boolean()
    .optional()
    .describe(
      'For an exact event, return counts and channels without landing paths or session sources. Discovery still returns event choices. Omit for a snapshot used to weight issues.next.',
    ),
  remember: z
    .boolean()
    .optional()
    .describe(
      'Only after explicit confirmation. Store the selected event in the matching local project and include aggregate counts in weekly progress. Never modifies GA4.',
    ),
  conversionLabel: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(
      /^(?!.*(?:[wW][wW][wW]\.|:\/\/))[^@?\p{Cc}\p{Cf}]+$/u,
      'Use a business label without personal details or URLs.',
    )
    .optional()
    .describe(
      'Optional business meaning for the saved goal. Use with remember and omit personal details.',
    ),
  eventName: eventSchema
    .optional()
    .describe(
      'Exact GA4 event to preview. If absent, use the matching project choice or list events without choosing one.',
    ),
  discovery: z
    .boolean()
    .optional()
    .describe(
      'List observed event names even if the project already has a selection.',
    ),
  startDate: day
    .optional()
    .describe('Inclusive, defaults to 27 days before endDate.'),
  endDate: day
    .optional()
    .describe('Inclusive, defaults to three UTC calendar days ago.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(maxRows)
    .optional()
    .describe(
      'Maximum returned event names or landing-page and source combinations. Defaults to 500. Totals cover only returned rows.',
    ),
})
type Input = z.infer<typeof schema>
type Choice = { name: string; count: number; keyEvents: number | null }
type Channel = 'organic' | 'assistant' | 'other' | 'unknown'
type Metrics = { count: number; keyEvents: number | null }
type Performance = Metrics & {
  landingPage: string
  sessionSource: string
  sessionDefaultChannelGroup: string
  assistant: string | null
  channel: Channel
}

function period(input: Pick<Input, 'startDate' | 'endDate'>, ctx: RunContext) {
  const endDate = input.endDate ?? addDays(isoDay(ctx.now ?? new Date()), -3)
  dateRange(endDate, endDate)
  return dateRange(input.startDate ?? addDays(endDate, -27), endDate)
}

async function read(
  property: string,
  dates: ReturnType<typeof period>,
  ctx: RunContext,
  limit: number,
  eventName?: string,
  assistantOnly = false,
) {
  const dimensions = (
    eventName
      ? ['landingPage', 'sessionSource', 'sessionDefaultChannelGroup']
      : ['eventName']
  ).map((name) => ({ name }))
  const request: Ga4Request = {
    dateRanges: [dates],
    dimensions,
    metrics: [{ name: 'eventCount' }, { name: 'keyEvents' }],
    ...(eventName
      ? {
          dimensionFilter: {
            filter: {
              fieldName: 'eventName',
              stringFilter: {
                matchType: 'EXACT',
                value: eventName,
                caseSensitive: true,
              },
            },
          },
        }
      : {}),
    orderBys: [
      { metric: { metricName: 'eventCount' }, desc: true },
      ...dimensions.map(({ name }) => ({ dimension: { dimensionName: name } })),
    ],
    limit,
  }
  if (assistantOnly && eventName) {
    const exact = (fieldName: string, value: string) => ({
      filter: {
        fieldName,
        stringFilter: { matchType: 'EXACT', value, caseSensitive: true },
      },
    })
    // Filter on the provider too, so high-volume unrelated traffic cannot
    // crowd assistant rows out of the bounded response. Recheck locally.
    request.dimensionFilter = {
      andGroup: {
        expressions: [
          request.dimensionFilter,
          {
            orGroup: {
              expressions: [
                exact('sessionDefaultChannelGroup', 'AI Assistant'),
                {
                  andGroup: {
                    expressions: [
                      exact('sessionDefaultChannelGroup', 'Referral'),
                      {
                        filter: {
                          fieldName: 'sessionSource',
                          stringFilter: {
                            matchType: 'PARTIAL_REGEXP',
                            caseSensitive: false,
                            value: AI_SOURCES.map(([, re]) =>
                              re.source.replace(/\$$/, '(/|$)'),
                            ).join('|'),
                          },
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    }
  }
  const context = { store: ctx.store, ...ctx.google }
  try {
    return {
      ...(await ga4Rows(property, request, context)),
      withKeyEvents: true,
    }
  } catch (error) {
    // Retry only a rejected metric combination. Preserve quota, auth and
    // transient errors so a blocked request never appears as a zero.
    if (
      !(error instanceof GwgError) ||
      error.code !== 'GOOGLE_API' ||
      !('status' in error) ||
      error.status !== 400
    )
      throw error
    return {
      ...(await ga4Rows(
        property,
        { ...request, metrics: [{ name: 'eventCount' }] },
        context,
      )),
      withKeyEvents: false,
    }
  }
}
type Result = Awaited<ReturnType<typeof read>>
function metrics(row: Result['rows'][number], withKeyEvents: boolean): Metrics {
  const count = Number(row.eventCount)
  const keyEvents = withKeyEvents ? Number(row.keyEvents) : null
  if (
    !Number.isSafeInteger(count) ||
    count < 0 ||
    (keyEvents !== null && (!Number.isFinite(keyEvents) || keyEvents < 0))
  )
    throw new GwgError(
      'GOOGLE_RESPONSE',
      'Invalid event count in the GA4 report. Check the selected property and retry.',
    )
  return { count, keyEvents }
}

function choices(result: Result): Choice[] {
  return result.rows
    .flatMap((row) => {
      const name = String(row.eventName)
      if (!eventPattern.test(name)) return []
      return [{ name, ...metrics(row, result.withKeyEvents) }]
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

/** CLI setup uses the same bounded discovery window and exact event names. */
export async function conversionEvents(
  property: string,
  ctx: RunContext,
): Promise<Choice[]> {
  return choices(await read(property, period({}, ctx), ctx, maxRows))
}

const redacted = '[redacted]'
// Paths are useful for editing. Omit account routes, personal identifiers
// and query parameters before even constructing the output rows.
export function pathOnly(raw: string) {
  const path = raw.split(/[?#]/, 1)[0] ?? ''
  if (!path || path === '(not set)' || path === '(other)')
    return path || '(not set)'
  if (!path.startsWith('/') || path.startsWith('//') || path.length > 512)
    return redacted
  try {
    const decoded = decodeURIComponent(path)
    if (
      /[@%?#\\\p{Cc}\p{Cf}]|\/~|\/(?:users?|accounts?|profiles?|members?|customers?|contacts?|orders?|invoices?)\/[^/]|\/(?:billing|checkout|login|reset|password|invite|auth|token|private|admin|dashboard|settings|unsubscribe)(?:[-_/]|$)|\d{6}|[a-z0-9]{32,}|[\da-f]{8}-[\da-f]{4}-/iu.test(
        decoded,
      )
    )
      return redacted
  } catch {
    return redacted
  }
  return path
}

export function sourceOnly(raw: string) {
  if (!raw) return '(not set)'
  if (['(not set)', '(direct)', '(other)'].includes(raw)) return raw
  const first = raw.replace(/^https?:\/\//i, '').split(/[/?#]/, 1)[0] ?? ''
  if (
    !/^[\p{L}\p{N}._-]{1,253}$/u.test(first) ||
    /\d{6}|^\d+\.\d+\.\d+\.\d+$/.test(first)
  )
    return redacted
  return first
}
function performance(result: Result): Performance[] {
  return result.rows
    .map((row) => {
      const landingPage = pathOnly(String(row.landingPage))
      const sessionSource = sourceOnly(String(row.sessionSource))
      const raw = String(row.sessionDefaultChannelGroup)
      const sessionDefaultChannelGroup = /^[\p{L} ()_-]{1,80}$/u.test(raw)
        ? raw
        : redacted
      const name = assistant(sessionSource) ?? null
      // Keep channels mutually exclusive. A source hint does not override
      // Google's explicit classification of a paid or organic session.
      const channel: Channel =
        sessionDefaultChannelGroup === 'Organic Search'
          ? 'organic'
          : assistantEvidence(sessionSource, sessionDefaultChannelGroup)
            ? 'assistant'
            : [redacted, '(not set)', '(other)', 'Unassigned'].includes(
                  sessionDefaultChannelGroup,
                )
              ? 'unknown'
              : 'other'
      return {
        landingPage,
        sessionSource,
        sessionDefaultChannelGroup,
        assistant: name,
        channel,
        ...metrics(row, result.withKeyEvents),
      }
    })
    .sort(
      (a, b) =>
        b.count - a.count ||
        a.landingPage.localeCompare(b.landingPage) ||
        a.sessionSource.localeCompare(b.sessionSource),
    )
}

function sum(rows: Performance[]) {
  const count = rows.reduce((n, r) => n + r.count, 0)
  const keyEvents = rows.some((r) => r.keyEvents === null)
    ? null
    : rows.reduce((n, r) => n + (r.keyEvents ?? 0), 0)
  if (
    !Number.isSafeInteger(count) ||
    (keyEvents !== null && !Number.isFinite(keyEvents))
  )
    throw new GwgError(
      'GOOGLE_RESPONSE',
      'Event totals exceeded the numeric reporting range. Use a shorter date range.',
    )
  return { count, keyEvents }
}

function assistantBreakdown(rows: Performance[]) {
  const byAssistant = new Map<string, Performance[]>()
  for (const r of rows) {
    if (r.channel !== 'assistant') continue
    const key = r.assistant ?? 'Unrecognized source'
    const group = byAssistant.get(key) ?? []
    group.push(r)
    byAssistant.set(key, group)
  }
  return [...byAssistant]
    .map(([assistant, items]) => ({
      assistant,
      ...sum(items),
      channelCount: sum(
        items.filter((r) => r.sessionDefaultChannelGroup === 'AI Assistant'),
      ).count,
      referralCount: sum(
        items.filter((r) => r.sessionDefaultChannelGroup === 'Referral'),
      ).count,
    }))
    .sort((a, b) => b.count - a.count || a.assistant.localeCompare(b.assistant))
}

export async function assistantEvents(
  property: string,
  dates: { startDate: string; endDate: string },
  ctx: RunContext,
  eventName: string,
  limit: number,
) {
  const result = await read(
    property,
    dateRange(dates.startDate, dates.endDate),
    ctx,
    limit,
    eventName,
    true,
  )
  const rows = performance(result).filter((r) => r.channel === 'assistant')
  const gaps = ga4Limitations(result)
  if (!rows.length)
    gaps.push(
      'No qualifying occurrences returned. Verify event spelling, channel and date range before interpreting an absence.',
    )
  if (rows.length !== result.rows.length)
    gaps.push(
      'Excluded rows outside the assistant and recognized referral scope.',
    )
  const total = rows.length ? sum(rows).count : null
  const byAssistant = assistantBreakdown(rows)
  const pages = new Map<string, Performance[]>()
  for (const row of rows) {
    if (!row.landingPage.startsWith('/')) continue
    const list = pages.get(row.landingPage) ?? []
    list.push(row)
    pages.set(row.landingPage, list)
  }
  const landingPages = [...pages]
    .map(([landingPage, items]) => ({
      landingPage,
      count: sum(items).count,
      byAssistant: assistantBreakdown(items),
    }))
    .sort(
      (a, b) => b.count - a.count || a.landingPage.localeCompare(b.landingPage),
    )
  const unassignedCount = sum(
    rows.filter((r) => !r.landingPage.startsWith('/')),
  ).count
  return {
    total,
    byAssistant,
    landingPages,
    unassignedCount: total === null ? null : unassignedCount,
    gaps,
  }
}

async function run(input: Input, ctx: RunContext) {
  if (input.discovery && input.eventName)
    throw new GwgError(
      'INVALID_INPUT',
      'Choose discovery or an explicit event name, then retry.',
    )
  const dates = period(input, ctx)
  const store = ctx.store ?? new LocalStore()
  const selection = input.project
    ? await store.projectState(input.project)
    : undefined
  const project = selection?.project
  const approval =
    input.remember && project
      ? await readApproval(store, project.name)
      : undefined
  const property = input.property ?? project?.analyticsProperty
  if (!property || !propertyId.safeParse(property).success)
    throw new GwgError(
      'INVALID_PROPERTY',
      'Supply the numeric GA4 property ID or configure analyticsProperty on your project.',
    )
  if (
    (input.remember &&
      (!project ||
        !input.eventName ||
        project.analyticsProperty !== property)) ||
    (input.conversionLabel && !input.remember)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Saving needs an explicit eventName and an existing project with the same GA4 property. Use conversionLabel only with remember. Use project conversions to set the property.',
    )
  const saved = project?.analyticsProperty === property ? project : undefined
  const eventName = input.discovery
    ? undefined
    : (input.eventName ?? saved?.conversionEvent)
  if (eventName !== undefined && !eventSchema.safeParse(eventName).success)
    throw new GwgError(
      'INVALID_INPUT',
      'The saved event name is invalid. Run with discovery enabled and choose an exact event name.',
    )
  const candidateLabel =
    eventName && eventName === saved?.conversionEvent
      ? saved.conversionLabel
      : undefined
  const label =
    typeof candidateLabel === 'string' &&
    candidateLabel.length <= 100 &&
    !/[@?\p{Cc}\p{Cf}]|:\/\/|www\./iu.test(candidateLabel)
      ? candidateLabel
      : null
  const selectionSource = eventName
    ? input.eventName
      ? 'input'
      : 'project'
    : null
  const limit = input.limit ?? maxRows
  const result = await read(property, dates, ctx, limit, eventName)
  const metadata = result.metadata
  const thresholded = metadata?.subjectToThresholding === true
  const sampled =
    Array.isArray(metadata?.samplingMetadatas) &&
    metadata.samplingMetadatas.length > 0
  const groupedOther =
    metadata?.dataLossFromOtherRow === true ||
    result.rows.some((r) => Object.values(r).includes('(other)'))
  const truncated = result.totalRows > result.rows.length
  const events = eventName ? [] : choices(result)
  const rows = eventName ? performance(result) : []
  const observed = !!(rows.length || events.length)
  const totals = rows.length ? sum(rows) : { count: null, keyEvents: null }
  const byChannel = [...new Set(rows.map((r) => r.channel))].map((channel) => ({
    channel,
    ...sum(rows.filter((r) => r.channel === channel)),
  }))
  const reasons = ga4Limitations(result)
  if (!result.withKeyEvents)
    reasons.push(
      'GA4 rejected the combined metric request. Retried with eventCount only. Key events are unknown.',
    )
  if (!eventName && events.length < result.rows.length)
    reasons.push(
      'Omitted grouped, missing or invalid event names from the choices.',
    )
  if (!observed)
    reasons.push(
      'No usable rows were returned. Check property access, event spelling, filters and date range before drawing conclusions.',
    )
  if (
    rows.some(
      (r) =>
        r.landingPage === redacted ||
        r.sessionSource === redacted ||
        r.sessionDefaultChannelGroup === redacted,
    )
  )
    reasons.push(
      'Some paths or source values were redacted. Redacted labels may represent multiple distinct values.',
    )
  if (project?.conversionEvent && !saved)
    reasons.push(
      'A saved project choice belongs to a different GA4 property and was ignored.',
    )
  if (
    rows.some((r) => r.channel === 'unknown' || r.landingPage === '(not set)')
  )
    reasons.push(
      'Some landing pages or channel groups are unknown. Avoid attributing these occurrences to a specific page or channel.',
    )
  let remembered = false
  if (input.remember && project && eventName) {
    if (totals.count && totals.count > 0) {
      const latest = await store.projectState(project.name)
      if (
        !selection ||
        !sameSelection(selection, latest) ||
        JSON.stringify(approval) !==
          JSON.stringify(await readApproval(store, project.name))
      )
        throw new GwgError(
          'PROJECT_CHANGED',
          'Project changed during setup. Review and retry.',
        )
      await store.putProject({
        ...latest.project,
        conversionEvent: eventName,
        conversionLabel: input.conversionLabel ?? label ?? eventName,
      })
      remembered = true
    } else
      reasons.push(
        'No positive event observations. The existing project choice was preserved.',
      )
  }
  const summaryOnly = !!eventName && input.summaryOnly === true
  const state =
    project && (remembered || (eventName && !summaryOnly))
      ? await store.projectState(project.name)
      : undefined
  const after =
    remembered && state
      ? checkpointStatus(state, await readApproval(store, state.project.name))
      : undefined
  const rankingScope = !eventName
    ? 'discovery'
    : summaryOnly
      ? 'summary-only'
      : !state || !selection
        ? 'no-project'
        : state.project.analyticsProperty !== property ||
            state.project.conversionEvent !== eventName
          ? 'different-selection'
          : !remembered && selection.revision !== state.revision
            ? 'selection-changed'
            : 'matched-project'
  const out = report(
    'analytics.conversions',
    {
      mode: eventName ? 'performance' : 'discovery',
      property,
      eventName: eventName ?? null,
      label: remembered ? (input.conversionLabel ?? label ?? eventName) : label,
      remembered,
      ...(after ? { checkpointStatus: after } : {}),
      selectionSource,
      rankingScope,
      ...(state && rankingScope === 'matched-project'
        ? { rankingKey: rankingKey(state, dates) }
        : {}),
      ...dates,
      events,
      observed,
      totals,
      byChannel,
      ...(!summaryOnly && eventName
        ? { byAssistant: assistantBreakdown(rows) }
        : {}),
      summaryOnly,
      rows: summaryOnly ? [] : rows,
      totalRows: result.totalRows,
      rowCountKnown: result.rowCountKnown,
      returnedRows: result.rows.length,
      countScope:
        result.rowCountKnown &&
        !truncated &&
        !thresholded &&
        !sampled &&
        !groupedOther
          ? 'requested-breakdown'
          : 'returned-rows',
      truncated,
      thresholded,
      sampled,
      groupedOther,
      triggerCheck: eventName ? triggerGuidance(eventName) : null,
      nextStep:
        after?.state === 'paused'
          ? after.nextStep
          : !observed
            ? 'Check the event name and tracking period. Try discovery with a wider window.'
            : eventName
              ? triggerGuidance(eventName)
              : 'Choose the event that matches your goal and rerun with its exact eventName. No event was selected.',
      interpretation: eventName
        ? 'Counts refer to the exact event in the returned landing-page and session-source rows. Key events reflect GA4 reporting. Each occurrence may repeat for the same person. No unique lead, revenue or causality is inferred. Assistant names are source-based hints.'
        : 'Recent observed event names, ordered by count. A key event count of zero cannot establish the current GA4 configuration. No GA4 settings were changed.',
    },
    reasons,
    [],
    summaryOnly
      ? [
          'Summary only. Page and source rows were used locally and omitted from this output. Save a separate full breakdown only if page-level evidence is needed.',
        ]
      : [],
  )
  if (!observed) out.coverage.status = 'unavailable'
  return out
}

export const conversions = define({
  id: 'analytics.conversions',
  category: 'search',
  requires: ['google-analytics'],
  description:
    'List GA4 event names and let the user choose. Preview an exact event and GA4 key events by landing path, session source and channel, including organic search and assistant signals. Read-only access to GA4. Optional remember saves the confirmed event locally.',
  schema,
  run,
})

export const reports = [conversions]
