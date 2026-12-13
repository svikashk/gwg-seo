import {
  checkpointStatus,
  readApproval,
  sameSelection,
} from './conversion-consent.js'
import { GwgError } from './model.js'
import { runReport } from './registry.js'
import type { LocalStore } from './store.js'

/** Explicit local consent for the weekly job. Setup makes no provider call. */
export async function configureCheckpoints(
  store: LocalStore,
  name: string,
  clear: boolean,
  ask?: (question: string) => Promise<string>,
) {
  if (typeof clear !== 'boolean')
    throw new GwgError(
      'INVALID_INPUT',
      'Use a boolean to choose whether to clear organic checks.',
    )
  const selection = await store.projectState(name)
  const { project } = selection
  const approval = await readApproval(store, name)
  const current = checkpointStatus(selection, approval)
  const { analyticsProperty: property, conversionEvent: eventName } = project
  const singleOrigin = new URL(project.url).origin
  if (!clear && (!property || !eventName))
    throw new GwgError(
      'NO_CONVERSION',
      `Choose the completed action first with gwg-seo project conversions ${name}.`,
    )
  if (!ask)
    throw new GwgError(
      'INTERACTIVE_REQUIRED',
      'Use an interactive terminal or set the explicit outcomeGoal on project.profile.',
    )
  const question = clear
    ? `Stop future GA4 landing page checks for ${name} (${approval.outcomeGoal?.eventName ?? 'no event approved'}, property ${approval.outcomeGoal?.property ?? 'unset'})? Previous results and the weekly all-channel summary stay available. [y/N] `
    : `Does GA4 property ${property} measure only ${singleOrigin}, with each landing path identifying one page? If so, track ${eventName} in Organic Search sessions at 7, 28, 56 and 90 days after each fix? This allows issues.outcomes and weekly runs to read GA4, including prior shipments, and save counts locally. No schedule will be installed. [y/N] `
  if (!/^y(es)?$/i.test((await ask(question)).trim()))
    return { project: name, saved: false, checkpointStatus: current }
  if (
    !sameSelection(selection, await store.projectState(name)) ||
    JSON.stringify(approval) !== JSON.stringify(await readApproval(store, name))
  )
    throw new GwgError(
      'PROJECT_CHANGED',
      'The weekly event or its organic approval changed during confirmation. Review the project and try again.',
    )
  const outcomeGoal = clear ? null : { property, eventName, singleOrigin }
  const result = await runReport(
    'project.profile',
    { action: 'set', project: name, outcomeGoal },
    { store },
  )
  return {
    project: name,
    saved: true,
    outcomeGoal,
    checkpointStatus: (result.data as { checkpointStatus: typeof current })
      .checkpointStatus,
  }
}
