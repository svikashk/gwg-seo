import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Report } from './model.js'
import { signatureSchema, stage } from './reports/customer-fit.js'
export type AuditData = {
  url: string
  score: number
  checks: {
    id: string
    status: string
    evidence: string
    max?: number
    affectedUrls?: string[]
  }[]
  pages: {
    url: string
    status: number
    truncated?: string[]
    images?: number
    schemaBlocks?: number
    indexable?: boolean | null
    titleLength?: number
  }[]
  failures?: { url: string; code: string }[]
  sample?: {
    attempted: number
    returned: number
    usable: number
    failures: number
    truncated: number
  }
}

// Keep a local digest of which URLs and weighted checks contributed to
// the score. Neither matching sample sizes nor equal denominators suffice.
export function auditSampleKey(a: AuditData) {
  if (
    !a.sample ||
    a.sample.failures ||
    a.sample.truncated ||
    !Array.isArray(a.pages) ||
    !a.pages.length ||
    !Array.isArray(a.checks) ||
    !a.checks.length ||
    a.pages.some((p) => !p?.url || p.status !== 200 || p.truncated?.length) ||
    a.failures?.length ||
    a.sample.attempted !== a.pages.length ||
    !a.checks.some((c) => c?.status && c.status !== 'skip') ||
    a.sample.returned !== a.pages.length ||
    a.sample.usable !== a.pages.length ||
    a.checks.some(
      (c) =>
        !c?.id ||
        !['pass', 'warn', 'fail', 'skip'].includes(c.status) ||
        !Number.isFinite(c.max),
    )
  )
    return undefined
  return createHash('sha256')
    .update(
      JSON.stringify([
        a.pages.map((p) => p.url).sort(),
        a.checks
          .filter((c) => c.status !== 'skip')
          .map((c) => [c.id, c.max])
          .sort(),
      ]),
    )
    .digest('hex')
}

type ScopeRecord = Record<string, unknown>
const asObject = (v: unknown): ScopeRecord =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as ScopeRecord) : {}
export const crmReport = (id: string) =>
  id === 'crm.organic-pipeline' || id === 'crm.ai-referral-pipeline'

const count = z.number().int().nonnegative()
const cohort = z.object({
  contacts: count,
  icpMatches: count.optional(),
  icpUnknown: count.optional(),
  qualifiedIcp: count.optional(),
  qualifiedIcpUnknown: count.optional(),
})
const crmScope = z.object({
  project: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,50}$/i)
    .optional(),
  origin: z.string().max(4096).optional(),
  provider: z.enum(['hubspot', 'offline', 'salesforce']),
  scope: z.enum(['organic-search', 'all-sources', 'ai-signals']),
  window: z.object({ startDate: z.iso.date(), endDate: z.iso.date() }),
  attribution: z.enum(['first-contact', 'last-contact']),
  qualifiedStage: stage,
  customerFit: signatureSchema.optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable(),
  contactsRead: count,
  contactsAnalyzed: count,
  evidence: z.object({
    incompleteContacts: z.literal(false),
    incompleteDeals: z.literal(false),
    incompleteAmounts: z.literal(false),
    incompleteSearch: z.literal(false),
    unknownLandingPages: z.literal(0),
    customerFitNote: z.string().optional(),
  }),
  totals: cohort,
  bySource: z
    .array(cohort.extend({ source: z.string().min(1) }))
    .min(1)
    .max(500),
  landingPagesTotal: count,
  landingPages: z
    .array(
      cohort.extend({
        host: z.string().min(1).max(512),
        path: z.string().regex(/^\/(?!\/)/),
      }),
    )
    .min(1)
    .max(500),
})

