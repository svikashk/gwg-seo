import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { rankingKey } from '../conversion-consent.js'
import type { LocalStore, Project } from '../store.js'
import { eventSchema, pathOnly } from './conversions.js'
import {
  comparePipeline,
  type PipelineComparison,
  summarizeExposure,
} from './crm-exposure.js'
import {
  type CustomerFit,
  fitSignature,
  signatureSchema,
} from './customer-fit.js'
import { addDays, type Issue, type Ranked } from './outcomes-analysis.js'
import {
  comparePagePriorities,
  type PriorityDecision,
  unweightedDecision,
} from './page-priorities.js'
import { property } from './shared.js'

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
    'qualified-icp',
    'qualified-open-pipeline',
    'declining-pipeline',
    'won-revenue',
  ]),
  singleOrigin: z
    .string()
    .max(512)
    .optional()
    .describe(
      'For GA4 only. Confirm the saved event and that the property represents this single project origin, e.g. https://example.org, with distinct landing paths. Omit when uncertain.',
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
const channel = z.enum(['organic', 'other', 'assistant', 'unknown'])
const ga = period.extend({
  mode: z.literal('performance'),
  rankingScope: z.string().optional(),
  rankingKey: z.string().optional(),
  property,
  eventName: eventSchema,
  totals: z.object({ count }),
  byChannel: z.array(z.object({ channel, count })),
  rowCountKnown: z.literal(true),
  countScope: z.literal('requested-breakdown'),
  returnedRows: count,
  observed: z.literal(true),
  sampled: z.literal(false),
  thresholded: z.literal(false),
  groupedOther: z.literal(false),
  truncated: z.literal(false),
  totalRows: count,
  rows: z.array(
    z.object({
      channel,
      sessionSource: z.string().min(1),
      landingPage: z.string(),
      count,
      sessionDefaultChannelGroup: z.string(),
    }),
  ),
})
const amount = z.number().nullable()
const cohort = z.object({
  contacts: count,
  qualified: count,
  icpMatches: count.optional(),
  icpUnknown: count.optional(),
  qualifiedIcp: count.optional(),
  qualifiedIcpUnknown: count.optional(),
  stages: z.object({
    lead: count,
    mql: count,
    sql: count,
    opportunity: count,
    customer: count,
  }),
  qualificationUnknown: count,
  qualifiedOpenPipeline: amount,
  closedWonRevenue: amount,
  openDeals: count,
  closedWonDeals: count,
  unknownStatusDeals: count,
  unpricedOpen: count,
  unpricedWon: count,
})
const crm = z.object({
  window: period,
  customerFit: z.unknown().optional(),
  project: z.string().optional(),
  origin: z.string().optional(),
  scope: z.literal('organic-search'),
  provider: z.enum(['offline', 'hubspot', 'salesforce']),
  attribution: z.enum(['first-contact', 'last-contact']),
  qualifiedStage: z.enum(['lead', 'mql', 'sql', 'opportunity', 'customer']),
  contactsRead: count,
  contactsAnalyzed: count,
  totals: cohort,
  bySource: z
    .array(cohort.extend({ source: z.literal('ORGANIC_SEARCH') }))
    .length(1),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable(),
  evidence: z.object({
    incompleteContacts: z.literal(false),
    incompleteDeals: z.boolean(),
    incompleteAmounts: z.boolean(),
    unknownLandingPages: z.literal(0),
    missingDeals: count,
    unresolvedDeals: count,
  }),
  landingPagesTotal: count,
  landingPages: z.array(
    cohort.extend({
      host: z.string().min(1),
      path: z.string().regex(/^\/(?!\/)/),
    }),
  ),
})

// A report can be "partial" for reasons that do not affect event counts,
// such as the GA4 keyEvents fallback. Reconcile the selected evidence itself.
function eventGap(d: z.infer<typeof ga>) {
  if (
    d.totalRows !== d.rows.length ||
    d.returnedRows !== d.rows.length ||
    !d.rows.length
  )
    return 'The GA4 row count differs from the returned breakdown. Save the complete event report.'
  const sums = new Map<string, number>()
  const seen = new Set<string>()
  let total = 0
  for (const row of d.rows) {
    if (
      row.channel === 'unknown' ||
      ['(other)', '(not set)', 'Unassigned', '[redacted]'].includes(
        row.sessionDefaultChannelGroup,
      ) ||
      (row.channel === 'organic') !==
        (row.sessionDefaultChannelGroup === 'Organic Search')
    )
      return 'GA4 channel labels are incomplete or inconsistent. Check the source and channel breakdown.'
    if (
      row.channel === 'organic' &&
      (!/^\/(?!\/)/.test(row.landingPage) ||
        pathOnly(row.landingPage) !== row.landingPage)
    )
      return 'An organic landing path is unavailable. Check reporting filters and redacted paths.'
    if (row.sessionSource === '(other)' || row.landingPage === '(other)')
      return 'GA4 grouped some landing or source values. Save a breakdown without grouped rows.'
    const key = JSON.stringify([
      row.landingPage,
      row.sessionSource,
      row.sessionDefaultChannelGroup,
    ])
    if (row.channel === 'organic' && seen.has(key))
      return 'Duplicate organic landing, source and channel rows cannot be distinguished. Check redaction and export scope.'
    seen.add(key)
    sums.set(row.channel, (sums.get(row.channel) ?? 0) + row.count)
    total += row.count
  }
  if (
    !Number.isSafeInteger(total) ||
    total !== d.totals.count ||
    sums.size !== d.byChannel.length ||
    new Set(d.byChannel.map((row) => row.channel)).size !== sums.size ||
    d.byChannel.some((row) => sums.get(row.channel) !== row.count)
  )
    return 'GA4 event totals do not reconcile with the landing and channel rows. Save a fresh report.'
}

// The two margins can belong to different contacts. Check that a joint
// count and the number of undecided records are feasible for both margins.
function fitGap(d: z.infer<typeof crm>) {
  const fields = [
    'icpMatches',
    'icpUnknown',
    'qualifiedIcp',
    'qualifiedIcpUnknown',
  ] as const
  const source = d.bySource[0]
  if (!source) return 'Missing organic source.'
  for (const row of [source, d.totals, ...d.landingPages]) {
    const {
      contacts: n,
      qualified: q,
      qualificationUnknown: x,
      icpMatches: m,
      icpUnknown: y,
      qualifiedIcp: k,
      qualifiedIcpUnknown: u,
    } = row
    if (
      m === undefined ||
      y === undefined ||
      k === undefined ||
      u === undefined
    )
      return 'Save a new CRM snapshot including confirmed and unknown joint industry and stage counts.'
    if (
      q + x > n ||
      m + y > n ||
      k < q + m - n ||
      k > Math.min(q, m) ||
      u < q + x + m + y - n - k ||
      u > Math.min(q + x - k, m + y - k, x + y)
    )
      return 'The industry and stage counts cannot describe the same contacts. Rebuild the organic cohort.'
  }
  for (const field of fields) {
    const sum = d.landingPages.reduce((n, r) => n + (r[field] ?? 0), 0)
    if (
      !Number.isSafeInteger(sum) ||
      sum !== d.totals[field] ||
      sum !== source[field]
    )
      return 'The industry and stage counts do not reconcile across pages, source and cohort.'
  }
}

function cohortGap(d: z.infer<typeof crm>, metric: CommercialInput['metric']) {
  const source = d.bySource[0]
  const rows = d.landingPages
  const totals = d.totals
  if (
    !source ||
    !d.contactsAnalyzed ||
    d.contactsRead < d.contactsAnalyzed ||
    totals.contacts !== d.contactsAnalyzed ||
    d.landingPagesTotal !== rows.length
  )
    return 'The CRM contact or landing-page inventory is incomplete. Save a complete organic contact cohort.'
  if (
    [totals, source, ...rows].some(
      (r) => r.stages[d.qualifiedStage] !== r.qualified,
    )
  )
    return 'CRM qualification totals do not match the selected lifecycle stage. Confirm the stage and save a fresh cohort.'
  const seen = new Set<string>()
  for (const row of rows) {
    const key = JSON.stringify([row.host, row.path])
    if (
      seen.has(key) ||
      row.qualified + row.qualificationUnknown > row.contacts
    )
      return 'CRM landing rows repeat or contain inconsistent qualification counts. Check the aggregate.'
    seen.add(key)
  }
  const money =
    metric === 'qualified-open-pipeline' ||
    metric === 'won-revenue' ||
    metric === 'declining-pipeline'
  const fields: (
    | 'contacts'
    | 'qualified'
    | 'qualificationUnknown'
    | 'openDeals'
    | 'closedWonDeals'
  )[] = ['contacts', 'qualified', 'qualificationUnknown']
  if (money) fields.push('openDeals', 'closedWonDeals')
  for (const field of fields) {
    const sum = rows.reduce((n, row) => n + row[field], 0)
    if (
      !Number.isSafeInteger(sum) ||
      sum !== totals[field] ||
      sum !== source[field]
    )
      return 'CRM landing counts do not reconcile with the organic source and cohort totals. Save a new report.'
  }
  if (metric === 'qualified-icp') return fitGap(d)
  if (!money) return
  if (
    !d.currency ||
    d.evidence.incompleteDeals ||
    d.evidence.incompleteAmounts ||
    d.evidence.missingDeals ||
    d.evidence.unresolvedDeals ||
    [totals, source, ...rows].some(
      (r) => r.unknownStatusDeals || r.unpricedOpen || r.unpricedWon,
    )
  )
    return 'Use a complete cohort with resolved deal associations, known amounts and a single currency.'
  const won = metric === 'won-revenue'
  const field = won ? 'closedWonRevenue' : 'qualifiedOpenPipeline'
  const reported = totals[field]
  let cents = 0,
    contributing = 0
  for (const row of rows) {
    const value = row[field]
    const deals = won ? row.closedWonDeals : row.openDeals
    if (
      value === null ||
      value < 0 ||
      Number(value.toFixed(2)) !== value ||
      !Number.isSafeInteger(Math.round(value * 100)) ||
      (value > 0 && (!row.contacts || !deals || (!won && !row.qualified)))
    )
      return 'A CRM amount lacks matching contacts or deals, exceeds safe precision, is negative or is unavailable.'
    if (deals) contributing++
    cents += Math.round(value * 100)
  }
  // Each displayed page and the overall total round independently to cents.
  if (
    reported === null ||
    reported < 0 ||
    reported !== source[field] ||
    !Number.isSafeInteger(cents) ||
    Math.abs(cents - Math.round(reported * 100)) > Math.floor(contributing / 2)
  )
    return 'CRM landing amounts do not reconcile with the selected organic cohort and source total. Review currency and snapshot coverage.'
}

const searchPoint = z
  .strictObject({
    clicks: count,
    impressions: count.positive(),
    position: z.number().min(1).max(100000),
    variants: count.min(1).max(25000),
  })
  .refine((p) => p.impressions >= p.variants && p.clicks <= p.impressions)
const exposureRows = z.object({
  previousWindow: period.extend({ days: z.literal(28) }),
  evidence: z.object({
    incompleteSearch: z.literal(false),
    rankingPagesCompared: count,
  }),
  exposureReview: z.unknown(),
  rankingExposure: z.unknown(),
  rankingExposureTotal: count,
  landingPages: z
    .array(
      z.object({
        host: z.string(),
        path: z.string(),
        contacts: count,
        qualifiedOpenPipeline: amount,
        clicks: count.nullable(),
        comparison: z
          .strictObject({
            current: searchPoint.nullable(),
            previous: searchPoint.nullable(),
            status: z.enum(['clear', 'exposed', 'excluded']),
            reason: z.string(),
            observedPipeline: amount,
          })
          .optional(),
      }),
    )
    .max(500),
})

// Cross-check the whole saved comparison, including pages outside today's
// shortlist. A missing search window cannot establish an unexposed page.
function checkedExposure(raw: unknown, startDate: string, host: string) {
  const parsed = exposureRows.safeParse(raw)
  if (!parsed.success) return
  const d = parsed.data
  if (
    d.previousWindow.startDate !== addDays(startDate, -28) ||
    d.previousWindow.endDate !== addDays(startDate, -1)
  )
    return
  const byPath = new Map<string, PipelineComparison>()
  for (const row of d.landingPages) {
    if (!row.contacts) {
      if (row.comparison) return
      continue
    }
    const pair = row.comparison
    if (
      !pair ||
      (pair.current && pair.current.clicks !== row.clicks) ||
      !isDeepStrictEqual(
        pair,
        comparePipeline(pair.current, pair.previous, row.qualifiedOpenPipeline),
      )
    )
      return
    if (row.host === host) byPath.set(row.path, pair)
  }
  const expected = summarizeExposure(d.landingPages, 500)
  if (
    !isDeepStrictEqual(expected.exposureReview, d.exposureReview) ||
    !isDeepStrictEqual(expected.rankingExposure, d.rankingExposure) ||
    expected.rankingExposureTotal !== d.rankingExposureTotal ||
    expected.exposureReview.comparedPages !== d.evidence.rankingPagesCompared
  )
    return
  const { startDate: previousStart, endDate } = d.previousWindow
  return { byPath, previousWindow: { startDate: previousStart, endDate } }
}

export const commercialFormula =
  'Within the slots of comparable issues only, sort by base score × (1 + observed value / largest matched value), preserving base order on ties. Unmatched positions stay fixed. This is a prioritization rule. Click scenarios stay unchanged and the weight predicts no incremental sales.'
type Evidence = {
  comparison?: PipelineComparison
  previousWindow?: z.infer<typeof period>
  halfRank: number | null
  halfScore: number | null
  baseRank: number
  baseScore: number
  weightedScore: number
  observed: number
  landingPath: string
  issuesOnPage: number
  countOnce: number | null
  unit: string
  weight: number
  source: string
  startDate: string
  endDate: string
}
export type PriorityRow = Ranked & {
  commercialEvidence?: Evidence
  halfRank?: number | null
  halfScore?: number | null
}
type Comparison = {
  ranked: PriorityRow[]
  commercial: CommercialInput & {
    decision: PriorityDecision
    applied: boolean
    matched: number
    pages: number
    sharedPages: number
    uniqueObserved: number | null
    reason: string
    source?: string
    startDate?: string
    endDate?: string
    unit?: string
    customerFit?: ReturnType<typeof fitSignature>
    previousWindow?: z.infer<typeof period>
    maximum?: number
    origin?: string
    excluded?: Record<string, number>
  }
}

/** Read exactly one selected local aggregate. Never call a provider or
 * treat an absent landing page as evidence of zero conversions. */
export async function prioritize(
  store: LocalStore,
  project: Project,
  issues: Issue[],
  ranked: Ranked[],
  input: CommercialInput,
  today: string,
  requireTraffic = false,
  rule?: CustomerFit,
): Promise<Comparison> {
  const { snapshot, metric } = input
  const fail = (reason: string): Comparison => ({
    ranked,
    commercial: {
      snapshot,
      metric,
      decision: unweightedDecision(ranked[0]?.id),
      applied: false,
      matched: 0,
      pages: 0,
      sharedPages: 0,
      uniqueObserved: null,
      reason,
    },
  })
  const report = envelope.safeParse(
    await store.read(snapshot).catch(() => undefined),
  )
  if (!report.success)
    return fail(
      'No usable local report. Check snapshots list and save a complete report.',
    )
  const { origin, host } = new URL(project.url)
  const values = new Map<string, number>()
  let dates: z.infer<typeof period>, source: string, unit: string
  const analytics = metric === 'organic-events'
  const fit = metric === 'qualified-icp'
  const declining = metric === 'declining-pipeline'
  let exposure: ReturnType<typeof checkedExposure>
  const uncertain = new Set<string>()
  let signature: ReturnType<typeof fitSignature> | undefined
  if (analytics) {
    const parsed = ga.safeParse(report.data.data)
    if (report.data.id !== 'analytics.conversions' || !parsed.success)
      return fail(
        'Save a fresh analytics.conversions event breakdown with a known row count and totals. Avoid sampling, thresholding, grouped values and row limits.',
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
    const selection = await store.projectState(project.name)
    if (
      d.rankingScope !== 'matched-project' ||
      !d.rankingKey ||
      d.rankingKey !== rankingKey(selection, d) ||
      selection.project.conversionEvent !== d.eventName ||
      selection.project.analyticsProperty !== d.property ||
      new URL(selection.project.url).origin !== origin
    )
      return fail(
        'This snapshot cannot confirm the current project, selection and dates. Keep it for history. With permission, save a fresh full analytics.conversions report using --project and the current event.',
      )
    const gap = eventGap(d)
    if (gap) return fail(gap)
    dates = d
    source = `GA4 Organic Search sessions on ${origin}`
    unit = `${d.eventName} occurrences`
    for (const row of d.rows) {
      if (row.channel !== 'organic') continue
      const value = (values.get(row.landingPage) ?? 0) + row.count
      if (!Number.isSafeInteger(value))
        return fail('Event count exceeds safe precision.')
      values.set(row.landingPage, value)
    }
  } else {
    if (input.singleOrigin !== undefined)
      return fail(
        'singleOrigin confirms GA4 scope only. Use a CRM cohort with the project host recorded on its landing pages.',
      )
    const parsed = crm.safeParse(report.data.data)
    if (report.data.id !== 'crm.organic-pipeline' || !parsed.success)
      return fail(
        'Save crm.organic-pipeline with organicOnly enabled, complete contacts, known first landings and all landing rows.',
      )
    const d = parsed.data
    if (
      (d.origin !== undefined || d.project !== undefined) &&
      (d.origin !== origin || d.project !== project.name)
    )
      return fail(
        'The CRM snapshot belongs to a different project or origin. Save a cohort for the current project.',
      )
    if (fit) {
      if (!rule)
        return fail(
          'Set customerFit on this project with exact industries and a minimum reached stage using project.profile. Free-text customer descriptions cannot establish a match.',
        )
      signature = fitSignature(rule)
      const saved = signatureSchema.safeParse(d.customerFit)
      if (
        !saved.success ||
        saved.data.fingerprint !== signature.fingerprint ||
        saved.data.qualifiedStage !== signature.qualifiedStage ||
        d.qualifiedStage !== signature.qualifiedStage ||
        saved.data.industryCount !== signature.industryCount
      )
        return fail(
          'The saved customer fit definition is missing or differs from the project. Save crm.organic-pipeline with customerFitProject and organicOnly enabled for this project.',
        )
    }
    const gap = cohortGap(d, metric)
    if (gap) return fail(gap)
    dates = d.window
    source = `${d.provider} organic first landings on ${host}, contact creation dates${metric === 'qualified-contacts' || fit ? '' : `, ${d.attribution} deal credit`}`
    unit = signature
      ? `contacts reaching ${signature.qualifiedStage} across ${signature.industryCount} selected ${signature.industryCount === 1 ? 'industry' : 'industries'}`
      : metric === 'qualified-contacts'
        ? `${d.qualifiedStage} qualified contacts`
        : d.currency +
          (metric === 'won-revenue'
            ? ' credited closed-won value'
            : ` ${d.qualifiedStage} qualified open pipeline`)
    if (declining) {
      exposure = checkedExposure(report.data.data, dates.startDate, host)
      if (!exposure)
        return fail(
          'Save a complete organic CRM snapshot with two adjacent 28-day Search Console windows. Check the landing comparisons and exposure totals against the underlying rows.',
        )
      unit += ' on pages with fewer clicks and worse average position'
    }
    for (const row of d.landingPages) {
      if (row.host !== host || !row.contacts) continue
      if (fit) {
        if (row.qualifiedIcpUnknown || row.qualifiedIcp === undefined)
          uncertain.add(row.path)
        else values.set(row.path, row.qualifiedIcp)
        continue
      }
      if (metric !== 'won-revenue' && row.qualificationUnknown)
        return fail(
          'Check unknown lifecycle stages before using qualified totals.',
        )
      if (exposure) {
        const amount = exposure.byPath.get(row.path)?.observedPipeline
        if (amount != null) values.set(row.path, amount)
        continue
      }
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
  const trafficScope =
    requireTraffic ||
    !!project.searchConsoleSite ||
    ranked.some((r) => traffic.get(r.id))
  const unmatched = new Map<string, string>()
  const excluded: Record<string, number> = {}
  const skip = (id: string, code: string, reason: string) => {
    excluded[code] = (excluded[code] ?? 0) + 1
    unmatched.set(id, reason)
  }
  const paths = new Map<string, string>()
  for (const r of ranked) {
    const t = traffic.get(r.id)
    if (
      r.urls.length !== 1 ||
      !r.urls[0] ||
      [
        'audit-search-crawlers',
        'audit-answer-crawlers',
        'audit-sitemap',
        'audit-redirects',
      ].includes(r.code)
    ) {
      skip(r.id, 'scope', 'This issue lacks one attributable landing page.')
      continue
    }
    if (
      !declining &&
      ((t && (t.startDate !== startDate || t.endDate !== endDate)) ||
        (!t && trafficScope))
    ) {
      skip(
        r.id,
        'traffic',
        'This issue lacks a matching Search Console traffic window.',
      )
      continue
    }
    let u: URL
    try {
      u = new URL(r.urls[0])
    } catch {
      skip(r.id, 'url', 'The issue has no absolute URL.')
      continue
    }
    if (
      u.username ||
      u.password ||
      u.origin !== origin ||
      /[?#\\]/.test(r.urls[0])
    ) {
      skip(
        r.id,
        'url',
        'The URL includes credentials, a query, a fragment or a different origin.',
      )
      continue
    }
    const path = analytics ? u.pathname : u.pathname.replace(/\/+$/, '') || '/'
    if (exposure) {
      const pair = exposure.byPath.get(path)
      const current = pair?.current
      if (
        !pair ||
        pair.status === 'excluded' ||
        !current ||
        !t ||
        t.startDate !== startDate ||
        t.endDate !== endDate ||
        t.clicks !== current.clicks ||
        t.impressions !== current.impressions
      ) {
        skip(
          r.id,
          'exposure',
          'Check both ranking windows and match the current clicks, impressions and dates to the issue ledger.',
        )
        continue
      }
    }
    if (uncertain.has(path)) {
      skip(
        r.id,
        'fit',
        'Missing industry or stage information leaves the joint contact count uncertain on this page.',
      )
      continue
    }
    const value = values.get(path)
    if (value === undefined) {
      skip(
        r.id,
        'landing',
        'The report has no comparable landing-page observation for this address.',
      )
      continue
    }
    paths.set(r.id, path)
  }
  let comparison: ReturnType<typeof comparePagePriorities>
  try {
    comparison = comparePagePriorities(
      ranked.map(({ id, score }) => {
        const landingPath = paths.get(id) ?? null
        return {
          id,
          score,
          landingPath,
          observed:
            landingPath === null ? null : (values.get(landingPath) ?? null),
        }
      }),
      metric === 'qualified-open-pipeline' ||
        metric === 'won-revenue' ||
        metric === 'declining-pipeline',
    )
  } catch {
    return fail(
      'Check issue identifiers, landing paths, scores and numeric precision before weighting.',
    )
  }
  const { matched, pages, sharedPages, uniqueObserved, maximum, applied } =
    comparison
  const reason = applied
    ? commercialFormula
    : 'No reordering. Need at least two distinct matched pages and at least one positive value. Check single-URL issues, exact paths, dates and organic coverage.'
  const commercial = {
    snapshot,
    metric,
    source,
    origin,
    excluded,
    ...(signature ? { customerFit: signature } : {}),
    ...(exposure ? { previousWindow: exposure.previousWindow } : {}),
    startDate,
    endDate,
    unit,
    decision: comparison.decision,
    applied,
    reason,
    matched,
    pages,
    sharedPages,
    uniqueObserved,
    maximum: maximum ?? undefined,
  }
  const picks = comparison.ranked.map(
    ({
      rank,
      halfRank,
      halfScore,
      baseRank,
      observed,
      landingPath,
      issuesOnPage,
      countOnce,
      weight,
      weightedScore,
    }) => {
      const r = ranked[baseRank - 1] as Ranked
      if (observed === null || landingPath === null)
        return {
          ...r,
          halfRank,
          halfScore,
          why: `${r.why} ${unmatched.get(r.id)} The original position stays fixed.`,
        }
      const pair = exposure?.byPath.get(landingPath)
      const context =
        pair?.previous && pair.current && exposure
          ? ` Compared with ${exposure.previousWindow.startDate} through ${exposure.previousWindow.endDate}, clicks moved from ${pair.previous.clicks} to ${pair.current.clicks} and average position from ${pair.previous.position} to ${pair.current.position}. ${pair.reason} This measure gives context for review. It does not forecast a loss.`
          : ''
      const commercialEvidence = {
        ...(pair && exposure
          ? { comparison: pair, previousWindow: exposure.previousWindow }
          : {}),
        observed,
        landingPath,
        issuesOnPage,
        countOnce,
        source,
        startDate,
        endDate,
        unit,
        baseRank,
        halfScore,
        halfRank,
        baseScore: r.score,
        weight,
        weightedScore,
      }
      const shared =
        issuesOnPage > 1
          ? ` This observation is shared by ${issuesOnPage} issues. Count it once for this landing page.`
          : ''
      return {
        ...r,
        rank,
        halfScore,
        halfRank,
        commercialEvidence,
        why: `${r.why} ${source} recorded ${observed} ${unit} from ${startDate} to ${endDate}.${context}${shared} ${analytics ? 'One person can trigger multiple occurrences.' : 'Stage and deal values reflect the snapshot date.'} ${applied ? `The largest matched value was ${maximum}. Weight ${weight} changed the base score of ${r.score} to ${weightedScore}.` : 'No commercial boost applied.'}`,
      }
    },
  )
  return { commercial, ranked: picks }
}

export function explainDecision(decision: PriorityDecision, base: Ranked[]) {
  if (decision.status === 'no-comparison')
    return 'Kept the base order. There was no usable commercial comparison.'
  const movement = decision.moved
    ? `${decision.moved} tasks changed position.`
    : 'No tasks changed position.'
  if (decision.status === 'first-unmatched')
    return `The first task had no comparable commercial observation. Its position stayed fixed. Check the missing evidence before calling it the highest-value page. ${movement}`
  const name = (id: string | null) => {
    const task = base.find((row) => row.id === id)
    return task ? `${task.code} (${task.id})` : 'unknown task'
  }
  const change =
    decision.status === 'same-first'
      ? 'The same task stayed first with the standard commercial bonus.'
      : `The standard commercial bonus moved ${name(decision.selectedId)} ahead of ${name(decision.baseId)}.`
  const check = decision.sensitive
    ? `At half the bonus, ${name(decision.halfId)} came first. Check the selected metric and attribution before committing work.`
    : 'The same task led at half and standard bonus. This checks one alternative weighting only.'
  return [change, check, movement].join(' ')
}
