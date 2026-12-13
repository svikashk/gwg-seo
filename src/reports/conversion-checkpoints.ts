import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ga4Rows } from '../google.js'

export { matchesProject } from '../conversion-consent.js'

import { eventSchema, pathOnly } from './conversions.js'
import {
  type Checkpoint,
  type Issue,
  outcomeWindows,
} from './outcomes-analysis.js'
import { property, type RunContext } from './shared.js'

export const outcomeGoalSchema = z
  .strictObject({
    property,
    eventName: eventSchema,
    singleOrigin: z
      .string()
      .max(512)
      .describe(
        'The exact project origin. Confirm the GA4 property only measures this origin and paths identify distinct landing pages.',
      ),
  })
  .nullable()
  .optional()
  .describe(
    'Opt into GA4 organic landing-page event comparisons. Use the project’s confirmed property and event. On project.profile set, persists for future weekly runs. Null disables these comparisons.',
  )
export type OutcomeGoal = NonNullable<z.infer<typeof outcomeGoalSchema>>
type Window = { startDate: string; endDate: string }
type Side = Window & {
  count: number | null
  reason?: string
  observedAt?: string
}
type PageData =
  | { counts: Map<string, number>; reason?: never }
  | { reason: string; retry: boolean; counts?: never }
export type ConversionCheck = OutcomeGoal & {
  channel: 'Organic Search'
  computedAt: string
  scopeHash: string
  before: Side
  after: Side
  delta: number | null
  changePct: number | null
  retry: boolean
}
export const wrongGoal =
  'The GA4 checkpoint settings differ from the project. Confirm the property, event and single origin again before measuring conversions.'
function sameGoal(a: OutcomeGoal, b: OutcomeGoal) {
  return (
    a.eventName === b.eventName &&
    a.property === b.property &&
    a.singleOrigin === b.singleOrigin
  )
}

function exact(fieldName: string, value: string) {
  return {
    filter: {
      fieldName,
      stringFilter: { matchType: 'EXACT', caseSensitive: true, value },
    },
  }
}
const maxWindows = 24
const limit = 5000
export async function fetchOrganicWindow(
  w: Window,
  goal: Pick<OutcomeGoal, 'eventName' | 'property'>,
  ctx: RunContext,
): Promise<PageData> {
  try {
    // Only the event and channel go to Google. Match issue paths locally.
    const {
      rows,
      totalRows,
      rowCountKnown,
      metadata: m,
    } = await ga4Rows(
      goal.property,
      {
        dateRanges: [w],
        dimensions: [{ name: 'landingPage' }],
        metrics: [{ name: 'eventCount' }],
        dimensionFilter: {
          andGroup: {
            expressions: [
              exact('eventName', goal.eventName),
              exact('sessionDefaultChannelGroup', 'Organic Search'),
            ],
          },
        },
        limit,
      },
      { store: ctx.store, ...ctx.google },
    )
    if (!rowCountKnown && rows.length)
      return {
        reason:
          'GA4 omitted the row count. The landing page total could not be verified.',
        retry: true,
      }
    if (totalRows !== rows.length || rows.length >= limit)
      return {
        reason: 'GA4 landing rows were capped. Inspect the source report.',
        retry: false,
      }
    if (
      m?.subjectToThresholding ||
      m?.dataLossFromOtherRow ||
      (Array.isArray(m?.samplingMetadatas) && m.samplingMetadatas.length)
    )
      return {
        reason:
          'GA4 reported suppression, grouped rows or sampling. No complete count is available.',
        retry: false,
      }
    const counts = new Map<string, number>()
    for (const row of rows) {
      const path = String(row.landingPage)
      const n = Number(row.eventCount)
      if (
        !path.startsWith('/') ||
        pathOnly(path) !== path ||
        counts.has(path) ||
        !Number.isSafeInteger(n) ||
        n < 0
      )
        return {
          reason:
            'An organic path or count was unavailable, ambiguous or duplicated.',
          retry: false,
        }
      counts.set(path, n)
    }
    return { counts }
  } catch {
    return {
      reason:
        'GA4 could not return a valid report. Check access, property, quota and event configuration.',
      retry: true,
    }
  }
}

