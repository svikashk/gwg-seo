import {
  checkpointStatus,
  readApproval,
  sameSelection,
} from './conversion-consent.js'
import { GwgError } from './model.js'
import { conversions, triggerGuidance } from './reports/conversions.js'
import type { RunContext } from './reports/shared.js'
import { LocalStore } from './store.js'

type Setup = {
  project: string
  property?: string
  eventName?: string
  label?: string
  confirm?: boolean
  clear?: boolean
  ask?: (question: string) => Promise<string>
}
type Preview = {
  events: { name: string; count: number; keyEvents: number | null }[]
  eventName: string | null
  observed: boolean
  totals: { count: number | null; keyEvents: number | null }
  startDate: string
  endDate: string
  byChannel: { channel: string; count: number }[]
  countScope: 'requested-breakdown' | 'returned-rows'
  rowCountKnown: boolean
  truncated: boolean
  thresholded: boolean
  sampled: boolean
  groupedOther: boolean
}
const yes = (v: string) => /^(y|yes)$/i.test(v.trim())
/** Explicit local choice. Never change Google settings or silently pick the largest event. */
export async function configureConversions(
  options: Setup,
  ctx: RunContext = {},
) {
  if (
    (options.confirm !== undefined && typeof options.confirm !== 'boolean') ||
    (options.clear !== undefined && typeof options.clear !== 'boolean')
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use a boolean for confirm and clear. Only true confirms a change.',
    )
  const store = ctx.store ?? new LocalStore()
  const selection = await store.projectState(options.project)
  const { project: current } = selection
  const approval = await readApproval(store, current.name)
  const status = checkpointStatus(selection, approval)
  const recheck = async () => {
    const latest = await store.projectState(options.project)
    if (
      !sameSelection(selection, latest) ||
      JSON.stringify(approval) !==
        JSON.stringify(await readApproval(store, current.name))
    )
      throw new GwgError(
        'PROJECT_CHANGED',
        'Project or organic check approval changed during setup. Review it and try again.',
      )
    return latest.project
  }
  const statusAfter = async () =>
    checkpointStatus(
      await store.projectState(current.name),
      await readApproval(store, current.name),
    )
  const pauseNotice =
    'Organic checks will pause. Restoring a previous choice still requires fresh approval. Existing measurements stay in the issue history.'
  const { ask } = options
  const unchanged = {
    saved: false,
    checkpointStatus: status,
    project: current.name,
    currentEvent: current.conversionEvent ?? null,
  }
  if (options.clear) {
    if (
      options.eventName !== undefined ||
      options.label !== undefined ||
      options.property !== undefined
    )
      throw new GwgError(
        'INVALID_INPUT',
        'Clear a choice separately from choosing an event.',
      )
    if (
      !options.confirm &&
      !(
        ask &&
        yes(
          await ask(
            `Clear the local event choice ${current.conversionEvent ?? '(unset)'} for ${current.name} on property ${current.analyticsProperty ?? '(unset)'}? ${status.state === 'active' ? pauseNotice : status.message} [y/N] `,
          ),
        )
      )
    )
      return unchanged
    const latest = await recheck()
    await store.putProject({
      ...latest,
      conversionEvent: undefined,
      conversionLabel: undefined,
    })
    const after = await statusAfter()
    return {
      ...unchanged,
      saved: true,
      currentEvent: null,
      checkpointStatus: after,
      nextStep: after.nextStep,
    }
  }
  let property = options.property ?? current.analyticsProperty
  if (!property && ask)
    property = (
      await ask('Which numeric GA4 property ID should I read? Enter to skip. ')
    ).trim()
  if (!property && ask) return unchanged
  if (!property || !/^\d{1,20}$/.test(property))
    throw new GwgError(
      'INVALID_PROPERTY',
      'Choose a numeric GA4 property with --property.',
    )
  if (options.confirm && !options.eventName)
    throw new GwgError(
      'INVALID_INPUT',
      'Specify --event with --confirm. No event is selected automatically.',
    )
  const read = async (eventName?: string) => {
    const input = conversions.schema.safeParse({
      property,
      ...(eventName ? { eventName, summaryOnly: true } : { discovery: true }),
    })
    if (!input.success)
      throw new GwgError(
        'INVALID_INPUT',
        'Check property and exact event name.',
      )
    const result = await conversions.run(input.data, { ...ctx, store })
    return { ...(result.data as Preview), coverage: result.coverage }
  }
  let eventName = options.eventName
  if (!eventName) {
    const discovery = await read()
    const { events, startDate, endDate } = discovery
    const question =
      'Which event records a completed business action, such as a confirmed booking, signup or purchase?'
    if (!ask)
      return {
        ...unchanged,
        property,
        events,
        startDate,
        endDate,
        truncated: discovery.truncated,
        rowCountKnown: discovery.rowCountKnown,
        coverage: discovery.coverage,
        nextStep: events.length
          ? `${question} Preview it with --event NAME.`
          : 'No recent events found. Preview a known exact name with --event NAME or check tracking, access and the reporting window. Your saved choice is unchanged.',
      }
    let offset = 0
    let correction = ''
    while (!eventName) {
      const lines = events
        .slice(offset, offset + 12)
        .map(
          (e, i) =>
            `${i + offset + 1}. ${e.name}   ${e.count} occurrences   ${e.keyEvents ?? 'unknown'} key events`,
        )
      const selection = (
        await ask(
          [
            `GA4 property ${property}   ${startDate} to ${endDate}`,
            `Current local choice for ${current.name} is ${current.conversionEvent ?? 'unset'}.`,
            ...(events.length
              ? lines
              : [
                  'GA4 returned no recent event names. Type a known exact name to preview it or press Enter to keep the saved choice.',
                ]),
            ...(!discovery.rowCountKnown ||
            discovery.truncated ||
            discovery.groupedOther ||
            discovery.thresholded ||
            discovery.sampled
              ? [
                  'GA4 may have omitted events. Review coverage before choosing.',
                ]
              : []),
            ...(correction ? [correction] : []),
            question,
            !events.length
              ? 'Exact name or Enter to cancel. '
              : `Choose a number or type the exact name, even if unlisted${events.length > 12 ? ', n for next page' : ''}. Enter to cancel. `,
          ].join('\n'),
        )
      ).trim()
      if (!selection) return unchanged
      if (selection === 'n' && events.length > 12) {
        offset = offset + 12 < events.length ? offset + 12 : 0
        continue
      }
      correction =
        'No match. Use a listed number or type an exact case-sensitive GA4 name of up to 40 letters, numbers or underscores, starting with a letter.'
      eventName = /^\d+$/.test(selection)
        ? events[Number(selection) - 1]?.name
        : /^\p{L}[\p{L}\p{N}_]{0,39}$/u.test(selection)
          ? selection
          : undefined
    }
  }
  if (!/^\p{L}[\p{L}\p{N}_]{0,39}$/u.test(eventName))
    throw new GwgError(
      'INVALID_INPUT',
      'Use the exact event name as reported by GA4.',
    )
  const preview = await read(eventName)
  const {
    observed,
    startDate,
    endDate,
    totals,
    thresholded,
    truncated,
    sampled,
    groupedOther,
  } = preview
  const organic =
    preview.byChannel.find((group) => group.channel === 'organic')?.count ??
    null
  const willPause =
    status.state === 'active' &&
    (property !== current.analyticsProperty ||
      eventName !== current.conversionEvent)
  const result = {
    ...unchanged,
    wouldPauseCheckpoints: willPause,
    countScope: preview.countScope,
    coverage: preview.coverage,
    rowCountKnown: preview.rowCountKnown,
    organicOccurrences: organic,
    triggerCheck: triggerGuidance(eventName),
    property,
    eventName,
    startDate,
    endDate,
    observed,
    totals,
    thresholded,
    truncated,
    sampled,
    groupedOther,
  }
  if (!observed || !totals.count)
    return {
      ...result,
      nextStep:
        'No positive occurrences observed. Check the trigger and event name. Your previous choice is unchanged.',
    }
  const coverageNote =
    preview.countScope === 'returned-rows'
      ? 'GA4 coverage is limited. Counts cover only returned rows. '
      : ''
  const organicNote =
    organic === null
      ? 'No Organic Search row was returned. Its count is unknown.'
      : `Organic Search accounted for ${organic} of these occurrences.`
  const warning = `${coverageNote}${organicNote} Repeat actions can count more than once. ${triggerGuidance(eventName)}`
  let label =
    options.label?.trim() ||
    (property === current.analyticsProperty &&
    eventName === current.conversionEvent
      ? current.conversionLabel
      : undefined)
  if (ask && !options.confirm) {
    label =
      (
        await ask(
          `GA4 property ${property}, ${startDate} to ${endDate}. ${eventName} recorded ${totals.count} occurrences across returned channels and ${totals.keyEvents ?? 'unknown'} key events. ${warning}\nWhat does a successful ${eventName} mean? Use a business label without personal data, or press Enter for ${label ?? eventName}. `,
        )
      ).trim() || label
  }
  label ??= eventName
  if (
    !label.trim() ||
    label.length > 100 ||
    /[@?\p{Cc}\p{Cf}]|:\/\/|www\./iu.test(label)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use a business label of 1 to 100 characters.',
    )
  const confirmed =
    options.confirm ||
    (ask &&
      yes(
        await ask(
          `Save "${label}" (${eventName}) for project ${current.name}, GA4 property ${property}${current.analyticsProperty && current.analyticsProperty !== property ? ` replacing ${current.analyticsProperty}` : ''}? Weekly progress will read this event. Google settings stay unchanged. ${willPause ? pauseNotice : status.message} [y/N] `,
        ),
      ))
  if (!confirmed)
    return {
      ...result,
      label,
      nextStep:
        'Preview only. To save, confirm the event in setup or pass --event NAME --confirm.',
    }
  const latest = await recheck()
  await store.putProject({
    ...latest,
    analyticsProperty: property,
    conversionEvent: eventName,
    conversionLabel: label,
  })
  const after = await statusAfter()
  return {
    ...result,
    checkpointStatus: after,
    saved: true,
    currentEvent: eventName,
    label,
    nextStep:
      after.state === 'paused'
        ? after.nextStep
        : `gwg-seo reports run analytics.conversions --project ${current.name}`,
  }
}
