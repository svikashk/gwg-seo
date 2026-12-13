import { configureConversions } from './conversion-setup.js'
import { GwgError } from './model.js'
import { runReport } from './registry.js'
import {
  type CommercialInput,
  commercialInput,
} from './reports/commercial-priority.js'
import { eventSchema } from './reports/conversions.js'
import {
  type CustomerFit,
  confirmedFit,
  customerFitSchema,
  fitSignature,
  normalizeFit,
} from './reports/customer-fit.js'
import { addDays } from './reports/outcomes-analysis.js'
import { isoDay, property, type RunContext } from './reports/shared.js'
import type { LocalStore } from './store.js'

type Ask = (question: string) => Promise<string>
const metrics = [
  'qualified-contacts',
  'qualified-open-pipeline',
  'won-revenue',
  'qualified-icp',
  'declining-pipeline',
] as const

/** No implicit network reads. Without a terminal or a deliberate selection,
 * use the existing issue ledger alone. */
export async function today(
  project: string,
  ctx: RunContext & { store: LocalStore },
  ask?: Ask,
) {
  const baseline = await runReport('issues.next', { project }, ctx)
  if (!ask || !(baseline.data as { actionable: number }).actionable)
    return baseline
  const original = await ctx.store.projectState(project)
  const p = original.project
  let revision = original.revision
  const origin = new URL(p.url).origin
  let event =
    property.safeParse(p.analyticsProperty).success &&
    eventSchema.safeParse(p.conversionEvent).success
      ? p.conversionEvent
      : undefined
  const endDate = addDays(isoDay(ctx.now ?? new Date()), -3)
  const startDate = addDays(endDate, -27)
  const keep = (reason: string) => {
    const warning = `${reason} Kept the original ranking.`
    baseline.coverage.status = 'partial'
    baseline.coverage.reasons.push(warning)
    const data = baseline.data as { summary: string }
    data.summary = `${warning}\n\n${data.summary}`
    return baseline
  }
  const choice = (
    await ask(
      [
        'What should guide today’s work?',
        '1  Current priorities from this project (default)',
        ...(event
          ? [`2  ${event} in GA4 Organic Search sessions`]
          : property.safeParse(p.analyticsProperty).success
            ? ['2  Choose the completed GA4 action to count for this project']
            : [`   To set up GA4, run gwg-seo project conversions ${project}`]),
        '3  Qualified contacts from a saved organic CRM report',
        '4  Qualified open pipeline from a saved organic CRM report',
        '5  Closed-won value from a saved organic CRM report',
        '6  Qualified contacts in your target industries from a saved organic CRM report',
        '7  Qualified organic open pipeline on pages losing clicks and average position',
        'Choose a number [1] ',
      ].join('\n'),
    )
  ).trim()
  if (!choice || choice === '1') return baseline
  let commercial: CommercialInput
  let approvedRule: CustomerFit | undefined
  const currentRule = async () =>
    confirmedFit(
      await ctx.store.read(`profile-${project}`),
      await ctx.store.project(project),
    )
  const criteriaChanged = () =>
    keep(
      'The project or customer fit rule changed during review. Restart the selection.',
    )
  if (
    choice === '2' &&
    !event &&
    property.safeParse(p.analyticsProperty).success
  ) {
    const approved = await ask(
      `Read recent event names and preview one action for GA4 property ${p.analyticsProperty}? You can review counts before saving a choice. [y/N] `,
    )
    if (!/^y(es)?$/i.test(approved.trim())) return baseline
    const current = await ctx.store.project(project)
    if (
      current.analyticsProperty !== p.analyticsProperty ||
      current.conversionEvent !== p.conversionEvent ||
      current.url !== p.url
    )
      return keep('The project changed. Restart the selection.')
    try {
      const setup = await configureConversions(
        { project, property: p.analyticsProperty, ask },
        ctx,
      )
      if (!setup.saved || !setup.currentEvent)
        return 'nextStep' in setup && setup.nextStep
          ? keep(setup.nextStep)
          : baseline
      event = setup.currentEvent
      revision = (await ctx.store.projectState(project)).revision
    } catch {
      return keep(
        'Event setup did not finish. Check the property, exact event name, label and access. Retry project conversions.',
      )
    }
  }
  if (choice === '2' && event) {
    const answer = await ask(
      `Confirm the exact event ${event} and that GA4 property ${p.analyticsProperty} covers only ${origin}, with distinct landing paths. May I read ${startDate} through ${endDate} and save its all-channel landing and source breakdown locally? Only Organic Search occurrences affect ranking. Repeats count. [y/N] `,
    )
    if (!/^y(es)?$/i.test(answer.trim())) return baseline
    let snapshot: string
    try {
      const { project: latest, revision: latestRevision } =
        await ctx.store.projectState(project)
      if (
        latestRevision !== revision ||
        latest.conversionEvent !== event ||
        latest.analyticsProperty !== p.analyticsProperty ||
        new URL(latest.url).origin !== origin
      )
        return keep(
          'The selected event, property or project origin changed. Restart the selection.',
        )
      const result = await runReport(
        'analytics.conversions',
        {
          project,
          property: p.analyticsProperty,
          eventName: event,
          startDate,
          endDate,
        },
        ctx,
      )
      const data = result.data as {
        rowCountKnown?: boolean
        countScope?: string
      }
      if (
        result.coverage.status === 'unavailable' ||
        !data.rowCountKnown ||
        data.countScope !== 'requested-breakdown'
      )
        return keep(
          'GA4 did not confirm a complete event breakdown. Check the reported row count, limits, grouping, sampling and thresholds.',
        )
      const { project: checked, revision: checkedRevision } =
        await ctx.store.projectState(project)
      if (
        checkedRevision !== revision ||
        checked.conversionEvent !== event ||
        checked.analyticsProperty !== p.analyticsProperty ||
        new URL(checked.url).origin !== origin
      )
        return keep(
          'The project changed during the GA4 read. No comparison was saved.',
        )
      snapshot = await ctx.store.save(result)
    } catch {
      return keep(
        'GA4 evidence could not be read or saved. Check analytics.conversions, the selected property, event data and local storage.',
      )
    }
    commercial = { metric: 'organic-events', snapshot, singleOrigin: origin }
  } else if (/^[34567]$/.test(choice)) {
    const metric = metrics[Number(choice) - 3]
    if (metric === 'qualified-icp') {
      approvedRule = await currentRule()
      if (!approvedRule) {
        const industries = (
          await ask(
            'Which exact CRM industry values count? Enter comma-separated codes or press Enter to skip. Use only non-personal values. ',
          )
        ).trim()
        if (!industries) return baseline
        const qualifiedStage = (
          await ask(
            'Minimum stage reached (lead, mql, sql, opportunity or customer)? Press Enter to skip. ',
          )
        )
          .trim()
          .toLowerCase()
        if (!qualifiedStage) return baseline
        const parsed = customerFitSchema.safeParse({
          industries: industries.split(','),
          qualifiedStage,
        })
        if (!parsed.success)
          return keep(
            'Check industry values and the minimum stage. Use project.profile for codes containing commas. No rule was saved.',
          )
        const candidate = normalizeFit(parsed.data)
        const save = await ask(
          `Save ${JSON.stringify(candidate.industries)} and stage ${candidate.qualifiedStage} locally for ${origin}? This changes the project rule even if you skip ranking. No CRM read. [y/N] `,
        )
        if (!/^y(es)?$/i.test(save?.trim() ?? '')) return baseline
        if (
          new URL((await ctx.store.project(project)).url).origin !== origin ||
          (await currentRule())
        )
          return criteriaChanged()
        await runReport(
          'project.profile',
          { project, action: 'set', customerFit: candidate },
          ctx,
        )
        approvedRule = candidate
      }
    }
    const window = (
      baseline.data as {
        trafficScope?: { startDate: string | null; endDate: string | null }
      }
    ).trafficScope
    const dates =
      window?.startDate && window.endDate
        ? `${window.startDate} through ${window.endDate}`
        : `${startDate} through ${endDate}`
    const snapshot = (
      await ask(
        (approvedRule
          ? `Choose a cohort using customerFitProject ${project}, stage ${approvedRule.qualifiedStage} and industries ${JSON.stringify(approvedRule.industries)}. `
          : '') +
          (metric === 'declining-pipeline'
            ? 'Use a report with Search Console page data for this window and the preceding 28 days. Current clicks and impressions must match the ledger. '
            : '') +
          `Enter a local organic-only crm.organic-pipeline snapshot ID for ${origin}. Use the 28 days from ${dates}. Press Enter to skip. `,
      )
    ).trim()
    if (!snapshot) return baseline
    const parsed = commercialInput.safeParse({ metric, snapshot })
    if (!parsed.success)
      throw new GwgError(
        'INVALID_INPUT',
        'Use a snapshot ID from gwg-seo snapshots list.',
      )
    commercial = parsed.data
  } else
    throw new GwgError(
      'INVALID_INPUT',
      'Choose one of the listed numbers. Use project conversions to set a GA4 event first.',
    )
  const result = await runReport('issues.next', { project, commercial }, ctx)
  if (commercial.metric !== 'organic-events') {
    const scope = (
      result.data as {
        commercial?: {
          matched: number
          customerFit?: { fingerprint: string }
          previousWindow?: { startDate: string; endDate: string }
          origin?: string
          source?: string
          unit?: string
          startDate?: string
          endDate?: string
        }
      }
    ).commercial
    if (scope?.matched) {
      if (scope.origin !== origin)
        return keep('The project origin changed. Restart the selection.')
      if (
        approvedRule &&
        scope.customerFit?.fingerprint !==
          fitSignature(approvedRule).fingerprint
      )
        return criteriaChanged()
      const comparison = scope.previousWindow
        ? `Compare with ${scope.previousWindow.startDate} through ${scope.previousWindow.endDate}. Confirm the same search property, channel and page grouping in both periods. The amounts show exposure only. `
        : ''
      const answer = await ask(
        `${comparison}Use ${scope.unit} from ${scope.source}, ${scope.startDate} through ${scope.endDate}? Confirm the cohort, including that query strings and trailing slashes do not distinguish products. [y/N] `,
      )
      if (!/^y(es)?$/i.test(answer?.trim() ?? '')) return baseline
      if (
        scope.previousWindow &&
        new URL((await ctx.store.project(project)).url).origin !== origin
      )
        return keep('The project origin changed. Restart the selection.')
      if (approvedRule) {
        const latest = await currentRule()
        if (
          !latest ||
          new URL((await ctx.store.project(project)).url).origin !== origin ||
          fitSignature(latest).fingerprint !== scope.customerFit?.fingerprint
        )
          return criteriaChanged()
      }
    }
  }
  return result
}
