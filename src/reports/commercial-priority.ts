import { z } from 'zod'
import type { LocalStore, Project } from '../store.js'
import { addDays, type Issue, type Ranked } from './outcomes-analysis.js'

export const commercialInput = z.strictObject({
  snapshot: z
    .string()
    .regex(/^snapshot-\d{13}-[0-9a-f]{8}$/)
    .describe(
      'Local analytics.conversions or organic-only crm.organic-pipeline snapshot ID.',
    ),
  metric: z.enum([
    'organic-events',
    'qualified-contacts',
    'qualified-open-pipeline',
    'won-revenue',
  ]),
  singleOrigin: z
    .string()
    .max(512)
    .optional()
    .describe(
      'For GA4 only. Confirm that the property represents only this exact project origin, e.g. https://example.org. Omit when uncertain.',
    ),
})
export type CommercialInput = z.infer<typeof commercialInput>
const envelope = z.object({
  schemaVersion: z.literal(1),
  id: z.string(),
  coverage: z.object({ status: z.enum(['complete', 'partial']) }),
  data: z.unknown(),
})
const period = z.object({ startDate: z.iso.date(), endDate: z.iso.date() })
const count = z.number().int().nonnegative()
const ga = period.extend({
  mode: z.literal('performance'),
  property: z.string(),
  eventName: z.string(),
  observed: z.literal(true),
  sampled: z.literal(false),
  thresholded: z.literal(false),
  groupedOther: z.literal(false),
  truncated: z.literal(false),
  totalRows: count,
  rows: z.array(
    z.object({
      channel: z.enum(['organic', 'other', 'assistant', 'unknown']),
      landingPage: z.string(),
      count,
      sessionDefaultChannelGroup: z.string(),
    }),
  ),
})
const amount = z.number().nullable()
const crm = z.object({
  window: period,
  scope: z.literal('organic-search'),
  provider: z.enum(['offline', 'hubspot', 'salesforce']),
  attribution: z.enum(['first-contact', 'last-contact']),
  qualifiedStage: z.string().regex(/^[a-z-]+$/),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable(),
  evidence: z.object({
    incompleteContacts: z.literal(false),
    incompleteDeals: z.boolean(),
    incompleteAmounts: z.boolean(),
    unknownLandingPages: z.literal(0),
  }),
  landingPagesTotal: count,
  landingPages: z.array(
    z.object({
      host: z.string(),
      path: z.string(),
      contacts: count,
      qualified: count,
      qualificationUnknown: count,
      qualifiedOpenPipeline: amount,
      closedWonRevenue: amount,
    }),
  ),
})

export const commercialFormula =
  'Within the slots of comparable issues only, sort by base score × (1 + observed value / largest matched value), preserving base order on ties. Unmatched positions stay fixed. This is a prioritization rule. Click scenarios stay unchanged and the weight predicts no incremental sales.'
type Evidence = {
  baseRank: number
  baseScore: number
  weightedScore: number
  observed: number
  unit: string
  weight: number
}
export type PriorityRow = Ranked & { commercialEvidence?: Evidence }
type Comparison = {
  ranked: PriorityRow[]
  commercial: CommercialInput & {
    applied: boolean
    matched: number
    pages: number
    reason: string
    source?: string
    startDate?: string
    endDate?: string
    unit?: string
    maximum?: number
  }
}
const round = (n: number) => Number(n.toFixed(4))

/** Read exactly one selected local aggregate. Never call a provider or
 * treat an absent landing page as evidence of zero conversions. */
