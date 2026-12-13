import { createHash } from 'node:crypto'
import { GwgError } from './model.js'
import type { OutcomeGoal } from './reports/conversion-checkpoints.js'
import type { LocalStore, Project } from './store.js'

export type Approval = {
  outcomeGoal?: OutcomeGoal | null
  outcomeRevision?: string
}
export type Selection = { project: Project; revision?: string }

export function matchesProject(goal: OutcomeGoal, project: Project) {
  return (
    goal.property === project.analyticsProperty &&
    goal.eventName === project.conversionEvent &&
    goal.singleOrigin === new URL(project.url).origin
  )
}

// Re-selecting the old string cannot renew permission. A legacy project and
// matching legacy profile both lack a revision until the first scope change.
export function checkpointStatus(
  { project, revision }: Selection,
  approval: Approval,
) {
  const goal = approval.outcomeGoal
  const selected = !!project.analyticsProperty && !!project.conversionEvent
  const state = !goal
    ? 'off'
    : matchesProject(goal, project) && revision === approval.outcomeRevision
      ? 'active'
      : 'paused'
  const nextStep =
    state === 'active'
      ? `To stop future organic checks, run gwg-seo project checkpoints ${project.name} --clear.`
      : selected
        ? `Confirm the event, property and single site with gwg-seo project checkpoints ${project.name} before tracking organic results.`
        : `Choose the completed action with gwg-seo project conversions ${project.name} before approving organic checks.`
  const message =
    state === 'paused'
      ? 'Organic checks are paused. A change to the weekly choice or site requires fresh approval. Saved measurements remain in the issue history.'
      : state === 'active'
        ? 'Organic checks have separate approval for the current weekly event.'
        : 'Organic checks are off.'
  return { state, message, nextStep } as const
}
export async function readApproval(
  store: LocalStore,
  name: string,
): Promise<Approval> {
  const profile = await store.read<Approval>(`profile-${name}`)
  return {
    outcomeGoal: profile?.outcomeGoal,
    outcomeRevision: profile?.outcomeRevision,
  }
}
export function sameSelection(a: Selection, b: Selection) {
  return (
    a.revision === b.revision &&
    a.project.url === b.project.url &&
    a.project.analyticsProperty === b.project.analyticsProperty &&
    a.project.conversionEvent === b.project.conversionEvent &&
    a.project.conversionLabel === b.project.conversionLabel
  )
}

// A weekly job can span a crawl, token refresh and multiple provider reads.
// Re-read the saved scope between those operations. A return to an old event
// name still has a different revision. Do not reject unrelated profile edits.
export function measurementGuard(
  store: LocalStore,
  selection: Selection,
  approval: Approval,
) {
  const name = selection.project.name
  const expected = JSON.stringify({
    outcomeGoal: approval.outcomeGoal,
    outcomeRevision: approval.outcomeRevision,
  })
  let stopped = false
  return async () => {
    if (!stopped) {
      try {
        const [latest, current] = await Promise.all([
          store.projectState(name),
          readApproval(store, name),
        ])
        if (
          !stopped &&
          latest.project.name === name &&
          sameSelection(selection, latest) &&
          JSON.stringify(current) === expected
        )
          return
      } catch {
        // A missing or unreadable selection cannot authorize another read.
      }
    }
    stopped = true
    throw new GwgError(
      'PROJECT_CHANGED',
      'GA4 settings or organic approval changed or could not be verified. Check project status before retrying. Earlier completed issues may already be saved.',
    )
  }
}

type Row = Record<string, unknown>
const object = (x: unknown): Row =>
  x && typeof x === 'object' && !Array.isArray(x) ? (x as Row) : {}
export function checkpointColumns(data: Row) {
  const status = object(data.checkpointStatus)
  if (!status.state) return {}
  return {
    checkpointState: status.state,
    checkpointNote: status.message,
    checkpointNextStep: status.nextStep,
  }
}
export function weeklyColumns(data: Row) {
  if (!data.checkpointStatus) return {}
  const goal = object(data.conversionGoal)
  return {
    ...checkpointColumns(data),
    excludedConversionChecks: data.excludedConversionChecks,
    includedConversionChecks: Array.isArray(data.conversionChecks)
      ? data.conversionChecks.length
      : 0,
    weeklyProperty: goal.property,
    weeklyEvent: goal.eventName,
    weeklyStart: goal.startDate,
    weeklyEnd: goal.endDate,
    weeklyAllChannelOccurrences: goal.count,
    weeklyKeyEvents: goal.keyEvents,
    weeklyObserved: goal.observed,
    weeklyLimited: goal.limited,
  }
}

// A scope check for accidental reuse, not an authenticity signature. Include
// the selection revision even when two event strings are identical.
export function rankingKey(
  { project, revision }: Selection,
  dates: { startDate: string; endDate: string },
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'ga4-priority-v1',
        project.name,
        new URL(project.url).origin,
        revision ?? null,
        project.analyticsProperty,
        project.conversionEvent,
        dates.startDate,
        dates.endDate,
      ]),
    )
    .digest('hex')
}
