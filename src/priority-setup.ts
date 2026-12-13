import { GwgError } from './model.js'
import { runReport } from './registry.js'
import {
  type CommercialInput,
  commercialInput,
} from './reports/commercial-priority.js'
import type { RunContext } from './reports/shared.js'
import type { LocalStore } from './store.js'

type Ask = (question: string) => Promise<string>
const metrics = [
  'qualified-contacts',
  'qualified-open-pipeline',
  'won-revenue',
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
  const p = await ctx.store.project(project)
  const origin = new URL(p.url).origin
  const event = p.analyticsProperty && p.conversionEvent
  const choice = (
    await ask(
      [
        'What should guide today’s work?',
        '1  Current priorities from this project (default)',
        ...(event
          ? [`2  ${event} in GA4 Organic Search sessions`]
          : [
              `   To choose a GA4 event first, run gwg-seo project conversions ${project}`,
            ]),
        '3  Qualified contacts from a saved organic CRM report',
        '4  Qualified open pipeline from a saved organic CRM report',
        '5  Closed-won value from a saved organic CRM report',
        'Choose a number [1] ',
      ].join('\n'),
    )
  ).trim()
  if (!choice || choice === '1') return baseline
  let commercial: CommercialInput
  if (choice === '2' && event) {
    const answer = await ask(
      `Does GA4 property ${p.analyticsProperty} cover only ${origin}, and may I read the last complete 28-day report for ${event} and save its landing-page and source breakdown locally? [y/N] `,
    )
    if (!/^y(es)?$/i.test(answer.trim())) return baseline
    let snapshot: string
    try {
      const result = await runReport(
        'analytics.conversions',
        { property: p.analyticsProperty, eventName: event },
        ctx,
      )
      if (result.coverage.status === 'unavailable') throw new Error()
      snapshot = await ctx.store.save(result)
    } catch {
      const warning =
        'GA4 evidence could not be read or saved. Kept the original ranking. Check analytics.conversions, the selected property, event data and local storage.'
      baseline.coverage.status = 'partial'
      baseline.coverage.reasons.push(warning)
      const data = baseline.data as { summary: string }
      data.summary = `${warning}\n\n${data.summary}`
      return baseline
    }
    commercial = { metric: 'organic-events', snapshot, singleOrigin: origin }
  } else if (/^[345]$/.test(choice)) {
    const metric = metrics[Number(choice) - 3]
    const snapshot = (
      await ask(
        'Enter a local organic-only crm.organic-pipeline snapshot ID for the same 28 days. Press Enter to skip. ',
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
  return runReport('issues.next', { project, commercial }, ctx)
}