export async function prioritize(
  store: LocalStore,
  project: Project,
  issues: Issue[],
  ranked: Ranked[],
  input: CommercialInput,
  today: string,
): Promise<Comparison> {
  const { snapshot, metric } = input
  const fail = (reason: string): Comparison => ({
    ranked,
    commercial: {
      snapshot,
      metric,
      applied: false,
      matched: 0,
      pages: 0,
      reason,
    },
  })
  const report = envelope.safeParse(await store.read(snapshot))
  if (!report.success)
    return fail(
      'No usable local report. Check snapshots list and save a complete report.',
    )
  const { origin, host } = new URL(project.url)
  const values = new Map<string, number>()
  let dates: z.infer<typeof period>, source: string, unit: string
  const analytics = metric === 'organic-events'
  if (analytics) {
    const parsed = ga.safeParse(report.data.data)
    if (
      report.data.id !== 'analytics.conversions' ||
      !parsed.success ||
      parsed.data.totalRows !== parsed.data.rows.length
    )
      return fail(
        'Save a complete, unsampled analytics.conversions event breakdown without thresholding, grouped values or row limits.',
      )
    const d = parsed.data
    if (
      project.analyticsProperty !== d.property ||
      !project.conversionEvent ||
      project.conversionEvent !== d.eventName
    )
      return fail(
        'Confirm the project GA4 property and event, then save a matching breakdown.',
      )
    if (input.singleOrigin !== origin)
      return fail(
        'GA4 paths lack host names. Set singleOrigin to the project origin only if this property covers that origin alone.',
      )
    dates = d
    source = 'GA4 Organic Search sessions'
    unit = `${d.eventName} occurrences`
    for (const row of d.rows) {
      if (row.channel === 'unknown')
        return fail(
          'Some GA4 channel classifications are unknown. Check the export before using organic totals.',
        )
      if (row.channel !== 'organic') continue
      if (
        row.sessionDefaultChannelGroup !== 'Organic Search' ||
        !/^\/(?!\/)/.test(row.landingPage)
      )
        return fail(
          'Some organic landing paths or channels are unavailable. Check the GA4 breakdown.',
        )
      const value = (values.get(row.landingPage) ?? 0) + row.count
      if (!Number.isSafeInteger(value))
        return fail('Event count exceeds safe precision.')
      values.set(row.landingPage, value)
    }
  } else {
    const parsed = crm.safeParse(report.data.data)
    if (
      report.data.id !== 'crm.organic-pipeline' ||
      !parsed.success ||
      parsed.data.landingPagesTotal !== parsed.data.landingPages.length
    )
      return fail(
        'Save crm.organic-pipeline with organicOnly enabled, complete contacts, known first landings and all landing rows.',
      )
    const d = parsed.data
    if (
      metric !== 'qualified-contacts' &&
      (!d.currency ||
        d.evidence.incompleteDeals ||
        d.evidence.incompleteAmounts)
    )
      return fail(
        'Use a complete cohort with known amounts and a single currency.',
      )
    dates = d.window
    source = `${d.provider} organic contact cohort, ${d.attribution} deal credit`
    unit =
      metric === 'qualified-contacts'
        ? `${d.qualifiedStage} qualified contacts`
        : d.currency +
          (metric === 'won-revenue'
            ? ' credited closed-won value'
            : ` ${d.qualifiedStage} qualified open pipeline`)
    for (const row of d.landingPages) {
      if (row.host !== host || !row.contacts) continue
      if (metric !== 'won-revenue' && row.qualificationUnknown)
        return fail(
          'Check unknown lifecycle stages before using qualified totals.',
        )
      const value =
        metric === 'qualified-contacts'
          ? row.qualified
          : metric === 'won-revenue'
            ? row.closedWonRevenue
            : row.qualifiedOpenPipeline
      if (value === null || value < 0 || values.has(row.path))
        return fail(
          'Check missing or negative values and duplicate CRM landing rows.',
        )
      values.set(row.path, value)
    }
  }
  const { startDate, endDate } = dates
  if (
    startDate !== addDays(endDate, -27) ||
    endDate > addDays(today, -3) ||
    endDate < addDays(today, -7)
  )
    return fail(
      'Use a 28-day window ending 3 to 7 days ago, aligned with the issue traffic dates.',
    )
  const traffic = new Map(issues.map((i) => [i.id, i.traffic]))
  const matched = new Map<string, number>()
  const pages = new Set<string>()
  let maximum = 0
  for (const r of ranked) {
    const t = traffic.get(r.id)
    if (
      r.urls.length !== 1 ||
      !r.urls[0] ||
      (t && (t.startDate !== startDate || t.endDate !== endDate))
    )
      continue
    let u: URL
    try {
      u = new URL(r.urls[0])
    } catch {
      continue
    }
    if (u.username || u.password || u.origin !== origin || u.search || u.hash)
      continue
    const path = analytics ? u.pathname : u.pathname.replace(/\/+$/, '') || '/'
    const value = values.get(path)
    if (value === undefined) continue
    matched.set(r.id, value)
    pages.add(path)
    maximum = Math.max(maximum, value)
  }
  const applied = pages.size >= 2 && maximum > 0
  const reason = applied
    ? commercialFormula
    : 'No reordering. Need at least two distinct matched pages and at least one positive value. Check single-URL issues, exact paths, dates and organic coverage.'
  const commercial = {
    snapshot,
    metric,
    source,
    startDate,
    endDate,
    unit,
    applied,
    reason,
    matched: matched.size,
    pages: pages.size,
    maximum: maximum || undefined,
  }
  const decorated: PriorityRow[] = ranked.map((r) => {
    const observed = matched.get(r.id)
    if (observed === undefined)
      return {
        ...r,
        why:
          r.why +
          ' No comparable landing-page observation. The original position stays fixed.',
      }
    const weight = applied ? 1 + observed / maximum : 1
    const commercialEvidence = {
      observed,
      unit,
      baseRank: r.rank,
      baseScore: r.score,
      weight: round(weight),
      weightedScore: round(r.score * weight),
    }
    return {
      ...r,
      commercialEvidence,
      why:
        r.why +
        ' ' +
        source +
        ' recorded ' +
        observed +
        ' ' +
        unit +
        ' from ' +
        startDate +
        ' to ' +
        endDate +
        '. Priority weight ' +
        commercialEvidence.weight +
        '.',
    }
  })
  const sorted = decorated
    .filter(
      (r): r is PriorityRow & { commercialEvidence: Evidence } =>
        !!r.commercialEvidence,
    )
    .sort(
      (a, b) =>
        b.commercialEvidence.weightedScore -
          a.commercialEvidence.weightedScore || a.rank - b.rank,
    )
  let i = 0
  return {
    commercial,
    ranked: decorated.map((r) =>
      r.commercialEvidence ? { ...(sorted[i++] ?? r), rank: r.rank } : r,
    ),
  }
}