// A complete host inventory supports a descriptive diff. It cannot establish
// which saved project owns an import for a regression gate.
export function crmComparisonScope(r: Report) {
  const parsed = crmScope.safeParse(r.data)
  if (!parsed.success || !['complete', 'partial'].includes(r.coverage?.status))
    return
  const d = parsed.data
  const duration = Date.parse(d.window.endDate) - Date.parse(d.window.startDate)
  if (
    !(duration >= 0 && duration <= 730 * 86400000) ||
    (r.id === 'crm.ai-referral-pipeline') !== (d.scope === 'ai-signals') ||
    (d.scope === 'organic-search' &&
      (d.bySource.length !== 1 ||
        d.bySource[0]?.source !== 'ORGANIC_SEARCH')) ||
    d.landingPages.length !== d.landingPagesTotal ||
    !d.contactsAnalyzed ||
    d.contactsRead < d.contactsAnalyzed ||
    d.contactsAnalyzed !== d.totals.contacts ||
    (d.customerFit && d.customerFit.qualifiedStage !== d.qualifiedStage) ||
    (!d.customerFit && d.evidence.customerFitNote !== undefined)
  )
    return
  for (const key of [
    'contacts',
    'icpMatches',
    'icpUnknown',
    'qualifiedIcp',
    'qualifiedIcpUnknown',
  ] as const) {
    const expected = d.totals[key]
    const required = key === 'contacts' || !!d.customerFit
    if (required !== (expected !== undefined)) return
    for (const table of [d.landingPages, d.bySource]) {
      if (table.some((row) => required !== (row[key] !== undefined))) return
      if (
        required &&
        table.reduce((sum, row) => sum + (row[key] ?? 0), 0) !== expected
      )
        return
    }
  }
  const hosts = new Set(d.landingPages.map((p) => p.host))
  const bound = d.project !== undefined
  if (bound !== (d.origin !== undefined)) return
  try {
    for (const host of hosts) {
      if (
        !['https:', 'http:'].some(
          (protocol) => new URL(`${protocol}//${host}`).host === host,
        )
      )
        return
    }
    if (d.origin !== undefined) {
      const url = new URL(d.origin)
      if (
        !d.customerFit ||
        !['http:', 'https:'].includes(url.protocol) ||
        url.origin !== d.origin ||
        hosts.size !== 1 ||
        !hosts.has(url.host)
      )
        return
    }
  } catch {
    return
  }
  const key = JSON.stringify([
    d.project,
    d.origin,
    [...hosts].sort(),
    duration,
    d.provider,
    d.scope,
    d.qualifiedStage,
    d.customerFit,
    d.attribution,
    d.currency,
  ])
  return { key, bound }
}

export function targetScope(r: Report) {
  if (crmReport(r.id)) {
    const scope = crmComparisonScope(r)
    return scope?.bound ? scope.key : undefined
  }
  const d = asObject(r.data)
  const targets = [
    'start',
    'url',
    'site',
    'property',
    'project',
    'host',
    'domain',
  ].map((k) => {
    const v = k === 'project' ? (asObject(d[k]).name ?? d[k]) : d[k]
    return typeof v === 'string' && v.trim() ? v : null
  })
  if (
    (r.id === 'search.update-impact' ||
      r.id === 'search.update-winners-losers') &&
    typeof d.site === 'string'
  ) {
    return JSON.stringify([
      d.site,
      d.source ?? 'legacy',
      d.searchType ?? 'unspecified',
      d.before,
      d.after,
      d.dailyComplete,
      d.rowsAtLimit,
      d.requestedDays,
    ])
  }
  const filter = asObject(d.audienceFilter)
  if (!targets.some(Boolean)) return undefined
  return JSON.stringify([
    ...targets,
    d.eventName ?? null,
    d.searchType ?? null,
    filter.mode
      ? [filter.mode, filter.basis ?? 'legacy-with-clicks']
      : (d.audience ?? null),
    r.id === 'search.branded-split' ? (d.method ?? null) : null,
    r.id === 'search.agent-queries'
      ? [
          asObject(d.thresholds).agentThreshold ?? null,
          asObject(d.thresholds).humanThreshold ?? null,
        ]
      : null,
  ])
}
function sampleKey(r: Report) {
  const d = asObject(r.data)
  if (r.id === 'site.seo-audit') return auditSampleKey(d as AuditData)
  const inspection = r.id === 'index.inspect'
  const entries = inspection ? d.results : d.pages
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    !Array.isArray(d.failures) ||
    d.failures.length
  )
    return undefined
  const urls: string[] = []
  for (const item of entries) {
    const row = asObject(item)
    if (typeof row.url !== 'string' || !row.url) return undefined
    if (inspection) {
      if (!['PASS', 'FAIL', 'NEUTRAL'].includes(String(row.verdict)))
        return undefined
    } else if (Array.isArray(row.truncated) && row.truncated.length)
      return undefined
    urls.push(row.url)
  }
  return JSON.stringify([
    urls.sort(),
    asObject(d.limits).maxPages,
    asObject(d.limits).maxDepth,
  ])
}
export function compareSample(before: Report, after: Report) {
  if (!['site.crawl', 'site.seo-audit', 'index.inspect'].includes(before.id))
    return { status: 'not-checked' as const }
  const first = sampleKey(before),
    last = sampleKey(after)
  if (!first || !last)
    return {
      status: 'unknown' as const,
      reason:
        'Missing URL or check evidence, failed reads or incomplete pages. Inspect both snapshots before claiming a regression or a fix.',
    }
  if (first !== last)
    return {
      status: 'changed' as const,
      reason:
        'The inspected URLs, crawl settings or weighted checks changed. Rerun on a matched sample.',
    }
  return { status: 'matched' as const }
}
