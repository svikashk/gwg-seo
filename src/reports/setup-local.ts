import { z } from 'zod'
import {
  checkpointStatus,
  type Selection,
  sameSelection,
} from '../conversion-consent.js'
import { failure, report, webUrl } from '../model.js'
import type { LocalStore } from '../store.js'
import { outcomeGoalSchema } from './conversion-checkpoints.js'
import { eventSchema, triggerGuidance } from './conversions.js'
import { property, type RunContext } from './shared.js'
import { storeOf } from './technical-crawl.js'

export type SetupCheck = {
  check: string
  status: 'ok' | 'warning' | 'failed' | 'skipped'
  detail: string
}
type Settings = {
  project: 'loaded' | 'missing' | 'invalid' | 'unset'
  searchConsole: boolean
  analytics: boolean
  event: 'selected' | 'unset' | 'invalid' | 'unknown'
}
const unknown = (message: string, nextStep: string) => ({
  state: 'unknown' as const,
  message,
  nextStep,
})

// Inspect just the approval fields. Never put the profile, its webhook, or any
// caller-provided identifier into output, including instructions and errors.
async function approval(store: LocalStore, selection: Selection) {
  const { project } = selection
  try {
    const raw = await store.read<unknown>(`profile-${project.name}`)
    const saved =
      raw === undefined
        ? undefined
        : z
            .object({
              project: z.literal(project.name),
              outcomeGoal: outcomeGoalSchema,
              outcomeRevision: z.uuid().optional(),
            })
            .parse(raw)
    const goal = saved?.outcomeGoal
    if (goal && new URL(webUrl(goal.singleOrigin)).origin !== goal.singleOrigin)
      throw Error('Invalid origin')
    if (!goal && saved?.outcomeRevision)
      throw Error('Unexpected approval revision')
    if (!sameSelection(selection, await store.projectState(project.name)))
      return unknown(
        'The weekly selection changed during the check.',
        'Rerun gwg-seo project status PROJECT.',
      )
    return checkpointStatus(
      {
        ...selection,
        project: { ...project, name: 'PROJECT' },
      },
      saved ?? {},
    )
  } catch {
    return unknown(
      'The saved organic checkpoint approval could not be verified.',
      'Check the local project profile and restore a valid copy before confirming approval.',
    )
  }
}

export async function localSetup(
  name: string | undefined,
  credentials: Record<string, boolean>,
  ctx: RunContext,
) {
  const setup: Settings = {
    project: 'unset',
    searchConsole: false,
    analytics: false,
    event: 'unknown',
  }
  const checks: SetupCheck[] = []
  const gaps: string[] = []
  let status: ReturnType<typeof checkpointStatus> | ReturnType<typeof unknown> =
    unknown(
      'A saved project is required to check organic approval.',
      'Run gwg-seo project status PROJECT with an existing project.',
    )
  if (name) {
    const store = storeOf(ctx)
    try {
      const selection = await store.projectState(name)
      const p = selection.project
      if (
        p.name !== name ||
        typeof p.url !== 'string' ||
        !z.uuid().optional().safeParse(selection.revision).success
      )
        throw Error('Invalid project')
      webUrl(p.url)
      setup.project = 'loaded'
      setup.searchConsole =
        typeof p.searchConsoleSite === 'string' && !!p.searchConsoleSite.trim()
      setup.analytics = property.safeParse(p.analyticsProperty).success
      setup.event =
        p.conversionEvent === undefined
          ? 'unset'
          : setup.analytics && eventSchema.safeParse(p.conversionEvent).success
            ? 'selected'
            : 'invalid'
      checks.push({
        check: 'project',
        status: 'ok',
        detail: 'Loaded saved project settings.',
      })
      const selected = setup.event === 'selected'
      const detail =
        selected && p.conversionEvent
          ? `A weekly GA4 event is selected. ${triggerGuidance(p.conversionEvent)}`
          : setup.event === 'invalid'
            ? 'The saved event or GA4 property is invalid. Review the property and run gwg-seo project conversions PROJECT.'
            : 'Which GA4 event records a completed business action? Run gwg-seo project conversions PROJECT to choose one.'
      checks.push({
        check: 'conversion-event',
        status: selected ? 'ok' : 'warning',
        detail,
      })
      status = await approval(store, selection)
      if (status.state === 'unknown') gaps.push(status.message)
      else if (setup.event === 'invalid')
        status = { ...status, nextStep: detail }
      checks.push({
        check: 'organic-checkpoints',
        status:
          status.state === 'paused' || status.state === 'unknown'
            ? 'warning'
            : 'ok',
        detail: status.message,
      })
    } catch (error) {
      setup.project =
        failure(error).code === 'PROJECT_MISSING' ? 'missing' : 'invalid'
      const detail =
        setup.project === 'missing'
          ? 'Project was not found. Check the saved project name.'
          : 'Could not load a valid local project. Check the file and its permissions.'
      gaps.push(detail)
      checks.push({ check: 'project', status: 'failed', detail })
    }
  } else {
    checks.push({
      check: 'project',
      status: 'skipped',
      detail: 'No saved project requested.',
    })
  }
  for (const check of ['google-access', 'robots', 'sitemap'])
    checks.push({
      check,
      status: 'skipped',
      detail: 'Offline mode. No request was made.',
    })
  return report(
    'setup.status',
    { mode: 'local', setup, checkpointStatus: status, checks, credentials },
    gaps,
    checks
      .filter((c) => c.status === 'failed')
      .map((c) => ({
        code: 'setup-project',
        severity: 'error' as const,
        url: 'local',
        observation: c.detail,
        verify: status.nextStep,
      })),
    [
      'Offline settings only. Credential flags indicate presence. Access, website responses, event activity and scheduled runs were not verified.',
      'The weekly selection and approval to measure organic outcomes are separate. Replace PROJECT with the saved project name when running commands locally.',
    ],
  )
}