function issuePaths(issue: Issue, origin: string) {
  const paths = new Set<string>()
  for (const url of issue.urls) {
    try {
      const u = new URL(url)
      if (
        u.origin !== origin ||
        u.username ||
        u.password ||
        u.search ||
        u.hash ||
        pathOnly(u.pathname) !== u.pathname
      )
        return
      paths.add(u.pathname)
    } catch {
      return
    }
  }
  return paths.size ? paths : undefined
}

function evidenceHash(
  issue: Issue,
  paths: Set<string> | null | undefined,
  revision?: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        issue.shippedAt,
        ...Array.from(paths ?? []).sort(),
        ...(revision ? [revision] : []),
      ]),
    )
    .digest('hex')
}

export function currentEvidence(
  issue: Issue,
  check: ConversionCheck,
  goal: OutcomeGoal,
  revision?: string,
) {
  return (
    sameGoal(check, goal) &&
    check.channel === 'Organic Search' &&
    check.scopeHash ===
      evidenceHash(issue, issuePaths(issue, goal.singleOrigin), revision)
  )
}

export function conversionCheckpoints(
  goal: OutcomeGoal,
  ctx: RunContext,
  at: string,
  reasons: string[],
  checkScope: () => Promise<void>,
  recheckMissing = false,
  revision?: string,
) {
  const cache = new Map<string, Promise<PageData>>()
  const updates: { id: string; day: number; conversion: ConversionCheck }[] = []
  const read = (w: Window) => {
    const key = `${w.startDate}/${w.endDate}`
    const old = cache.get(key)
    if (old) return old
    if (cache.size >= maxWindows)
      return Promise.resolve<PageData>({
        reason: 'Per-run bound reached. Retry with fewer issue IDs.',
        retry: true,
      })
    const result = fetchOrganicWindow(w, goal, ctx)
    cache.set(key, result)
    return result
  }
  async function enrich(issue: Issue, cp: Checkpoint) {
    const prior = cp.conversion
    if (prior && !sameGoal(prior, goal)) {
      reasons.push(
        'A checkpoint already refers to a different event, property or origin. Kept its original measurement.',
      )
      return false
    }
    if (prior && !prior.retry && !(recheckMissing && prior.delta === null))
      return false
    if (!issue.shippedAt) return false
    const w = outcomeWindows(issue.shippedAt, cp.day)
    const paths = issuePaths(issue, goal.singleOrigin)
    const scopeHash = evidenceHash(issue, paths, revision)
    if (prior && prior.scopeHash !== scopeHash) {
      reasons.push(
        'The affected landing paths changed or the weekly event was reselected. Kept the earlier checkpoint without combining different pages.',
      )
      return false
    }
    let retry = false
    const side = async (dates: Window, previous?: Side): Promise<Side> => {
      if (previous && previous.count !== null) return previous
      if (!paths)
        return {
          ...dates,
          count: null,
          reason:
            'Check all affected paths. Only public unparameterized URLs on the confirmed origin can be compared.',
        }
      const result = await read(dates)
      if (!result.counts) {
        retry ||= result.retry
        return { ...dates, count: null, reason: result.reason }
      }
      let count = 0
      for (const path of paths) {
        const n = result.counts.get(path)
        if (n === undefined)
          return {
            ...dates,
            count: null,
            reason:
              'GA4 omitted at least one affected landing page. No zero was inferred.',
          }
        count += n
      }
      if (!Number.isSafeInteger(count))
        return {
          ...dates,
          count: null,
          reason: 'The count exceeds numeric precision.',
        }
      return { ...dates, count, observedAt: at }
    }
    await checkScope()
    const [before, after] = await Promise.all([
      side(w.before, prior?.before),
      side(w.after, prior?.after),
    ])
    // Requests already in flight may have completed under a revoked approval.
    await checkScope()
    const delta =
      after.count !== null && before.count !== null
        ? after.count - before.count
        : null
    const changePct =
      delta === null || !before.count
        ? null
        : Math.round((delta / before.count) * 1000) / 10
    const conversion: ConversionCheck = {
      ...goal,
      channel: 'Organic Search',
      computedAt: at,
      scopeHash,
      before,
      after,
      delta,
      changePct,
      retry,
    }
    if (before.reason) reasons.push(before.reason)
    if (after.reason) reasons.push(after.reason)
    cp.conversion = conversion
    updates.push({ id: issue.id, day: cp.day, conversion })
    return true
  }
  return { updates, enrich, windows: () => cache.size }
}
