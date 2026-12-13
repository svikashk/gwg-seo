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
  const project = await store.project(name)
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
    ? 'Stop future GA4 landing page checks for this project? Previous results and the weekly all-channel summary stay available. [y/N] '
    : `Does GA4 property ${property} measure only ${singleOrigin}, with each landing path identifying one page? If so, track ${eventName} in Organic Search sessions at 7, 28, 56 and 90 days after each fix? This allows issues.outcomes and weekly runs to read GA4, including prior shipments, and save counts locally. No schedule will be installed. [y/N] `
  if (!/^y(es)?$/i.test((await ask(question)).trim()))
    return { project: name, saved: false }
  const outcomeGoal = clear ? null : { property, eventName, singleOrigin }
  await runReport(
    'project.profile',
    { action: 'set', project: name, outcomeGoal },
    { store },
  )
  return { project: name, saved: true, outcomeGoal }
}
