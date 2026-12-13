/**
 * Fix first, then verify: a project profile, an issue ledger kept in the
 * local store, a ranked "fix first" list, outcome checks after a fix ships,
 * and a weekly progress summary. Ranking, ledger and verdict rules live in
 * outcomes-analysis.ts as pure functions.
 */

import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import ipaddr from 'ipaddr.js'
import { z } from 'zod'
import {
  checkpointColumns,
  checkpointStatus,
  measurementGuard,
  weeklyColumns,
} from '../conversion-consent.js'
import {
  coverageGaps,
  type Finding,
  failure,
  GwgError,
  type Report,
  report,
  webUrl,
} from '../model.js'
import { type AuditData, auditSampleKey } from '../sample.js'
import { scheduledEvidence } from '../schedule.js'
import { LocalStore, type Project } from '../store.js'
import {
  canonicalHistory,
  canonicalScope,
  type Inspection,
  trackCanonicals,
} from './canonical-watch.js'
import {
  type CommercialInput,
  commercialInput,
  explainDecision,
  type PriorityRow,
  prioritize,
} from './commercial-priority.js'
import {
  conversionCheckpoints,
  currentEvidence,
  matchesProject,
  type OutcomeGoal,
  outcomeGoalSchema,
  wrongGoal,
} from './conversion-checkpoints.js'
import { conversions, pathOnly } from './conversions.js'
import { largeId } from './crawl-large.js'
import { comparisonColumns } from './crm-exposure.js'
import {
  type ControlComparison,
  checkSavedControls,
  compareControls,
  controlPlan,
  shipmentLedger,
} from './outcome-controls.js'
import {
  addDays,
  applyUpdate,
  type Baseline,
  type Checkpoint,
  calibrate,
  dueCheckpoints,
  emptyProfile,
  type Issue,
  type IssueStatus,
  learningSample,
  markdownTable,
  matchPage,
  mergeLedger,
  NOISE_GUARD,
  NOISE_RULE,
  type Observed,
  observe,
  outcomeWindows,
  type Profile,
  RANK_FORMULA,
  type Ranked,
  rankIssues,
  type SyncScope,
  toCsv,
  trafficKey,
  type UpdateAction,
  verdict,
  yearAdjust,
} from './outcomes-analysis.js'
import { decisionColumns } from './page-priorities.js'
import { fetchRows, finding, type Row, totals } from './search-lib.js'
import {
  day,
  define,
  isoDay,
  type RunContext,
  resolveWindow,
} from './shared.js'
import { snapshotScopeProblem } from './snapshot-scope.js'
import { technicalChecks, technicalSnapshot } from './technical-checkpoints.js'

/* ------------------------------ inputs ----------------------------- */

import {
  type CustomerFit,
  confirmedFit,
  customerFitSchema,
  normalizeFit,
} from './customer-fit.js'

const projectName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,50}$/i)
  .describe('Saved project name (gwg-seo project add)')
const format = z
  .enum(['json', 'markdown', 'csv'])
  .optional()
  .describe(
    'Adds data.rendered as markdown or CSV next to the JSON (default json only)',
  )
const pageRule = z.strictObject({
  match: z
    .string()
    .min(1)
    .max(2048)
    .describe('Exact URL (https://...) or path pattern with * (/pricing/*)'),
  value: z
    .number()
    .min(0)
    .max(1_000_000_000)
    .optional()
    .describe('Your relative value per conversion or visit, any unit'),
  label: z.string().min(1).max(120).optional(),
})
const text = z.string().trim().min(1).max(500)
const calendarDay = day.refine(
  (d) => Number.isFinite(Date.parse(d)) && isoDay(new Date(d)) === d,
  'Use a real calendar date.',
)
const STATUSES = [
  'open',
  'accepted',
  'dismissed',
  'shipped',
  'verified',
  'regressed',
  'resolved-observed',
] as const
const SOURCES = [
  'site.seo-audit',
  'reporting.action-list',
  'index.inspect',
] as const

/* ------------------------------ storage ---------------------------- */

const storeOf = (ctx: RunContext) => ctx.store ?? new LocalStore()
const nowOf = (ctx: RunContext) => (ctx.now ?? new Date()).toISOString()
const todayOf = (ctx: RunContext) => isoDay(ctx.now ?? new Date())

async function loadProfile(store: LocalStore, project: string) {
  const p = await store.read<Profile>(`profile-${project}`)
  return p ? { ...emptyProfile(project), ...p } : emptyProfile(project)
}
// Authentication may take time. Check again at the actual GA4 request
// boundary. Search Console and the website use their original context.
function scopedAnalytics(
  ctx: RunContext,
  checkScope: () => Promise<void>,
): RunContext {
  const request = ctx.google?.fetch ?? globalThis.fetch
  return {
    ...ctx,
    google: {
      ...ctx.google,
      fetch: async (url, init) => {
        await checkScope()
        return request(url, init)
      },
    },
  }
}
async function loadIssues(store: LocalStore, project: string) {
  const out: Issue[] = []
  for (const id of await store.ids(`issue-${project}-`)) {
    const i = await store.read<Issue>(id)
    if (i && i.project === project) out.push(i)
  }
  checkSavedControls(out)
  return out
}
const saveIssue = (store: LocalStore, i: Issue) =>
  store.write(`issue-${i.project}-${i.id}`, i)

type Alert = {
  at: string
  type: 'regressed' | 'new-error'
  id: string
  code: string
  urls: string[]
  message: string
}
async function recordAlerts(
  store: LocalStore,
  project: string,
  alerts: Alert[],
) {
  if (!alerts.length) return undefined
  const id = `alerts-${project}`
  const cur = (await store.read<{ project: string; alerts: Alert[] }>(id)) ?? {
    project,
    alerts: [],
  }
  cur.alerts = [...cur.alerts, ...alerts].slice(-500)
  return store.write(id, cur)
}

/** Lazy import avoids a module cycle with the registry. */
async function runSource(id: string, params: unknown, ctx: RunContext) {
  const { runReport } = await import('../registry.js')
  return runReport(id, params, ctx)
}

/* ------------------------------ output ----------------------------- */

function render(
  data: Record<string, unknown>,
  fmt: 'json' | 'markdown' | 'csv' | undefined,
  rows: Record<string, unknown>[],
  columns: string[],
  summary: string,
) {
  if (fmt === 'csv' || fmt === 'markdown') data.renderedFormat = fmt
  if (fmt === 'csv') {
    const context =
      'excludedConversionChecks' in data
        ? weeklyColumns(data)
        : checkpointColumns(data)
    const metadata = Object.keys(context)
    data.rendered = metadata.length
      ? toCsv(
          rows.length ? rows.map((r) => ({ ...r, ...context })) : [context],
          [...columns, ...metadata],
        )
      : toCsv(rows, columns)
  } else if (fmt === 'markdown')
    data.rendered = `${summary}\n\n${rows.length ? markdownTable(rows, columns) : '_No rows._'}\n`
  return data
}
const issueRow = (i: Issue) => ({
  id: i.id,
  status: i.status,
  code: i.code,
  family: i.family,
  severity: i.severity,
  urls: i.urls.join(' '),
  clicks: i.traffic?.clicks ?? '',
  impressions: i.traffic?.impressions ?? '',
  shippedAt: i.shippedAt ?? '',
  change: i.change,
})
const ISSUE_COLUMNS = [
  'id',
  'status',
  'code',
  'family',
  'severity',
  'urls',
  'clicks',
  'impressions',
  'shippedAt',
  'change',
]
const rankRow = (r: Ranked) => ({
  rank: r.rank,
  id: r.id,
  code: r.code,
  urls: r.urls.join(' '),
  score: r.score,
  impact: r.impact,
  confidence: r.confidence,
  effort: r.effort,
  expectedClicks: r.expectedClicks
    ? `${r.expectedClicks.low}-${r.expectedClicks.high} per ${r.expectedClicks.per}`
    : '',
  change: r.change,
})
const RANK_COLUMNS = [
  'rank',
  'id',
  'code',
  'urls',
  'score',
  'impact',
  'confidence',
  'effort',
  'expectedClicks',
  'change',
]

/* ------------------------------ webhook ---------------------------- */

/**
 * POST a JSON payload to the profile's webhook. HTTPS only (plain HTTP to a
 * loopback address is allowed only when the operator enabled private network
 * access), public addresses only unless allowPrivate, DNS pinned, no
 * redirects followed, 5 second timeout, one retry.
 */
export async function postWebhook(
  target: string,
  payload: unknown,
  ctx: RunContext,
): Promise<{
  delivered: boolean
  status?: number
  attempts: number
  error?: string
}> {
  const allowPrivate = ctx.network?.allowPrivate === true
  let u: URL
  try {
    u = new URL(target)
  } catch {
    return { delivered: false, attempts: 0, error: 'Invalid webhook URL.' }
  }
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (
    u.protocol !== 'https:' &&
    !(
      allowPrivate &&
      u.protocol === 'http:' &&
      ipaddr.isValid(host) &&
      ipaddr.process(host).range() === 'loopback'
    )
  )
    return {
      delivered: false,
      attempts: 0,
      error: 'Webhook URL must use HTTPS.',
    }
  if (u.username || u.password)
    return {
      delivered: false,
      attempts: 0,
      error: 'Webhook URL must not contain credentials.',
    }
  let address: { address: string; family: number }
  let dnsTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const all = await Promise.race([
      lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        dnsTimer = setTimeout(() => reject(new Error('timeout')), 5000)
      }),
    ]).finally(() => clearTimeout(dnsTimer))
    if (!all[0]) throw new Error('no address')
    if (
      !allowPrivate &&
      all.some((a) => ipaddr.process(a.address).range() !== 'unicast')
    )
      return {
        delivered: false,
        attempts: 0,
        error: 'Webhook host resolves to a private or special-use address.',
      }
    address = all[0]
  } catch {
    return {
      delivered: false,
      attempts: 0,
      error: 'Webhook host did not resolve.',
    }
  }
  const body = JSON.stringify(payload)
  if (!body || Buffer.byteLength(body) > 256000)
    return {
      delivered: false,
      attempts: 0,
      error: 'Webhook body must be under 256 KB.',
    }
  const once = () =>
    new Promise<number>((resolve, reject) => {
      const transport = u.protocol === 'https:' ? https : http
      const req = transport.request(
        u,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'user-agent': 'gwg-seo-webhook',
          },
          agent: false,
          lookup: (_h, opts, cb) =>
            opts.all
              ? cb(null, [address])
              : cb(null, address.address, address.family),
          timeout: 5000,
        },
        (res) => {
          resolve(res.statusCode ?? 0)
          res.destroy()
        },
      )
      const timeout = setTimeout(() => req.destroy(new Error('timeout')), 5000)
      req.on('close', () => clearTimeout(timeout))
      req.on('error', reject)
      req.end(body)
    })
  let last: { status?: number; error?: string } = {}
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const status = await once()
      if (status >= 200 && status < 300)
        return { delivered: true, status, attempts: attempt }
      last = { status, error: `Webhook answered HTTP ${status}.` }
      if (status < 500 && status !== 429)
        return { delivered: false, attempts: attempt, ...last }
    } catch {
      last = {
        error:
          'Webhook request failed. Check connectivity and the configured endpoint.',
      }
    }
  }
  return { delivered: false, attempts: 2, ...last }
}

/* ------------------------------ search ----------------------------- */

type Win = { startDate: string; endDate: string }
function pageFetcher(ctx: RunContext, site: string) {
  const cache = new Map<string, ReturnType<typeof fetchRows>>()
  return (w: Win) => {
    const key = `${w.startDate}/${w.endDate}`
    let p = cache.get(key)
    if (!p) {
      p = fetchRows(ctx, {
        site,
        window: w,
        dimensions: ['page'],
        maxRows: 10000,
      })
      cache.set(key, p)
    }
    return p
  }
}
const pick = (rows: Row[], urls: string[]) => {
  const set = new Set(urls)
  const matching = rows.filter((r) => set.has(r.page ?? ''))
  if (
    !set.size ||
    matching.length !== set.size ||
    new Set(matching.map((r) => r.page)).size !== set.size
  )
    throw new GwgError(
      'ROW_MISSING',
      'Search Console omitted one or more affected URLs or returned duplicate rows. No zero was inferred.',
    )
  return totals(matching)
}

async function attachTraffic(
  observed: Observed[],
  ctx: RunContext,
  site: string,
  origin: string,
  reasons: string[],
  notes: string[],
) {
  try {
    const w = resolveWindow({}, ctx)
    const f = await pageFetcher(ctx, site)(w)
    reasons.push(...f.gaps)
    notes.push(...f.notes)
    const byPage = new Map<string, Row>()
    const duplicates = new Set<string>()
    for (const row of f.rows) {
      if (!row.page) continue
      if (byPage.has(row.page)) duplicates.add(row.page)
      byPage.set(row.page, row)
    }
    for (const url of duplicates) byPage.delete(url)
    if (duplicates.size)
      reasons.push(
        'Search Console returned duplicate page rows. Traffic for those pages stays unknown.',
      )
    for (const o of observed) {
      if (!o.urls.length || o.urls.some((u) => !byPage.has(u))) {
        reasons.push(
          'Search Console omitted some affected URLs. Traffic stays unknown for those issues.',
        )
        continue
      }
      let clicks = 0,
        impressions = 0
      for (const u of new Set(o.urls)) {
        const r = byPage.get(u)
        if (r) {
          clicks += r.clicks
          impressions += r.impressions
        }
      }
      o.trafficKey = trafficKey(site, origin, o.urls, w)
      o.traffic = {
        clicks: Math.round(clicks * 100) / 100,
        impressions: Math.round(impressions * 100) / 100,
        startDate: w.startDate,
        endDate: w.endDate,
      }
    }
    return true
  } catch (e) {
    reasons.push(
      `Search Console traffic could not be attached (${failure(e).message}); ranking falls back to severity and effort.`,
    )
    return false
  }
}

const conversionUrls = (profile: Profile, project: Project) => [
  ...new Set(
    [...profile.conversionPages, ...profile.highValuePages]
      .filter((r) => !r.match.includes('*'))
      .flatMap((r) => {
        try {
          const url = webUrl(r.match, project.url)
          return new URL(url).origin === new URL(project.url).origin
            ? [url]
            : []
        } catch {
          return []
        }
      }),
  ),
]

const checkFor = (audit: AuditData, code: string) =>
  audit.checks.find((c) => `audit-${c.id}` === code)

// Description strings can elide URLs or contain commas inside a path. Prefer
// structured targets, retaining the original parser for historical snapshots.
function auditObservations(r: Report): Observed[] {
  const data = r.data as AuditData
  const rows = observe(r)
  if (!Array.isArray(data?.checks)) return rows
  return rows.flatMap((o) => {
    const check = checkFor(data, o.code)
    if (!check || !['warn', 'fail'].includes(check.status)) return []
    if (!check.affectedUrls) return [o]
    const urls = [...new Set(check.affectedUrls)]
    return urls.length ? [{ ...o, urls }] : []
  })
}

// A score can pass with one bad page in ten. A deployment needs a clean
// check on the original URLs. A warning elsewhere cannot disprove it either.
function auditDeployment(
  r: Report | undefined,
  issue: Issue,
): Checkpoint['deployment'] {
  const unknown = (detail: string): Checkpoint['deployment'] => ({
    status: 'not-checked',
    detail,
  })
  if (!r || r.coverage.status === 'unavailable')
    return unknown('Audit unavailable. Retry when the site is reachable.')
  const data = r.data as AuditData
  const check = checkFor(data, issue.code)
  if (
    !check ||
    check.status === 'skip' ||
    !check.evidence?.trim() ||
    data.url !== issue.url
  )
    return unknown('Audit scope changed or this check lacked evidence.')
  if (issue.code === 'audit-redirects')
    return unknown(
      'The audit lists final destinations only. Verify the original redirect chain separately.',
    )
  const current = auditObservations(r).find((o) => o.id === issue.id)
  if (current) {
    const matching = current.urls.filter((u) => issue.urls.includes(u))
    if (!matching.length)
      return unknown(
        'The current warning concerns other URLs. Check the original URLs directly.',
      )
    const confirmed = matching.filter((u) =>
      data.pages.some(
        (p) =>
          p.url === u &&
          !p.truncated?.length &&
          (issue.code === 'audit-status'
            ? p.status > 0 && p.status !== 200
            : p.status === 200),
      ),
    )
    if (!confirmed.length)
      return unknown(
        'The affected pages were unavailable or truncated. Repeat the check on complete responses.',
      )
    return {
      status: 'fix-not-deployed',
      detail: `The audit reproduced this check on ${confirmed.length} tracked URL(s), including ${confirmed[0]?.slice(0, 300)}.`,
    }
  }
  const sample = data.sample
  if (
    data.failures?.length ||
    data.pages.some((p) => p.truncated?.length) ||
    (sample &&
      (sample.failures ||
        sample.truncated ||
        sample.attempted !== sample.returned ||
        sample.returned !== data.pages.length ||
        sample.usable !== sample.returned))
  )
    return unknown(
      'The audit sample had failed, unusable or truncated responses. Retry with a complete sample.',
    )
  const valid = new Map(
    data.pages.filter((p) => p.status === 200).map((p) => [p.url, p]),
  )
  if (!issue.urls.length || !issue.urls.every((u) => valid.has(u)))
    return unknown(
      'At least one original URL was outside this sample or did not return 200. Increase maxPages or check it directly.',
    )
  // The sample can include some markup or images while a specific tracked
  // page no longer exposes anything to test. Keep that page unverified.
  if (
    issue.urls.some((u) => {
      const p = valid.get(u)
      if (issue.code === 'audit-image-alt') return !(p?.images && p.images > 0)
      if (issue.code === 'audit-schema-valid')
        return !(p?.schemaBlocks && p.schemaBlocks > 0)
      if (issue.code === 'audit-unique-titles')
        return !(p?.titleLength && p.titleLength > 0)
      if (issue.code === 'audit-start-indexable') return p?.indexable !== true
      return false
    })
  )
    return unknown(
      'The check lacked applicable evidence on at least one tracked page. Inspect those pages before verifying this change.',
    )
  if (
    check.status !== 'pass' ||
    check.affectedUrls?.length ||
    /^\d+ of \d+ pages/.test(check.evidence) ||
    /^[1-9]\d* of \d+ images/.test(check.evidence)
  )
    return unknown(
      'The sample still contains exceptions. A passing aggregate score alone is insufficient.',
    )
  return {
    status: 'deployed',
    detail:
      'Every tracked URL was present and the check passed with no reported exceptions at recheck time.',
  }
}

// A negative crawl after shipment can still predate a later verification.
// It must not undo that verification or raise a new regression alert.
function freshInspection(
  time: string | undefined,
  issue: Issue,
  negative: boolean,
  at: string,
) {
  const verified =
    negative && ['verified', 'resolved-observed'].includes(issue.status)
      ? (issue.history.findLast((h) => h.to === issue.status)?.at ??
        issue.lastAbsent)
      : undefined
  if (!issue.shippedAt && !verified) return true
  const crawl = Date.parse(time ?? '')
  return (
    Number.isFinite(crawl) &&
    crawl <= Date.parse(at) &&
    (!issue.shippedAt ||
      crawl > Date.parse(`${issue.shippedAt}T23:59:59.999Z`)) &&
    (!verified || crawl > Date.parse(verified))
  )
}
async function webhookAllowed(ctx: RunContext, project: string, url: string) {
  const saved = await loadProfile(storeOf(ctx), project)
  const scheduled = scheduledEvidence(ctx)
  return (
    saved.webhookUrl === url &&
    (!scheduled ||
      (saved.scheduledNotifications === true && scheduled.accepts(url)))
  )
}
function webhookCoverage(
  reasons: string[],
  unavailable: boolean,
  nextStep: string,
) {
  const count = new Set(reasons).size
  return {
    status: unavailable ? 'unavailable' : count ? 'partial' : 'complete',
    gaps: count,
    ...(count || unavailable ? { nextStep } : {}),
  }
}
const safeCode = (code: string) =>
  /^[a-z][a-z0-9-]{0,63}$/.test(code) ? code : 'withheld'

const redactUrl = (value: string) => {
  try {
    const u = new URL(webUrl(value))
    const path = pathOnly(u.pathname)
    return path.startsWith('/') ? u.origin + path : '[URL withheld]'
  } catch {
    return '[URL withheld]'
  }
}

/* ------------------------------ reports ---------------------------- */

async function profileReport(
  input: {
    project: string
    action?: 'view' | 'set'
    goals?: string[]
    idealCustomers?: string[]
    customerFit?: CustomerFit | null
    offerings?: { name: string; priority?: number; pages?: string[] }[]
    competitors?: string[]
    conversionPages?: { match: string; value?: number; label?: string }[]
    highValuePages?: { match: string; value?: number; label?: string }[]
    brandTerms?: string[]
    updateDates?: { date: string; name?: string }[]
    webhookUrl?: string | null
    scheduledNotifications?: boolean
    outcomeGoal?: OutcomeGoal | null
    format?: 'json' | 'markdown' | 'csv'
  },
  ctx: RunContext,
) {
  const store = storeOf(ctx)
  const selection = await store.projectState(input.project)
  const { project } = selection
  let profile = await loadProfile(store, input.project)
  const action = input.action ?? 'view'
  const reasons: string[] = []
  if (action === 'set') {
    const { project: _p, action: _a, format: _f, webhookUrl, ...fields } = input
    if (fields.outcomeGoal && !matchesProject(fields.outcomeGoal, project))
      throw new GwgError('INVALID_INPUT', wrongGoal)
    if (fields.competitors)
      fields.competitors = fields.competitors.map((c) => {
        const d = c
          .trim()
          .toLowerCase()
          .replace(/^https?:\/\//, '')
          .replace(/\/.*$/, '')
        if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d))
          throw new GwgError(
            'INVALID_INPUT',
            `Competitor ${c} is not a domain.`,
          )
        return d
      })
    for (const r of [
      ...(fields.conversionPages ?? []),
      ...(fields.highValuePages ?? []),
    ])
      if (!/^(https?:\/\/|\/(?!\/))/i.test(r.match))
        throw new GwgError(
          'INVALID_INPUT',
          'Page rules must be a full URL or a path starting with /.',
        )
    for (const rule of [
      ...(fields.highValuePages ?? []),
      ...(fields.conversionPages ?? []),
    ]) {
      const u = new URL(webUrl(rule.match, project.url))
      if (u.origin !== new URL(project.url).origin)
        throw new GwgError(
          'INVALID_INPUT',
          'Choose a page on the saved project origin.',
        )
    }
    profile = { ...profile, ...fields, updatedAt: nowOf(ctx) }
    if (fields.outcomeGoal !== undefined) {
      profile.outcomeRevision = fields.outcomeGoal
        ? selection.revision
        : undefined
    }
    if (fields.customerFit) {
      profile.customerFit = normalizeFit(fields.customerFit)
      profile.customerFitOrigin = new URL(project.url).origin
    } else if (fields.customerFit === null) {
      delete profile.customerFit
      delete profile.customerFitOrigin
    }
    if (
      webhookUrl !== undefined &&
      webhookUrl !== profile.webhookUrl &&
      fields.scheduledNotifications !== true
    )
      profile.scheduledNotifications = false
    if (webhookUrl === null) {
      delete profile.webhookUrl
      profile.scheduledNotifications = false
    } else if (webhookUrl !== undefined) {
      const u = new URL(webUrl(webhookUrl))
      const host = u.hostname.replace(/^\[|\]$/g, '')
      if (
        u.protocol !== 'https:' &&
        !(
          ctx.network?.allowPrivate &&
          ipaddr.isValid(host) &&
          ipaddr.process(host).range() === 'loopback'
        )
      )
        throw new GwgError('INVALID_INPUT', 'webhookUrl must use HTTPS.')
      profile.webhookUrl = webhookUrl
    }
    await store.write(`profile-${input.project}`, profile)
  }
  if (profile.customerFit && !confirmedFit(profile, project))
    reasons.push(
      'The customer fit rule is invalid or belongs to an earlier project origin. Confirm the industries and stage again before using it.',
    )
  const values =
    [...profile.conversionPages, ...profile.highValuePages].some(
      (r) => r.value !== undefined,
    ) || profile.offerings.some((o) => o.priority !== undefined)
  if (!values)
    reasons.push(
      'No page or offering values are set, so issues.next ranks by traffic, not business value.',
    )
  if (!project.searchConsoleSite)
    reasons.push(
      'The project has no Search Console property. Search clicks and impressions will be unavailable.',
    )
  const pages = [
    ...profile.conversionPages.map((r) => ({ kind: 'conversion', ...r })),
    ...profile.highValuePages.map((r) => ({ kind: 'high-value', ...r })),
  ]
  const approval = checkpointStatus(selection, profile)
  if (approval.state === 'paused')
    reasons.push(approval.message + ' ' + approval.nextStep)
  const summary = `Profile ${input.project}: ${profile.goals.length} goals, ${profile.offerings.length} offerings, ${profile.competitors.length} competitors, ${profile.conversionPages.length} conversion pages, ${profile.highValuePages.length} high-value pages, baseline ${profile.baseline ? profile.baseline.capturedAt.slice(0, 10) : 'not captured'}, webhook ${profile.webhookUrl ? 'set' : 'not set'}.${confirmedFit(profile, project) ? ` Customer fit uses ${profile.customerFit?.industries.length} industry values and stage ${profile.customerFit?.qualifiedStage}.` : ''}`
  return report(
    'project.profile',
    render(
      {
        project,
        checkpointStatus: approval,
        profile: {
          ...profile,
          outcomeRevision: undefined,
          baselines: undefined,
          webhookUrl: undefined,
          webhookConfigured: !!profile.webhookUrl,
        },
        saved: action === 'set',
        summary,
      },
      input.format,
      pages,
      ['kind', 'match', 'value', 'label'],
      summary,
    ),
    reasons,
  )
}

function completeDays(
  rows: { date?: string }[],
  window: { startDate: string; days: number },
) {
  if (rows.length !== window.days) return false
  const dates = new Set(rows.map((row) => row.date))
  for (let i = 0; i < window.days; i++)
    if (!dates.has(addDays(window.startDate, i))) return false
  return true
}

async function baselineReport(
  input: {
    project: string
    startDate?: string
    endDate?: string
    audit?: boolean
    maxPages?: number
    format?: 'json' | 'markdown' | 'csv'
  },
  ctx: RunContext,
) {
  const store = storeOf(ctx)
  const project = await store.project(input.project)
  const profile = await loadProfile(store, input.project)
  const reasons: string[] = []
  const notes: string[] = []
  const b: Baseline = { capturedAt: nowOf(ctx) }
  if (project.searchConsoleSite) {
    try {
      const w = resolveWindow(input, ctx)
      const site = project.searchConsoleSite
      const [daily, pages] = await Promise.all([
        fetchRows(ctx, { site, window: w, dimensions: ['date'], maxRows: 500 }),
        fetchRows(ctx, {
          site,
          window: w,
          dimensions: ['page'],
          maxRows: 10000,
        }),
      ])
      reasons.push(...daily.gaps, ...pages.gaps)
      notes.push(...daily.notes, ...pages.notes)
      if (!daily.rows.length)
        throw new GwgError(
          'NO_DATA',
          'No daily rows were returned. A missing baseline cannot be recorded as zero.',
        )
      if (!completeDays(daily.rows, w))
        throw new GwgError(
          'ROW_MISSING',
          'Expected one row for every date in the window. No site total was inferred.',
        )
      const t = totals(daily.rows)
      const rules = profile.conversionPages.map((r) => r.match)
      b.search = {
        site,
        window: w,
        totals: { clicks: t.clicks, impressions: t.impressions },
        conversionPages: pages.rows
          .filter((r) => rules.some((m) => matchPage(m, r.page ?? '')))
          .map((r) => ({
            url: r.page ?? '',
            clicks: r.clicks,
            impressions: r.impressions,
          }))
          .slice(0, 200),
      }
      if (!rules.length)
        reasons.push(
          'No conversion pages in the profile; only site totals were captured.',
        )
    } catch (e) {
      reasons.push(`Search Console baseline failed: ${failure(e).message}`)
    }
  }
  if (!b.search || input.audit) {
    try {
      const a = await runSource(
        'site.seo-audit',
        { url: project.url, maxPages: input.maxPages ?? 10 },
        ctx,
      )
      reasons.push(...coverageGaps(a.coverage))
      notes.push(...(a.coverage.notes ?? []))
      if (a.coverage.status !== 'unavailable') {
        const d = a.data as AuditData
        b.audit = {
          sampleKey: auditSampleKey(d),
          url: d.url,
          score: d.score,
          projectUrl: project.url,
          maxPages: input.maxPages ?? 10,
        }
      }
    } catch (e) {
      reasons.push(`Web audit baseline failed: ${failure(e).message}`)
    }
  }
  const r = report('project.baseline', {}, reasons, [], notes)
  if (!b.search && !b.audit) {
    r.coverage.status = 'unavailable'
    r.data = { project: input.project, baseline: null, saved: false }
    return r
  }
  // A long audit must not reinstate a permission revoked while it ran.
  const latest = await loadProfile(store, input.project)
  latest.baseline = b
  latest.baselines = [...(latest.baselines ?? []), b].slice(-20)
  if (b.audit) latest.lastAudit = { at: b.capturedAt, ...b.audit }
  await store.write(`profile-${input.project}`, latest)
  const summary = `Baseline for ${input.project} captured ${b.capturedAt.slice(0, 10)}: ${b.search ? `${b.search.totals.clicks} clicks and ${b.search.totals.impressions} impressions from ${b.search.window.startDate} to ${b.search.window.endDate}, ${b.search.conversionPages.length} conversion page rows` : 'no search data'}${b.audit ? `; audit score ${b.audit.score}` : ''}.`
  r.data = render(
    { project: input.project, baseline: b, saved: true, summary },
    input.format,
    b.search?.conversionPages ?? [],
    ['url', 'clicks', 'impressions'],
    summary,
  )
  return r
}

async function syncReport(
  input: {
    project: string
    sources?: (typeof SOURCES)[number][]
    watchCanonicals?: boolean
    snapshots?: string[]
    maxPages?: number
    notify?: boolean
    format?: 'json' | 'markdown' | 'csv'
  },
  ctx: RunContext,
) {
  const store = storeOf(ctx)
  const project = await store.project(input.project)
  const profile = await loadProfile(store, input.project)
  const site = project.searchConsoleSite
  const reasons: string[] = []
  const at = nowOf(ctx)
  const notes: string[] = []
  const targets = conversionUrls(profile, project)
  const daily = scheduledEvidence(ctx)?.job === 'daily'
  const convUrls = targets.slice(0, daily ? 200 : 100)
  const sources = input.sources
    ? [...new Set(input.sources)]
    : site
      ? [
          'site.seo-audit',
          'reporting.action-list',
          ...(convUrls.length ? ['index.inspect' as const] : []),
        ]
      : ['site.seo-audit']
  const watch = daily || input.watchCanonicals
  if (input.watchCanonicals && !sources.includes('index.inspect'))
    throw new GwgError(
      'INVALID_INPUT',
      'Use watchCanonicals with index.inspect and a configured Search Console property.',
    )
  let canonicalWatch:
    | Awaited<ReturnType<typeof trackCanonicals>>['watch']
    | undefined
  const existing = await loadIssues(store, input.project)
  const priorById = new Map(existing.map((i) => [i.id, i]))
  const scope: SyncScope = new Map()
  const observed: Observed[] = []
  const outsideShipment: { id: string; code: string; urls: string[] }[] = []
  const ran: {
    id: string
    status: string
    findings: number
    error?: string
  }[] = []
  for (const id of sources) {
    let params: Record<string, unknown>
    if (id === 'site.seo-audit')
      params = { url: project.url, maxPages: input.maxPages ?? 10 }
    else if (!site) {
      ran.push({
        id,
        status: 'skipped',
        findings: 0,
        error: 'No Search Console property on the project.',
      })
      reasons.push(
        'A requested source needs a Search Console property. Configure it before retrying.',
      )
      continue
    } else if (id === 'reporting.action-list') params = { site, limit: 200 }
    else {
      if (!convUrls.length) {
        ran.push({
          id,
          status: 'skipped',
          findings: 0,
          error:
            'No exact conversion or high-value pages on the project origin.',
        })
        reasons.push(
          'Index checks need at least one exact conversion or high-value page on the project origin. Set one in project.profile.',
        )
        continue
      }
      if (targets.length > convUrls.length)
        reasons.push(
          `Inspections cover the first 100 of ${targets.length} exact pages. Check additional pages separately with index.inspect.`,
        )
      params = { site, urls: convUrls.slice(0, 100), maxUrls: 100 }
    }
    let r: Report
    try {
      r = await runSource(id, params, ctx)
      // A profile can hold 100 conversion and 100 high-value pages.
      // Never repeat a failed batch or discard an earlier successful one.
      if (id === 'index.inspect' && convUrls.length > 100) {
        if (r.coverage.status !== 'complete') {
          reasons.push(
            'The first 100 inspections were incomplete. Additional pages were left pending to avoid repeating a failed provider read.',
          )
        } else {
          try {
            const rest = await runSource(
              id,
              { ...params, urls: convUrls.slice(100) },
              ctx,
            )
            const first = r.data as { results: unknown[] }
            const second = rest.data as { results: unknown[] }
            r = report(
              id,
              { results: [...first.results, ...second.results] },
              coverageGaps(rest.coverage),
              [...r.findings, ...rest.findings],
              [...(r.coverage.notes ?? []), ...(rest.coverage.notes ?? [])],
            )
          } catch {
            r = report(
              id,
              r.data,
              [
                'Additional inspections failed after the first 100. Earlier results were retained. Retry the remaining pages separately.',
              ],
              r.findings,
              r.coverage.notes,
            )
          }
        }
      }
    } catch (e) {
      const f = failure(e)
      ran.push({ id, status: 'failed', findings: 0, error: f.message })
      reasons.push(
        `${id} failed (${f.message}); its issues were left unchanged.`,
      )
      continue
    }
    ran.push({ id, status: r.coverage.status, findings: r.findings.length })
    const gaps = coverageGaps(r.coverage)
    notes.push(...(r.coverage.notes ?? []))
    reasons.push(...gaps.map((g) => `${id}: ${g}`))
    if (r.coverage.status === 'partial' && !gaps.length)
      reasons.push(
        `${id} supplied only partial observations. Review the source before interpreting missing findings.`,
      )
    if (r.coverage.status === 'unavailable') {
      reasons.push(
        `${id} returned no usable data. Its issues were left unchanged.`,
      )
      continue
    }
    let obs = id === 'site.seo-audit' ? auditObservations(r) : observe(r)
    if (id === 'index.inspect') {
      const rows = (
        r.data as {
          results: Inspection[]
        }
      ).results
      let skipped = new Set<string>()
      if (watch && site) {
        try {
          const result = await trackCanonicals(
            store,
            canonicalScope(input.project, project.url, site),
            targets,
            rows,
            at,
          )
          canonicalWatch = result.watch
          skipped = result.skipped
          if (canonicalWatch.stale)
            reasons.push(
              'A crawl was invalid, older, in the future or conflicted at the same timestamp. The daily check left those pages unchanged.',
            )
          if (result.missingPrior)
            reasons.push(
              'An earlier Google canonical had no comparable selection this time. Its baseline was retained.',
            )
          notes.push(
            'The canonical comparison uses dated passing verdicts. Missing selections cannot establish a change. Reviews are stored separately from issues. Use issues.list with canonicalReviews true for the saved evidence.',
          )
        } catch {
          reasons.push(
            'Could not read or save the local canonical history. Check storage access and restore the property history if damaged. Canonical changes are unknown. Index verdicts were checked separately.',
          )
        }
      }
      const observedUrls = new Set(
        rows
          .filter(
            (x) =>
              !skipped.has(x.url) &&
              ['PASS', 'FAIL', 'NEUTRAL'].includes(x.verdict),
          )
          .map((x) => x.url),
      )
      obs = obs.filter((o) => {
        const prior = priorById.get(o.id)
        const row = rows.find((x) => x.url === o.url)
        if (!observedUrls.has(o.url)) return false
        if (prior && !freshInspection(row?.lastCrawlTime, prior, true, at)) {
          reasons.push(
            'An inspection lacked a fresh crawl after shipment or verification. No regression was inferred. Retry after a recrawl.',
          )
          return false
        }
        return true
      })
      for (const o of obs) o.severity = 'error'
      scope.set(
        id,
        (issue) =>
          issue.urls.length > 0 &&
          issue.urls.every((u) => {
            const row = rows.find(
              (x) => !skipped.has(u) && x.url === u && x.verdict === 'PASS',
            )
            if (!row) return false
            if (freshInspection(row.lastCrawlTime, issue, false, at))
              return true
            reasons.push(
              'An inspection lacks a fresh crawl after shipment. Verification remains pending.',
            )
            return false
          }),
      )
      if (observedUrls.size !== convUrls.length)
        reasons.push(
          'Some inspected pages lack usable verdicts. Their issues were left unchanged.',
        )
    } else if (id === 'site.seo-audit') {
      scope.set(id, (issue) => {
        const deployment = auditDeployment(r, issue)
        if (
          deployment.status === 'not-checked' &&
          ['open', 'accepted', 'regressed', 'shipped'].includes(issue.status)
        )
          reasons.push(
            `${issue.code} (${issue.id}) stays pending. ${deployment.detail}`,
          )
        return deployment.status === 'deployed'
      })
      const audit = r.data as AuditData
      obs = obs.flatMap((o) => {
        const prior = priorById.get(o.id)
        if (!prior) return [o]
        if (['shipped', 'verified', 'regressed'].includes(prior.status)) {
          // One ID can group several URLs. A different page must never
          // redefine the before/after cohort or create a regression alert.
          const other = o.urls.filter((u) => !prior.urls.includes(u))
          if (other.length) {
            outsideShipment.push({ id: o.id, code: o.code, urls: other })
            reasons.push(
              `${o.code} also appeared outside the shipped URLs. Review outsideShipment separately.`,
            )
          }
          const state = auditDeployment(r, prior)
          if (state.status !== 'fix-not-deployed') {
            reasons.push(
              `${prior.code} (${prior.id}) was not reconfirmed. ${state.detail}`,
            )
            return []
          }
          return [{ ...o, urls: prior.urls }]
        }
        if (prior.status === 'open' || prior.status === 'accepted')
          return [{ ...o, urls: [...new Set([...prior.urls, ...o.urls])] }]
        return [o]
      })
      profile.lastAudit = {
        sampleKey: auditSampleKey(audit),
        at,
        score: audit.score,
        url: audit.url,
        projectUrl: project.url,
        maxPages: input.maxPages ?? 10,
      }
      // Sitewide checks report the start URL; attach its own traffic.
    }
    if (id === 'reporting.action-list') {
      reasons.push(
        'The ranked search action list is sampled. Missing actions never verify or close a fix.',
      )
      // Only the live sync controls the search surface and filter settings.
      // A historical import may have different filters even for identical dates.
      const data = r.data as { site?: string; window?: Win }
      if (site && site === data.site && data.window)
        for (const o of obs)
          o.actionKey = trafficKey(
            site,
            new URL(project.url).origin,
            o.urls,
            data.window,
          )
    }
    observed.push(...obs)
  }
  for (const sid of input.snapshots ?? []) {
    const s = await store.read<Report>(sid).catch(() => undefined)
    if (s?.schemaVersion !== 1 || !Array.isArray(s.findings)) {
      reasons.push(
        `Snapshot ${sid} was not found or has an unsupported format.`,
      )
      continue
    }
    const problem = snapshotScopeProblem(s, project)
    if (problem) {
      reasons.push(`Snapshot ${sid} skipped. ${problem}`)
      continue
    }
    if (s.coverage?.status === 'unavailable') {
      reasons.push(`Snapshot ${sid} has no usable evidence.`)
      continue
    }
    if (s.coverage.status === 'partial')
      reasons.push(
        `Snapshot ${sid} has partial coverage. Only explicitly observed findings can be imported.`,
      )
    const technical = technicalSnapshot(s, sid, project, at, reasons)
    if (technical && !technical.length && s.findings.length) continue
    const historical =
      technical ??
      (s.id === 'site.seo-audit' ? auditObservations(s) : observe(s))
    const existingIds = new Set([
      ...priorById.keys(),
      ...observed.map((o) => o.id),
    ])
    observed.push(...historical.filter((o) => !existingIds.has(o.id)))
    ran.push({
      id: `${s.id} (snapshot ${sid})`,
      status: s.coverage.status,
      findings: s.findings.length,
    })
    reasons.push(
      `Snapshot ${sid} adds new issues only and never changes existing ones, because it is not a fresh run.`,
    )
  }
  if (site && observed.length && sources.length)
    await attachTraffic(
      observed,
      ctx,
      site,
      new URL(project.url).origin,
      reasons,
      notes,
    )
  else if (site && !sources.length && observed.length)
    notes.push('Snapshot-only import. No fresh search traffic was requested.')
  else if (!site)
    reasons.push(
      'No Search Console property: issues carry no traffic, so ranking uses severity and effort.',
    )
  const { issues, changes } = mergeLedger(
    existing,
    observed,
    scope,
    input.project,
    at,
  )
  const touched = new Set([
    ...observed.map((o) => o.id),
    ...Object.values(changes).flat(),
  ])
  for (const i of issues) if (touched.has(i.id)) await saveIssue(store, i)
  // Never restore a webhook or notification choice that changed mid-run.
  if (ran.some((s) => s.id === 'site.seo-audit')) {
    const latest = await loadProfile(store, input.project)
    if (
      ran.some(
        (s) =>
          s.id === 'site.seo-audit' &&
          ['complete', 'partial'].includes(s.status),
      )
    )
      latest.lastAudit = profile.lastAudit
    else delete latest.lastAudit
    await store.write(`profile-${input.project}`, latest)
  }
  const byId = new Map(issues.map((i) => [i.id, i]))
  const alerts: Alert[] = [
    ...changes.regressed.map((id) => {
      const i = byId.get(id) as Issue
      return {
        at,
        type: 'regressed' as const,
        id,
        code: i.code,
        urls: i.urls,
        message: `Regressed: ${i.code} is reported again after it was verified fixed.`,
      }
    }),
    ...changes.opened
      .map((id) => byId.get(id) as Issue)
      .filter((i) => i.severity === 'error')
      .map((i) => ({
        at,
        type: 'new-error' as const,
        id: i.id,
        code: i.code,
        urls: i.urls,
        message: `New error: ${i.code}`,
      })),
  ]
  const reviews = canonicalWatch?.reviews ?? []
  const shouldNotify = alerts.length > 0 || reviews.length > 0
  const alertFile = await recordAlerts(store, input.project, alerts)
  let webhook: Awaited<ReturnType<typeof postWebhook>> | undefined
  if (
    input.notify &&
    profile.webhookUrl &&
    shouldNotify &&
    !(await webhookAllowed(ctx, input.project, profile.webhookUrl))
  )
    reasons.push(
      'Notification settings changed during the run. No alert was sent.',
    )
  else if (input.notify && profile.webhookUrl && shouldNotify)
    webhook = await postWebhook(
      profile.webhookUrl,
      {
        type: 'gwg-seo.alerts',
        project: input.project,
        generatedAt: at,
        coverage: webhookCoverage(
          reasons,
          false,
          'Review issues.sync source coverage and recheck each finding locally.',
        ),
        ...(reviews.length
          ? {
              canonicalReviews: reviews.map(({ id }) => ({
                id,
                code: 'google-canonical-changed',
              })),
            }
          : {}),
        alerts: alerts.map((a) => ({
          ...a,
          code: safeCode(a.code),
          urls: a.urls.map(redactUrl),
          message:
            a.type === 'new-error'
              ? `New error: ${safeCode(a.code)}`
              : `Regressed: ${safeCode(a.code)} is reported again after it was verified fixed.`,
        })),
      },
      ctx,
    )
  if (webhook && !webhook.delivered)
    reasons.push(webhook.error ?? 'Webhook delivery failed.')
  if (input.notify && !profile.webhookUrl)
    reasons.push(
      'notify was set but the profile has no webhookUrl; nothing was sent.',
    )
  const counts: Record<string, number> = {}
  for (const s of STATUSES)
    counts[s] = issues.filter((i) => i.status === s).length
  const usableSources = ran.filter(
    (x) => x.status === 'complete' || x.status === 'partial',
  ).length
  let summary = !usableSources
    ? 'No usable sources. The ledger was left unchanged. Review source coverage before retrying.'
    : `${reasons.length ? 'Partial coverage. ' : ''}Synced ${input.project}: ${observed.length} findings from ${usableSources} sources. ${changes.opened.length} new, ${changes.resolved.length} no longer reported, ${changes.verified.length} verified, ${changes.regressed.length} regressed, ${alerts.length} alerts. Open now: ${(counts.open ?? 0) + (counts.accepted ?? 0) + (counts.regressed ?? 0)}.`
  if (canonicalWatch)
    summary += ` Google canonical checks recorded ${canonicalWatch.baselines} baselines, ${canonicalWatch.compared} newer comparisons, ${canonicalWatch.unchangedCrawl} unchanged crawl times, ${canonicalWatch.missing} missing observations, ${canonicalWatch.stale} rejected observations and ${reviews.length} reviews.`
  const findings: Finding[] = alerts.map((a) =>
    finding(
      a.type === 'regressed' ? 'issue-regressed' : 'issue-new-error',
      a.urls[0] ?? project.url,
      a.message,
      `Run issues.list with status ${a.type === 'regressed' ? 'regressed' : 'open'} and follow the verification step for issue ${a.id}.`,
      'error',
    ),
  )
  for (const c of reviews)
    findings.push(
      finding(
        'google-canonical-changed',
        c.url,
        `Google's selected canonical changed between ${c.previousCrawl} and ${c.currentCrawl}. Both verdicts passed. Review ${c.id}.`,
        'Use issues.list with canonicalReviews true. Inspect the URL and the selected page, then compare the declared canonical, redirects, internal links and sitemap with the intended destination.',
      ),
    )
  const result = report(
    'issues.sync',
    render(
      {
        project: input.project,
        sources: ran,
        ...(outsideShipment.length ? { outsideShipment } : {}),
        counts,
        changes,
        alerts,
        ...(canonicalWatch ? { canonicalWatch } : {}),
        alertsFile: alertFile ?? null,
        webhook: webhook ?? null,
        summary,
      },
      input.format,
      issues.filter((i) => touched.has(i.id)).map(issueRow),
      ISSUE_COLUMNS,
      summary,
    ),
    reasons,
    findings,
    notes,
  )
  if (!usableSources) result.coverage.status = 'unavailable'
  return result
}

async function listReport(
  input: {
    project: string
    canonicalReviews?: boolean
    status?: IssueStatus[]
    limit?: number
    format?: 'json' | 'markdown' | 'csv'
  },
  ctx: RunContext,
) {
  const store = storeOf(ctx)
  const project = await store.project(input.project)
  if (input.canonicalReviews) {
    if (input.status)
      throw new GwgError(
        'INVALID_INPUT',
        'Canonical reviews are observations without issue status. Omit status for this view.',
      )
    if (!project.searchConsoleSite)
      throw new GwgError(
        'INVALID_INPUT',
        'Select the saved Search Console property for the canonical history.',
      )
    const history = await canonicalHistory(
      store,
      canonicalScope(input.project, project.url, project.searchConsoleSite),
    )
    const reviews = history.reviews.slice(0, input.limit ?? 200)
    const tracked = history.pages.filter((p) => p.selected !== null).length
    const summary = `${reviews.length} of ${history.reviews.length} retained canonical reviews for ${input.project}. ${tracked} saved selections. Each review requires two passing verdicts. ${history.expired} older reviews expired.`
    const reasons = []
    if (!tracked && !reviews.length)
      reasons.push(
        'No dated canonical history for this project and property. Run the daily job with exact pages first.',
      )
    if (reviews.length < history.reviews.length)
      reasons.push('Increase limit to see all retained reviews.')
    const result = report(
      'issues.list',
      render(
        {
          project: input.project,
          total: history.reviews.length,
          tracked,
          expired: history.expired,
          reviews,
          summary,
        },
        input.format,
        reviews,
        [
          'id',
          'at',
          'url',
          'before',
          'after',
          'previousCrawl',
          'currentCrawl',
          'hiddenDifference',
        ],
        summary,
      ),
      reasons,
      [],
      [
        'Up to 500 reviews are kept for this project and property. URL labels hide query values and sensitive paths. A hidden difference means the labels look alike. Inspect the original URL in Search Console before making changes.',
      ],
    )
    if (!tracked && !reviews.length) result.coverage.status = 'unavailable'
    return result
  }
  const all = await loadIssues(store, input.project)
  const want = input.status ? new Set(input.status) : undefined
  const issues = all
    .filter((i) => !want || want.has(i.status))
    .sort((a, b) =>
      a.lastSeen < b.lastSeen
        ? 1
        : a.lastSeen > b.lastSeen
          ? -1
          : a.id < b.id
            ? -1
            : 1,
    )
    .slice(0, input.limit ?? 200)
  const summary = `${issues.length} of ${all.length} issues for ${input.project}${input.status ? ` with status ${input.status.join(', ')}` : ''}.`
  const r = report(
    'issues.list',
    render(
      { project: input.project, total: all.length, issues, summary },
      input.format,
      issues.map(issueRow),
      ISSUE_COLUMNS,
      summary,
    ),
    all.length ? [] : ['The ledger is empty. Run issues.sync first.'],
  )
  if (!all.length) r.coverage.status = 'unavailable'
  return r
}

async function updateReport(
  input: {
    project: string
    id: string
    action: 'accept' | 'dismiss' | 'ship' | 'reopen'
    reason?: string
    date?: string
    note?: string
    commitUrl?: string
    controlUrls?: string[]
  },
  ctx: RunContext,
) {
  const store = storeOf(ctx)
  const project = await store.project(input.project)
  const key = `issue-${input.project}-${input.id}`
  const issue = await store.read<Issue>(key)
  if (!issue)
    throw new GwgError('ISSUE_MISSING', 'Issue was not found. Use issues.list.')
  if (input.controlUrls && input.action !== 'ship')
    throw new GwgError(
      'INVALID_INPUT',
      'Set controlUrls only when recording a shipment.',
    )
  let u: UpdateAction
  if (input.action === 'dismiss') {
    if (!input.reason)
      throw new GwgError('INVALID_INPUT', 'Dismissing needs a reason.')
    u = { action: 'dismiss', reason: input.reason }
  } else if (input.action === 'ship') {
    const date = input.date ?? todayOf(ctx)
    if (date > todayOf(ctx))
      throw new GwgError(
        'INVALID_DATE',
        'The ship date cannot be in the future.',
      )
    if (input.commitUrl) webUrl(input.commitUrl)
    const controlUrls = input.controlUrls
      ? controlPlan(issue, project, input.controlUrls)
      : undefined
    u = {
      action: 'ship',
      date,
      note: input.note,
      commitUrl: input.commitUrl,
      controlUrls,
      controlSite: controlUrls ? project.searchConsoleSite : undefined,
    }
  } else u = { action: input.action, reason: input.reason }
  if (u.action === 'ship' && issue.status === 'dismissed')
    throw new GwgError(
      'INVALID_INPUT',
      'Reopen this dismissed issue before recording a shipment.',
    )
  const next = applyUpdate(issue, u, nowOf(ctx))
  await saveIssue(store, next)
  const due = next.shippedAt
    ? [7, 28, 56, 90].map((n) => ({
        day: n,
        availableFrom: addDays(next.shippedAt as string, n + 3),
      }))
    : []
  return report('issues.update', {
    project: input.project,
    issue: next,
    checkpoints: due,
    summary: `Issue ${next.id} is now ${next.status}.${due.length ? ` Run issues.outcomes from ${due[0]?.availableFrom} for the first checkpoint.` : ''}`,
  })
}

// Use one recent, complete 28-day window across the actionable ledger. Keep
// older observations intact on disk for history, but never mix periods today.
function rankingScope(issues: Issue[], today: string, project: Project) {
  const open = issues.filter((i) =>
    ['open', 'accepted', 'regressed'].includes(i.status),
  )
  const candidates = open.filter((i) => i.traffic)
  const origin = new URL(project.url).origin
  const site = project.searchConsoleSite
  const comparable = candidates.filter(
    ({ traffic: t, trafficKey: key, urls }) =>
      t &&
      calendarDay.safeParse(t.endDate).success &&
      t.endDate >= addDays(today, -7) &&
      t.endDate <= addDays(today, -3) &&
      t.startDate === addDays(t.endDate, -27) &&
      Number.isSafeInteger(t.clicks) &&
      t.clicks >= 0 &&
      Number.isSafeInteger(t.impressions) &&
      t.impressions >= t.clicks &&
      (key === undefined ||
        (site && key === trafficKey(site, origin, urls, t))),
  )
  const endDate = comparable
    .flatMap((i) => (i.traffic ? [i.traffic.endDate] : []))
    .sort()
    .at(-1)
  const current = comparable.filter((i) => i.traffic?.endDate === endDate)
  // Different syncs can reread a revised Google window. Do not choose a
  // winner by issue ID when the same scoped traffic totals disagree.
  const totals = new Map<string, Issue['traffic']>()
  const conflicts = new Set<string>()
  for (const { trafficKey: key, traffic } of current) {
    if (!key || !traffic) continue
    const prior = totals.get(key)
    if (
      prior &&
      (traffic.clicks !== prior.clicks ||
        traffic.impressions !== prior.impressions)
    )
      conflicts.add(key)
    totals.set(key, traffic)
  }
  const matched = new Set(
    current.filter((i) => !i.trafficKey || !conflicts.has(i.trafficKey)),
  )
  const excluded = new Set(candidates.filter((i) => !matched.has(i)))
  return {
    scoped: issues.map((i) =>
      excluded.has(i) ? { ...i, traffic: undefined } : i,
    ),
    scope: {
      startDate: endDate ? addDays(endDate, -27) : null,
      endDate: endDate ?? null,
      matched: matched.size,
      excluded: excluded.size,
      missing: open.length - candidates.length,
      conflicting: current.length - matched.size,
      unverifiedScope: [...matched].filter((i) => i.trafficKey === undefined)
        .length,
    },
  }
}

function rankingCoverage(scope: ReturnType<typeof rankingScope>['scope']) {
  const reasons: string[] = []
  const notes = [
    RANK_FORMULA,
    'Click ranges illustrate a scenario using the finding family and affected pages. They cannot predict results.',
  ]
  if (scope.excluded)
    reasons.push(
      `Excluded traffic from ${scope.excluded} issues with old, mismatched or invalid observations. Run issues.sync to refresh the ledger.`,
    )
  if (scope.conflicting)
    reasons.push(
      `Conflicting Search Console counts affected ${scope.conflicting} issues on identical URL sets. Refresh these sources together before using their traffic.`,
    )
  if (scope.unverifiedScope)
    notes.push(
      `Legacy traffic for ${scope.unverifiedScope} issues lacks a stored property and URL fingerprint. Confirm scope or refresh with issues.sync.`,
    )
  if (scope.missing)
    reasons.push(
      `Traffic is unknown on ${scope.missing} actionable issues. Ranking uses the available issue evidence.`,
    )
  return { reasons, notes }
}

function learningNote(stats: ReturnType<typeof learningSample>['learning']) {
  const exclusions = [
    stats.excludedOverlap
      ? `${stats.excludedOverlap} with another recorded change on the same page`
      : '',
    stats.excludedUpdate
      ? `${stats.excludedUpdate} with a search update in the comparison`
      : '',
    stats.excludedScope
      ? `${stats.excludedScope} with a changed set of affected pages`
      : '',
  ].filter(Boolean)
  return exclusions.length
    ? `Ranking used ${stats.eligible} eligible past outcomes. Excluded from learning: ${exclusions.join(', ')}. The original measurements remain available.`
    : ''
}

async function nextReport(
  input: {
    project: string
    alternates?: number
    commercial?: CommercialInput
    format?: 'json' | 'markdown' | 'csv'
  },
  ctx: RunContext,
) {
  const store = storeOf(ctx)
  const project = await store.project(input.project)
  const profile = await loadProfile(store, input.project)
  const issues = await loadIssues(store, input.project)
  const { outcomes: past, learning } = learningSample(
    issues,
    profile.updateDates,
  )
  const caution = learningNote(learning)
  const cal = calibrate(past)
  const { scoped, scope } = rankingScope(issues, todayOf(ctx), project)
  const { reasons, notes } = rankingCoverage(scope)
  if (issues.some((i) => i.controlUrls?.length))
    notes.push(
      'For verified fixes with declared comparison pages, calibration uses the difference in percentage points at the latest eligible checkpoint. A missing or disputed comparison excludes that issue. Other fixes use seasonal or raw changes. No causal effect is assumed.',
    )
  const base = rankIssues(scoped, profile, cal)
  const comparison = input.commercial
    ? await prioritize(
        store,
        project,
        scoped,
        base,
        input.commercial,
        todayOf(ctx),
        scope.excluded > 0,
        confirmedFit(profile, project),
      )
    : undefined
  const ranked: PriorityRow[] = comparison?.ranked ?? base
  const commercial = comparison?.commercial
  const picks = ranked.slice(0, 1 + (input.alternates ?? 2))
  if (!issues.length)
    reasons.push('The ledger is empty. Run issues.sync first.')
  const [top, ...alts] = picks
  const line = (r: Ranked) =>
    `${r.code} on ${r.urls.slice(0, 3).join(', ')}${r.urls.length > 3 ? ` and ${r.urls.length - 3} more` : ''}. Change: ${r.change} Illustrative click scenario: ${r.expectedClicks ? `${r.expectedClicks.low} to ${r.expectedClicks.high} clicks per 28 days` : 'no range (insufficient comparable evidence)'}. Confidence ${r.confidence}, effort ${r.effort} (${r.effortLabel}). Verify: ${r.verification}`
  const actionSummary = top
    ? [
        `Work on this today: ${line(top)}`,
        `Why: ${top.why}`,
        ...alts.map((a, i) => `Alternate ${i + 1}: ${line(a)}`),
      ].join('\n\n')
    : issues.length
      ? 'No open, accepted or regressed issues in this ledger. Review the last sync and outstanding shipment checks before concluding work is complete.'
      : 'No evidence to rank yet. Confirm the project and run issues.sync to populate the empty ledger.'
  if (caution) notes.push(caution)
  const summary = [
    actionSummary,
    commercial && top ? explainDecision(commercial.decision, base) : '',
    caution,
    commercial
      ? `${commercial.snapshot} matched ${commercial.matched} of ${ranked.length} issues across ${commercial.pages} landing pages. ${commercial.reason}`
      : '',
    commercial && commercial.uniqueObserved !== null
      ? `Total across matched pages is ${commercial.uniqueObserved} ${commercial.unit}. Counted each page once. ${commercial.sharedPages === 1 ? 'One page has' : `${commercial.sharedPages} pages have`} multiple issues. Sum countOnce for the displayed rows. The full total can include pages outside this list.`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n')
  if (commercial) {
    if (commercial.customerFit)
      notes.push(
        'The same contact must meet both the industry and minimum stage rules. This is one industry-based screen for fit. Verify the broader buyer profile separately.',
      )
    if (commercial.metric === 'declining-pipeline') {
      notes.push(
        'A measured zero means the page did not meet all three criteria. Check the previous and current clicks, average positions and qualified open deal credit. This comparison does not predict lost revenue.',
      )
      if (commercial.excluded?.exposure)
        reasons.push(
          `Held ${commercial.excluded.exposure} issues in their original positions. Check for missing comparison rows or different click and impression counts in the issue ledger.`,
        )
    }
    if (commercial.excluded?.fit)
      reasons.push(
        `Held ${commercial.excluded.fit} issues in their original positions because the page had unresolved industry or stage evidence. Inspect qualifiedIcpUnknown in the saved cohort.`,
      )
    if (commercial.applied) notes.push(commercial.reason)
    else reasons.push(commercial.reason)
    if (commercial.applied && commercial.matched < ranked.length)
      reasons.push(
        'Some issues lacked comparable commercial evidence. Their original positions are unchanged.',
      )
  }
  const r = report(
    'issues.next',
    render(
      {
        project: input.project,
        today: top ?? null,
        alternates: alts,
        actionable: ranked.length,
        trafficScope: scope,
        pastOutcomes: past.length,
        learning,
        calibration: cal,
        formula: RANK_FORMULA,
        ...(commercial ? { commercial } : {}),
        summary,
      },
      input.format,
      picks.map((r) => ({
        ...rankRow(r),
        snapshot: commercial?.snapshot,
        metric: commercial?.metric,
        observed: r.commercialEvidence?.observed,
        landingPath: r.commercialEvidence?.landingPath,
        issuesOnPage: r.commercialEvidence?.issuesOnPage,
        countOnce: r.commercialEvidence?.countOnce,
        startDate: r.commercialEvidence?.startDate,
        endDate: r.commercialEvidence?.endDate,
        unit: r.commercialEvidence?.unit,
        baseRank: r.commercialEvidence?.baseRank,
        weight: r.commercialEvidence?.weight,
        weightedScore: r.commercialEvidence?.weightedScore,
        commercialRule: commercial?.reason,
        ...decisionColumns(commercial?.decision, r),
        qualifiedStage: commercial?.customerFit?.qualifiedStage,
        industryCount: commercial?.customerFit?.industryCount,
        fitFingerprint: commercial?.customerFit?.fingerprint,
        ...(commercial?.metric === 'declining-pipeline'
          ? {
              previousStartDate: commercial.previousWindow?.startDate,
              previousEndDate: commercial.previousWindow?.endDate,
              ...comparisonColumns(r.commercialEvidence?.comparison),
            }
          : {}),
      })),
      commercial
        ? [
            ...RANK_COLUMNS,
            'snapshot',
            'metric',
            'observed',
            'landingPath',
            'issuesOnPage',
            'countOnce',
            'startDate',
            'endDate',
            'unit',
            'baseRank',
            'weight',
            'weightedScore',
            'commercialRule',
            ...Object.keys(decisionColumns()),
            ...(commercial.metric === 'declining-pipeline'
              ? [
                  'previousStartDate',
                  'previousEndDate',
                  ...Object.keys(comparisonColumns(undefined)),
                ]
              : []),
            ...(commercial.customerFit
              ? ['qualifiedStage', 'industryCount', 'fitFingerprint']
              : []),
          ]
        : RANK_COLUMNS,
      summary,
    ),
    reasons,
    [],
    notes,
  )
  if (!issues.length) r.coverage.status = 'unavailable'
  return r
}

function savedEvidence(issue: Issue) {
  const pair = issue.alternate
  const baseline = pair ?? issue.canonicalCheck
  return baseline
    ? {
        sourceUrl: issue.url,
        baselineSnapshot: baseline.snapshot,
        ...(pair
          ? {
              language: pair.language,
              declarationChannel: pair.channel,
              target: pair.target,
            }
          : {}),
      }
    : {}
}

function checkpointRow(
  issue: Issue,
  cp: Checkpoint,
  conversionOnly: boolean,
  goal: OutcomeGoal | null | undefined,
  revision?: string,
) {
  const c = cp.conversion
  return {
    id: issue.id,
    code: issue.code,
    urls: issue.urls.join(' '),
    ...savedEvidence(issue),
    shippedAt: issue.shippedAt,
    day: cp.day,
    deployment: cp.deployment.status,
    deploymentDetail: cp.deployment.detail,
    verificationCrawlId: cp.deployment.crawlId ?? '',
    crawlCompletedAt: cp.deployment.crawlCompletedAt ?? '',
    verdict: cp.search?.verdict ?? '',
    metric: cp.search?.metric ?? '',
    changePct: cp.search?.changePct ?? '',
    yoyAdjustedPts: cp.search?.yearOverYear.adjustedChangePts ?? '',
    yoyNote: cp.search?.yearOverYear.note ?? cp.searchNote ?? '',
    controlUrls: issue.controlUrls?.join(' ') ?? '',
    controlStatus: cp.search?.control?.status ?? '',
    controlBefore: cp.search?.control?.beforeTotals?.[cp.search.metric] ?? '',
    controlAfter: cp.search?.control?.afterTotals?.[cp.search.metric] ?? '',
    controlChangePct: cp.search?.control?.changePct ?? '',
    differencePts: cp.search?.control?.differencePts ?? '',
    controlVerdict: cp.search?.control?.verdict ?? '',
    controlNote: cp.search?.control?.note ?? '',

    conversionOnly,
    eventProperty: c?.property ?? '',
    eventOrigin: c?.singleOrigin ?? '',
    eventScope: c
      ? goal && currentEvidence(issue, c, goal, revision)
        ? 'current'
        : 'historical'
      : '',
    eventName: c?.eventName ?? '',
    channel: c?.channel ?? '',
    beforeStart: c?.before.startDate ?? '',
    beforeEnd: c?.before.endDate ?? '',
    afterStart: c?.after.startDate ?? '',
    afterEnd: c?.after.endDate ?? '',
    eventsBefore: c?.before.count ?? '',
    eventsAfter: c?.after.count ?? '',
    eventDelta: c?.delta ?? '',
    eventChangePct: c?.changePct ?? '',
    eventNote: [c?.before.reason, c?.after.reason].filter(Boolean).join(' '),
  }
}
async function outcomesReport(
  input: {
    project: string
    ids?: string[]
    minImpressions?: number
    minClicks?: number
    verificationCrawlId?: string
    recheckMissingEvents?: boolean
    recheckControls?: boolean
    thresholdPct?: number
    outcomeGoal?: OutcomeGoal | null
    maxPages?: number
    record?: boolean
    format?: 'json' | 'markdown' | 'csv'
  },
  ctx: RunContext,
) {
  const store = storeOf(ctx)
  const selection = await store.projectState(input.project)
  const { project } = selection
  const profile = await loadProfile(store, input.project)
  const guard = {
    minImpressions: input.minImpressions ?? NOISE_GUARD.minImpressions,
    minClicks: input.minClicks ?? NOISE_GUARD.minClicks,
    thresholdPct: input.thresholdPct ?? NOISE_GUARD.thresholdPct,
  }
  const today = todayOf(ctx)
  const at = nowOf(ctx)
  const record = input.record !== false
  const reasons: string[] = [
    NOISE_RULE,
    'Timing is not proof of cause: seasonality, other site changes, tracking and results-page layout also move these numbers.',
    `Checkpoints are reported only once ship date + N days is on or before ${addDays(today, -3)} (Search Console lags about three days).`,
  ]
  if (!profile.updateDates.length)
    reasons.push(
      'GWG SEO does not ship a list of Google updates. Add the update dates you know to the profile (updateDates) to have them flagged on overlapping windows.',
    )
  const goal =
    input.outcomeGoal === undefined ? profile.outcomeGoal : input.outcomeGoal
  const approval = checkpointStatus(selection, profile)
  const implicit = input.outcomeGoal === undefined
  const paused = implicit && approval.state === 'paused'
  const checkScope = measurementGuard(store, selection, profile)
  const tracker =
    goal && !paused && matchesProject(goal, project)
      ? conversionCheckpoints(
          goal,
          scopedAnalytics(ctx, checkScope),
          at,
          reasons,
          checkScope,
          input.recheckMissingEvents,
          selection.revision,
        )
      : undefined
  const refusal = paused
    ? approval.message + ' ' + approval.nextStep
    : wrongGoal
  if (goal && !tracker) reasons.push(refusal)
  if (tracker)
    reasons.push(
      'GA4 uses exact event occurrences in Organic Search sessions on the affected landing paths. Repeats count. The GA4 reporting time zone can differ from Search Console. No lead, revenue or causal lift is inferred.',
    )
  const want = input.ids ? new Set(input.ids) : undefined
  const all = await loadIssues(store, input.project)
  const shipped = all.filter(
    (i) =>
      i.shippedAt &&
      (!want || want.has(i.id)) &&
      ['shipped', 'verified', 'regressed'].includes(i.status),
  )
  const technicalDue = shipped.filter(
    (i) =>
      (i.alternate || i.canonicalCheck) &&
      dueCheckpoints(i.shippedAt as string, today).some(
        (day) => !i.checkpoints.some((cp) => cp.day === day && !cp.retry),
      ),
  )
  const checks = await technicalChecks(
    store,
    project,
    technicalDue,
    at,
    input.verificationCrawlId,
  )
  if (checks.size)
    reasons.push(
      'Saved crawl checks are observations at capture time. A later crawl can cover several elapsed checkpoints. It does not establish when the fix first appeared.',
    )
  const controlled = shipped.some((i) => i.controlUrls?.length)
  const ledger = shipmentLedger(all)
  const controlUpdates: {
    id: string
    day: number
    control: ControlComparison
  }[] = []
  if (controlled)
    reasons.push(
      'Comparison pages were declared unchanged at shipment. Differences subtract pooled control growth from the affected percentage change. An incomplete comparison is excluded from learning. Check for unrecorded edits before interpreting any difference.',
    )
  const site = project.searchConsoleSite
  if (!site)
    reasons.push('No Search Console property: search impact was not measured.')
  const pages = site ? pageFetcher(ctx, site) : undefined
  let audit: Promise<Report | undefined> | undefined
  const auditOnce = () => {
    audit ??= runSource(
      'site.seo-audit',
      { url: project.url, maxPages: input.maxPages ?? 10 },
      ctx,
    ).catch((e) => {
      reasons.push(`Deployment re-check failed: ${failure(e).message}`)
      return undefined
    })
    return audit
  }
  let inspect: Promise<Report | undefined> | undefined
  const inspectOnce = (urls: string[]) => {
    inspect ??= site
      ? runSource(
          'index.inspect',
          { site, urls: [...new Set(urls)].slice(0, 100), maxUrls: 100 },
          ctx,
        ).catch((e) => {
          reasons.push(`Index re-check failed: ${failure(e).message}`)
          return undefined
        })
      : Promise.resolve(undefined)
    return inspect
  }
  const indexUrls = shipped
    .filter(
      (i) =>
        i.source === 'index.inspect' &&
        i.code === 'not-indexed' &&
        dueCheckpoints(i.shippedAt as string, today).some(
          (n) => !i.checkpoints.some((c) => c.day === n && !c.retry),
        ),
    )
    .flatMap((i) => i.urls)
  if (new Set(indexUrls).size > 100)
    reasons.push(
      'URL Inspection is capped at 100 URLs. Remaining checks stay pending. Select a smaller set with ids.',
    )
  const rows: Record<string, unknown>[] = []
  const findings: Finding[] = []
  const results: unknown[] = []
  for (const issue of shipped) {
    const shippedAt = issue.shippedAt as string
    const display = (cp: Checkpoint) =>
      cp.conversion
        ? {
            ...cp,
            eventScope:
              tracker &&
              goal &&
              currentEvidence(issue, cp.conversion, goal, selection.revision)
                ? 'current'
                : 'historical',
          }
        : cp
    const done = new Set(
      issue.checkpoints.filter((c) => !c.retry).map((c) => c.day),
    )
    const due = dueCheckpoints(shippedAt, today).filter((n) => !done.has(n))
    const next = [7, 28, 56, 90].find(
      (n) => addDays(shippedAt, n) > addDays(today, -3),
    )
    // Backfill or retry Analytics independently. Do not change the original
    // Search Console computation time or re-run a completed deployment check.
    const backfills: Checkpoint[] = []
    if (tracker) {
      const eligible = dueCheckpoints(shippedAt, today)
      for (const cp of issue.checkpoints) {
        if (
          !cp.retry &&
          eligible.includes(cp.day) &&
          (await tracker.enrich(issue, cp))
        )
          backfills.push(cp)
      }
    }
    // Recheck only an incomplete comparison. Preserve the original target,
    // seasonal and deployment results, including the original observation time.
    const revised = new Set<Checkpoint>()
    if (input.recheckControls && issue.controlUrls && pages && site) {
      for (const cp of issue.checkpoints) {
        const search = cp.search
        if (
          !search?.control?.retry ||
          !dueCheckpoints(shippedAt, today).includes(cp.day)
        )
          continue
        try {
          const pair = await Promise.all([
            pages(search.before),
            pages(search.after),
          ])
          search.control = compareControls(
            issue,
            search,
            cp.thresholds ?? guard,
            ledger,
            site,
            pair,
            at,
          )
          controlUpdates.push({
            id: issue.id,
            day: cp.day,
            control: search.control,
          })
          if (!cp.retry) {
            revised.add(cp)
            if (!backfills.includes(cp)) backfills.push(cp)
          }
        } catch (e) {
          reasons.push(
            `Could not recheck comparison pages for ${issue.id} at day ${cp.day} (${failure(e).code}). The original evidence remains unchanged.`,
          )
        }
      }
    }
    for (const cp of backfills) {
      rows.push({
        ...checkpointRow(
          issue,
          cp,
          !revised.has(cp),
          tracker ? goal : null,
          selection.revision,
        ),
        controlRecheck: revised.has(cp),
      })
    }
    if (!due.length) {
      if (record && backfills.length) {
        if (tracker) await checkScope()
        await saveIssue(store, issue)
      }
      results.push({
        id: issue.id,
        ...savedEvidence(issue),
        status: issue.status,
        shippedAt,
        newCheckpoints: [],
        checkpoints: issue.checkpoints.map(display),
        nextCheckpoint: next
          ? { day: next, availableFrom: addDays(shippedAt, next + 3) }
          : null,
      })
      continue
    }
    // Deployment: re-run the check that raised the finding, once per run.
    let deployment: Checkpoint['deployment'] = {
      status: 'not-web-checkable',
      detail:
        'This finding comes from search data; the fix itself cannot be confirmed by fetching the page. Judge it by the search outcome.',
    }
    const technical = checks.get(issue.id)
    if (technical)
      deployment = {
        status: 'not-checked',
        detail: 'No eligible follow-up capture for this window.',
      }
    else if (
      issue.source === 'site.hreflang' ||
      issue.source === 'site.canonicals'
    )
      deployment = {
        status: 'not-web-checkable',
        detail:
          'This older or live snapshot lacks a saved crawl row. Compare a new saved crawl explicitly.',
      }
    else if (issue.source === 'site.seo-audit')
      deployment = auditDeployment(await auditOnce(), issue)
    else if (issue.source === 'index.inspect' && issue.code === 'not-indexed') {
      const inspection = await inspectOnce(indexUrls)
      const r =
        inspection?.coverage.status === 'unavailable' ? undefined : inspection
      const results =
        (
          r?.data as
            | {
                results?: {
                  url: string
                  verdict: string
                  coverageState: string
                  lastCrawlTime?: string
                }[]
              }
            | undefined
        )?.results ?? []
      const matching = results.filter(
        (x) =>
          issue.urls.includes(x.url) &&
          ['PASS', 'FAIL', 'NEUTRAL'].includes(x.verdict) &&
          freshInspection(x.lastCrawlTime, issue, x.verdict !== 'PASS', at),
      )
      const bad = matching.filter((x) => x.verdict !== 'PASS')
      if (bad.length)
        deployment = {
          status: 'fix-not-deployed',
          detail: `The latest available inspection still reports an index problem on ${bad.map((x) => x.url).join(', ')}. Inspect the page live before drawing conclusions.`,
        }
      else if (
        !issue.urls.length ||
        !issue.urls.every((url) => matching.some((x) => x.url === url))
      )
        deployment = {
          status: 'not-checked',
          detail: site
            ? 'Inspection lacked a usable verdict for some URLs or predates shipment. Retry after a recrawl.'
            : 'No Search Console property on the project. Restore the matching property before checking index status.',
        }
      else
        deployment = {
          status: 'deployed',
          detail:
            'The latest inspection reports PASS for every affected URL. This verifies index status only, not the code change.',
        }
    }
    const fresh: Checkpoint[] = []
    for (const n of due) {
      const prior = issue.checkpoints.find((c) => c.day === n && c.retry)
      const current = technical?.(n) ?? deployment
      if (technical && current.status !== 'not-checked') deployment = current
      const cp: Checkpoint = {
        day: n,
        computedAt: at,
        deployment: current,
        thresholds: guard,
      }
      if (prior?.conversion) cp.conversion = prior.conversion
      if (tracker) await tracker.enrich(issue, cp)
      if (prior?.search) {
        cp.search = prior.search
        cp.thresholds = prior.thresholds
      } else if (pages) {
        const w = outcomeWindows(shippedAt, n)
        const ly = {
          before: {
            startDate: addDays(w.before.startDate, -364),
            endDate: addDays(w.before.endDate, -364),
          },
          after: {
            startDate: addDays(w.after.startDate, -364),
            endDate: addDays(w.after.endDate, -364),
          },
        }
        try {
          const [b, a] = await Promise.all([pages(w.before), pages(w.after)])
          const bt = pick(b.rows, issue.urls),
            atot = pick(a.rows, issue.urls)
          const v = verdict(bt, atot, guard)
          let yoy: NonNullable<Checkpoint['search']>['yearOverYear']
          try {
            const [lb, la] = await Promise.all([
              pages(ly.before),
              pages(ly.after),
            ])
            yoy = yearAdjust(
              v,
              pick(lb.rows, issue.urls),
              pick(la.rows, issue.urls),
              guard,
            )
          } catch (e) {
            yoy = {
              available: false,
              note: `Year-earlier data could not be read (${failure(e).message}), so no seasonal adjustment was made.`,
            }
          }
          const caveats = profile.updateDates
            .filter(
              (u) => u.date >= w.before.startDate && u.date <= w.after.endDate,
            )
            .map(
              (u) =>
                `A search update you listed (${u.name ?? 'unnamed'}, ${u.date}) falls inside these windows; part of the change may be the update.`,
            )
          cp.search = {
            before: w.before,
            after: w.after,
            metric: v.metric,
            beforeTotals: {
              clicks: bt.clicks,
              impressions: bt.impressions,
              position: bt.position,
            },
            afterTotals: {
              clicks: atot.clicks,
              impressions: atot.impressions,
              position: atot.position,
            },
            changePct: v.changePct,
            verdict: v.verdict,
            yearOverYear: yoy,
            caveats,
          }
          if (issue.controlUrls && site)
            cp.search.control = compareControls(
              issue,
              cp.search,
              guard,
              ledger,
              site,
              [b, a],
              at,
            )
        } catch (e) {
          cp.searchNote = `Search Console could not be read: ${failure(e).message}`
          cp.retry = true
        }
      } else cp.searchNote = 'No Search Console property on the project.'
      if (
        cp.deployment.status === 'not-checked' &&
        issue.code !== 'audit-redirects'
      )
        cp.retry = true
      if (cp.retry)
        reasons.push(
          technical
            ? 'Pending technical checkpoints require an eligible saved crawl with the original evidence. Inspect deployment.detail and rerun issues.outcomes.'
            : 'Incomplete checkpoints remain pending. Rerun issues.outcomes with the missing data or a larger audit sample.',
        )
      fresh.push(cp)
    }
    const before = issue.status
    if (record) {
      issue.checkpoints = [
        ...issue.checkpoints.filter((c) => !fresh.some((n) => n.day === c.day)),
        ...fresh,
      ].sort((a, b) => a.day - b.day)
      const mv = (to: IssueStatus, reason: string) => {
        issue.history.push({ at, from: issue.status, to, reason })
        issue.status = to
      }
      if (
        deployment.status === 'fix-not-deployed' &&
        issue.status === 'verified'
      )
        mv('regressed', 'deployment re-check reproduces the finding')
      else if (issue.status === 'shipped' && deployment.status === 'deployed')
        mv('verified', 'deployment re-check no longer reproduces the finding')
      if (tracker) await checkScope()
      await saveIssue(store, issue)
    }
    for (const cp of fresh) {
      rows.push(
        checkpointRow(
          issue,
          cp,
          false,
          tracker ? goal : null,
          selection.revision,
        ),
      )
      if (cp.search?.verdict === 'worse')
        findings.push(
          finding(
            'outcome-worse',
            issue.urls[0] ?? issue.url,
            `${cp.day} days after shipping ${issue.code}, ${cp.search.metric} changed ${cp.search.changePct}% on the affected URLs.`,
            'Compare the live page with the version before the change, then check search.page-queries for the URLs to see which queries moved.',
          ),
        )
    }
    if (deployment.status === 'fix-not-deployed')
      findings.push(
        finding(
          'fix-not-deployed',
          issue.urls[0] ?? issue.url,
          `Issue ${issue.id} was marked shipped on ${shippedAt}, but ${deployment.detail}`,
          'Check that the change reached production (cache, CDN, template build), then re-run issues.outcomes.',
          'error',
        ),
      )
    results.push({
      id: issue.id,
      ...savedEvidence(issue),
      code: issue.code,
      statusBefore: before,
      status: issue.status,
      shippedAt,
      newCheckpoints: fresh.map(display),
      nextCheckpoint: fresh.some((c) => c.retry)
        ? {
            day: fresh.find((c) => c.retry)?.day,
            availableFrom: today,
            retry: true,
          }
        : next
          ? { day: next, availableFrom: addDays(shippedAt, next + 3) }
          : null,
    })
  }
  const searchRows = rows.filter((r) => !r.conversionOnly && !r.controlRecheck)
  const controlRows = rows.filter((r) => r.controlUrls && !r.conversionOnly)
  const controlSummary = controlled
    ? {
        available: controlRows.filter((r) => r.controlStatus === 'available')
          .length,
        unavailable: controlRows.filter(
          (r) => r.controlStatus === 'unavailable',
        ).length,
        unmeasured: controlRows.filter((r) => !r.controlStatus).length,
        rechecked: controlUpdates.length,
      }
    : undefined
  const converted =
    tracker?.updates.filter((r) => r.conversion.delta !== null).length ?? 0
  const goalSummary = tracker
    ? ` ${converted} of ${tracker.updates.length} organic event checks have both windows. Repeat events count. Timing alone cannot establish cause.`
    : goal
      ? ` ${refusal}`
      : ''
  const retryCount = results.reduce<number>(
    (n, item) =>
      n +
      (item as { newCheckpoints: Checkpoint[] }).newCheckpoints.filter(
        (c) => c.retry,
      ).length,
    0,
  )
  const summary = shipped.length
    ? `${shipped.length} shipped issues reviewed. ${searchRows.length - retryCount} completed checkpoints, ${retryCount} pending. Search observations including pending checks showed ${searchRows.filter((r) => r.verdict === 'improved').length} improved, ${searchRows.filter((r) => r.verdict === 'worse').length} worse, ${searchRows.filter((r) => r.verdict === 'no clear change').length} no clear change, ${findings.filter((f) => f.code === 'fix-not-deployed').length} not deployed.` +
      goalSummary +
      (controlSummary
        ? ` Control comparisons this run: ${controlSummary.available} available, ${controlSummary.unavailable} withheld, ${controlSummary.unmeasured} without search measurements.`
        : '')
    : 'No shipped issues to check. Mark a fix with issues.update action ship.'
  const r = report(
    'issues.outcomes',
    render(
      {
        project: input.project,
        today,
        guard,
        recorded: record,
        checkpointStatus: approval,
        checkpointMode: !tracker ? 'none' : implicit ? 'saved' : 'one-run',
        issues: results,
        ...(controlSummary ? { controlSummary, controlUpdates } : {}),
        ...(tracker
          ? {
              conversionUpdates: tracker.updates,
              conversionWindows: tracker.windows(),
            }
          : {}),
        summary,
      },
      input.format,
      rows,
      [
        'id',
        'code',
        'urls',
        'shippedAt',
        'day',
        'deployment',
        ...(shipped.some((i) => i.alternate || i.canonicalCheck)
          ? [
              'sourceUrl',
              'baselineSnapshot',
              'language',
              'declarationChannel',
              'target',
              'deploymentDetail',
              'verificationCrawlId',
              'crawlCompletedAt',
            ]
          : []),
        'verdict',
        'metric',
        'changePct',
        'yoyAdjustedPts',
        'yoyNote',
        ...(controlled
          ? [
              'controlUrls',
              'controlStatus',
              'controlBefore',
              'controlAfter',
              'controlChangePct',
              'differencePts',
              'controlVerdict',
              'controlNote',
              'controlRecheck',
            ]
          : []),
        ...(tracker || rows.some((row) => row.eventName)
          ? [
              'conversionOnly',
              'eventScope',
              'eventProperty',
              'eventOrigin',
              'eventName',
              'channel',
              'beforeStart',
              'beforeEnd',
              'afterStart',
              'afterEnd',
              'eventsBefore',
              'eventsAfter',
              'eventDelta',
              'eventChangePct',
              'eventNote',
            ]
          : []),
      ],
      summary,
    ),
    reasons,
    findings,
  )
  if (tracker) await checkScope()
  if (!shipped.length) r.coverage.status = 'unavailable'
  return r
}

async function progressReport(
  input: {
    project: string
    days?: number
    notify?: boolean
    format?: 'json' | 'markdown' | 'csv'
  },
  ctx: RunContext,
) {
  const store = storeOf(ctx)
  const selection = await store.projectState(input.project)
  const { project } = selection
  const profile = await loadProfile(store, input.project)
  const issues = await loadIssues(store, input.project)
  const days = input.days ?? 7
  const now = ctx.now ?? new Date()
  const since = new Date(now.getTime() - days * 86_400_000).toISOString()
  const { scoped, scope } = rankingScope(issues, todayOf(ctx), project)
  const { reasons, notes } = rankingCoverage(scope)
  const previous = scheduledEvidence(ctx)?.previous
  const staleLedger =
    previous?.some(
      (s) =>
        s.report === 'issues.sync' &&
        s.status !== 'complete' &&
        s.status !== 'partial',
    ) ?? false
  if (previous?.some((s) => s.status !== 'complete'))
    reasons.push(
      'Preceding scheduled reports were incomplete. Check the sync and due outcomes before interpreting activity or the current priority.',
    )
  if (!issues.length)
    reasons.push('The ledger is empty. Run issues.sync first.')
  const moved = (to: IssueStatus) =>
    issues.filter((i) =>
      i.history.some(
        (h) => h.at >= since && h.at <= now.toISOString() && h.to === to,
      ),
    ).length
  const activity = {
    opened: issues.filter((i) =>
      i.history.some(
        (h) =>
          h.at >= since &&
          h.at <= now.toISOString() &&
          h.to === 'open' &&
          h.from === null,
      ),
    ).length,
    shipped: moved('shipped'),
    verified: moved('verified'),
    regressed: moved('regressed'),
    resolvedObserved: moved('resolved-observed'),
    dismissed: moved('dismissed'),
  }
  const outcomes = issues.flatMap((i) =>
    i.checkpoints
      .filter(
        (c) =>
          c.computedAt >= since &&
          c.computedAt <= now.toISOString() &&
          !c.retry,
      )
      .map((c) => ({
        id: i.id,
        code: i.code,
        day: c.day,
        verdict: c.search?.verdict ?? null,
        ...(c.search?.control ? { control: c.search.control } : {}),
        deployment: c.deployment.status,
      })),
  )
  const controls = outcomes.flatMap((o) => (o.control ? [o.control] : []))
  const available = controls.filter((c) => c.status === 'available')
  const controlSummary = controls.length
    ? {
        available: available.length,
        unavailable: controls.length - available.length,
        improved: available.filter((c) => c.verdict === 'improved').length,
        worse: available.filter((c) => c.verdict === 'worse').length,
        noClearChange: available.filter((c) => c.verdict === 'no clear change')
          .length,
      }
    : undefined
  if (controlSummary?.unavailable)
    reasons.push(
      'Some comparison pages lack usable evidence or had a recorded change. Inspect the control note on each checkpoint.',
    )
  const approval = checkpointStatus(selection, profile)
  if (approval.state === 'paused')
    reasons.push(approval.message + ' ' + approval.nextStep)
  let excludedConversionChecks = 0
  const eventChecks = issues.flatMap((issue) =>
    issue.checkpoints.flatMap((cp) => {
      const c = cp.conversion
      if (!c || !(c.computedAt >= since && c.computedAt <= now.toISOString()))
        return []
      if (
        approval.state !== 'active' ||
        !profile.outcomeGoal ||
        !currentEvidence(issue, c, profile.outcomeGoal, selection.revision)
      ) {
        excludedConversionChecks++
        return []
      }
      return [{ id: issue.id, day: cp.day, conversion: c }]
    }),
  )
  const { outcomes: past, learning } = learningSample(
    issues,
    profile.updateDates,
  )
  const caution = learningNote(learning)
  if (caution) notes.push(caution)
  const top = rankIssues(scoped, profile, calibrate(past)).slice(0, 3)
  const baseline = profile.baseline
  let compare: Record<string, unknown> | null = null
  if (baseline?.search && !project.searchConsoleSite)
    reasons.push(
      'The baseline Search Console property is missing. Restore it before comparing search totals.',
    )
  if (baseline?.search && project.searchConsoleSite) {
    try {
      if (project.searchConsoleSite !== baseline.search.site)
        throw new GwgError(
          'PROPERTY_CHANGED',
          'The saved property changed. Capture a new baseline.',
        )
      const w = resolveWindow({}, ctx, baseline.search.window.days)
      const f = await fetchRows(ctx, {
        site: project.searchConsoleSite,
        window: w,
        dimensions: ['date'],
        maxRows: 500,
      })
      notes.push(...f.notes)
      reasons.push(...f.gaps)
      if (!f.rows.length)
        throw new GwgError(
          'NO_DATA',
          'No daily rows were returned. This comparison is unavailable.',
        )
      if (!completeDays(f.rows, w))
        throw new GwgError(
          'ROW_MISSING',
          'Expected one row for every date in the window. No comparison was inferred.',
        )
      const independent = w.startDate > baseline.search.window.endDate
      if (!independent)
        reasons.push(
          'The current window overlaps or precedes the baseline. Compare again after a full later window.',
        )
      const t = totals(f.rows)
      const pct = (a: number, b: number) =>
        independent && b ? Math.round(((a - b) / b) * 1000) / 10 : null
      compare = {
        kind: 'search',
        baseline: { window: baseline.search.window, ...baseline.search.totals },
        now: { window: w, clicks: t.clicks, impressions: t.impressions },
        clicksPct: pct(t.clicks, baseline.search.totals.clicks),
        impressionsPct: pct(t.impressions, baseline.search.totals.impressions),
      }
    } catch (e) {
      reasons.push(`Search Console comparison failed: ${failure(e).message}`)
    }
  } else if (baseline?.audit) {
    const last = profile.lastAudit
    const newer =
      last &&
      Date.parse(last.at) > Date.parse(baseline.capturedAt) &&
      Date.parse(last.at) <= now.getTime()
    const matched =
      newer &&
      baseline.audit.projectUrl === project.url &&
      last.projectUrl === project.url &&
      last.url === baseline.audit.url &&
      last.maxPages === baseline.audit.maxPages &&
      !!last.sampleKey &&
      last.sampleKey === baseline.audit.sampleKey &&
      !staleLedger
    reasons.push(
      'Audit scores cover the sampled URLs only. A change cannot establish a sitewide improvement or regression.',
    )
    compare = {
      kind: 'audit',
      baseline: { at: baseline.capturedAt, score: baseline.audit.score },
      now: matched ? { at: last.at, score: last.score } : null,
      change: matched ? last.score - baseline.audit.score : null,
    }
    if (!newer)
      reasons.push(
        'No later audit is available. Run issues.sync to refresh the score.',
      )
    else if (!matched)
      reasons.push(
        'Audit URLs, page limits, usable samples or scored checks differ, are stale or are unknown. Capture a baseline and sync with the same settings.',
      )
  } else
    reasons.push(
      'No baseline captured. Run project.baseline once to compare against it.',
    )
  let goal: Record<string, unknown> | undefined
  const checkScope = measurementGuard(store, selection, profile)
  let goalText = ''
  if (project.analyticsProperty && project.conversionEvent) {
    const endDate = addDays(todayOf(ctx), -3)
    const startDate = addDays(endDate, 1 - days)
    const name = project.conversionEvent
    const label = project.conversionLabel ?? name
    goal = {
      property: project.analyticsProperty,
      eventName: name,
      label,
      startDate,
      endDate,
      observed: false,
      count: null,
      keyEvents: null,
    }
    await checkScope()
    try {
      const observed = await conversions.run(
        {
          property: project.analyticsProperty,
          eventName: name,
          summaryOnly: true,
          startDate,
          endDate,
        },
        scopedAnalytics(ctx, checkScope),
      )
      const d = observed.data as {
        observed: boolean
        totals: { count: number | null; keyEvents: number | null }
        thresholded: boolean
        rowCountKnown: boolean
        sampled: boolean
        truncated: boolean
        groupedOther: boolean
      }
      const limited =
        !d.rowCountKnown ||
        d.thresholded ||
        d.sampled ||
        d.truncated ||
        d.groupedOther
      goal = {
        ...goal,
        observed: d.observed,
        count: d.totals.count,
        keyEvents: d.totals.keyEvents,
        limited,
        rowCountKnown: d.rowCountKnown,
      }
      goalText = `GA4 ${label} (${startDate} to ${endDate}): ${d.totals.count ?? 'unknown'} occurrences across all channels${limited ? ' in limited rows' : ''}. Repeat actions can count more than once.`
      reasons.push(...coverageGaps(observed.coverage))
      notes.push(...(observed.coverage.notes ?? []))
    } catch {
      goalText = `GA4 ${label} could not be checked. The last saved event remains unchanged.`
      reasons.push(
        'GA4 event coverage is unavailable. Check access and retry analytics.conversions.',
      )
    }
  } else if (project.analyticsProperty) {
    reasons.push(
      `Which GA4 event records a successful business action? Choose one with gwg-seo project conversions ${project.name}.`,
    )
  }
  // Keep this outside the provider failure handler. An outdated weekly
  // choice or approval invalidates the summary, including its notification.
  await checkScope()
  const open = issues.filter((i) =>
    ['open', 'accepted', 'regressed'].includes(i.status),
  ).length
  const cmpText = !compare
    ? 'no baseline comparison'
    : compare.kind === 'search'
      ? `clicks ${(compare.baseline as { clicks: number }).clicks} to ${(compare.now as { clicks: number }).clicks} (${compare.clicksPct === null ? 'percentage unavailable' : `${String(compare.clicksPct)}%`}) versus baseline`
      : !compare.now
        ? 'no comparable follow-up audit'
        : `audit score ${(compare.baseline as { score: number }).score} to ${(compare.now as { score: number } | null)?.score ?? 'n/a'}`
  const summary = [
    !issues.length
      ? `No ledger activity is available. Run issues.sync before drawing conclusions. Baseline review found ${cmpText}.`
      : `Last ${days} days for ${input.project}: ${staleLedger ? 'The scheduled sync failed. Historical ledger activity only. ' : reasons.length ? 'Partial coverage. ' : ''}${activity.opened} opened, ${activity.shipped} shipped, ${activity.verified} verified, ${activity.regressed} regressed, ${activity.resolvedObserved} no longer reported. ${outcomes.length} outcome checkpoints reached. ${open} actionable issues; ${cmpText}.`,
    ...(controlSummary
      ? [
          `Compared with declared control pages, ${controlSummary.improved} checkpoints improved, ${controlSummary.worse} lagged and ${controlSummary.noClearChange} showed no clear difference. ${controlSummary.unavailable} withheld. Shared windows and pages can overlap. These differences cannot establish cause.`,
        ]
      : []),
    ...(caution ? [caution] : []),
    ...(goalText ? [goalText] : []),
    ...(project.analyticsProperty || approval.state === 'paused'
      ? [
          approval.message,
          ...(approval.state === 'paused' ? [approval.nextStep] : []),
        ]
      : []),
    ...(excludedConversionChecks
      ? [
          `Excluded ${excludedConversionChecks} recent organic checks outside the current approval or page scope. Their measurements remain in the issue history.`,
        ]
      : []),
    ...(eventChecks.length
      ? [
          `${eventChecks.filter((r) => r.conversion.delta !== null).length} of ${eventChecks.length} recent organic event checks include both windows. Overlapping pages or periods can count the same action more than once. Review each fix separately.`,
        ]
      : []),
    ...top.map(
      (t) =>
        `${t.rank}. ${t.code} on ${t.urls[0] ?? ''} (score ${t.score}): ${t.change}`,
    ),
  ].join('\n')
  let webhook: Awaited<ReturnType<typeof postWebhook>> | undefined
  if (
    input.notify &&
    profile.webhookUrl &&
    !(await webhookAllowed(ctx, input.project, profile.webhookUrl))
  )
    reasons.push(
      'Notification settings changed during the run. No summary was sent.',
    )
  else if (input.notify && profile.webhookUrl) {
    await checkScope()
    webhook = await postWebhook(
      profile.webhookUrl,
      {
        type: 'gwg-seo.progress',
        project: input.project,
        generatedAt: now.toISOString(),
        days,
        coverage: webhookCoverage(
          reasons,
          !issues.length,
          'Check the issue ledger, baseline and outcome windows in reporting.progress.',
        ),
        ...(previous ? { previous } : {}),
        activity: issues.length ? activity : null,
        outcomes: issues.length ? outcomes.length : null,
        open: issues.length && !staleLedger ? open : null,
        baseline: compare,
        next: (staleLedger ? [] : top).map((t) => ({
          id: t.id,
          code: safeCode(t.code),
          urls: t.urls.map(redactUrl),
          score: t.score,
        })),
      },
      ctx,
    )
  }
  if (webhook && !webhook.delivered)
    reasons.push(webhook.error ?? 'Webhook delivery failed.')
  if (input.notify && !profile.webhookUrl)
    reasons.push(
      'notify was set but the profile has no webhookUrl; nothing was sent.',
    )
  const r = report(
    'reporting.progress',
    render(
      {
        project: input.project,
        since,
        days,
        activity,
        outcomes,
        ...(controlSummary ? { controlSummary } : {}),
        open,
        next: top,
        learning,
        trafficScope: scope,
        checkpointStatus: approval,
        excludedConversionChecks,
        ...(goal ? { conversionGoal: goal } : {}),
        ...(eventChecks.length ? { conversionChecks: eventChecks } : {}),
        baseline: compare,
        webhook: webhook ?? null,
        summary,
      },
      input.format,
      top.map(rankRow),
      RANK_COLUMNS,
      summary,
    ),
    reasons,
    [],
    notes,
  )
  if (!issues.length) r.coverage.status = 'unavailable'
  return r
}

export const reports = [
  define({
    id: 'project.profile',
    category: 'reporting',
    requires: ['snapshots'],
    description:
      'Save project goals, ideal customers, offerings, competitors, page values, brand terms, update dates and an optional alert webhook locally. Define target CRM industries and a minimum lifecycle stage separately.',
    schema: z.strictObject({
      project: projectName,
      action: z
        .enum(['view', 'set'])
        .optional()
        .describe('Default view; set merges the fields you pass'),
      goals: z.array(text).max(20).optional(),
      idealCustomers: z.array(text).max(20).optional(),
      customerFit: customerFitSchema
        .nullable()
        .optional()
        .describe(
          'Explicit minimum stage and target industries for qualified-icp. Use action set to save locally. Pass null to clear. No provider requests.',
        ),
      offerings: z
        .array(
          z.strictObject({
            name: z.string().min(1).max(200),
            priority: z
              .number()
              .min(0)
              .max(1_000_000_000)
              .optional()
              .describe('Relative value, same unit as page values'),
            pages: z
              .array(z.string().min(1).max(2048))
              .max(50)
              .optional()
              .describe('URLs or /path/* patterns for this offering'),
          }),
        )
        .max(50)
        .optional(),
      competitors: z
        .array(z.string().min(3).max(253))
        .max(30)
        .optional()
        .describe('Competitor domains'),
      conversionPages: z.array(pageRule).max(100).optional(),
      highValuePages: z.array(pageRule).max(100).optional(),
      brandTerms: z.array(z.string().min(1).max(100)).max(50).optional(),
      updateDates: z
        .array(
          z.strictObject({
            date: calendarDay,
            name: z.string().min(1).max(120).optional(),
          }),
        )
        .max(100)
        .optional()
        .describe(
          'Search update dates you know about; flagged on overlapping outcome windows',
        ),
      outcomeGoal: outcomeGoalSchema,
      scheduledNotifications: z
        .boolean()
        .optional()
        .describe(
          'Allow scheduled jobs to send alerts and weekly totals to this webhook. Defaults to false. Changing the URL resets consent.',
        ),
      webhookUrl: z
        .string()
        .url()
        .max(2048)
        .nullable()
        .optional()
        .describe(
          'HTTPS endpoint for alerts and weekly progress; null removes it',
        ),
      format,
    }),
    run: profileReport,
  }),
  define({
    id: 'project.baseline',
    category: 'reporting',
    requires: ['snapshots', 'google-search-console', 'web'],
    description:
      'Capture a dated baseline for a saved project: Search Console totals and conversion page clicks when a property is configured, otherwise the scored web audit. Later progress reports compare against it.',
    schema: z.strictObject({
      project: projectName,
      startDate: calendarDay
        .optional()
        .describe('Defaults to 28 days ending 3 days ago'),
      endDate: calendarDay.optional(),
      audit: z
        .boolean()
        .optional()
        .describe(
          'Also run the scored web audit when Search Console is configured',
        ),
      maxPages: z.number().int().min(1).max(50).optional(),
      format,
    }),
    run: baselineReport,
  }),
  define({
    id: 'issues.sync',
    category: 'reporting',
    requires: ['web', 'snapshots'],
    description:
      'Maintain a local issue ledger with web, search and index checks. Import saved report batches with snapshots and sources set to an empty list. Imports open new issues only. Explicit rechecks can close or reopen them.',
    schema: z
      .strictObject({
        project: projectName,
        sources: z
          .array(z.enum(SOURCES))
          .max(3)
          .optional()
          .describe(
            'Default: audit plus search and index checks where configured. Use [] with snapshots to import offline.',
          ),
        watchCanonicals: z
          .boolean()
          .optional()
          .describe(
            'Compare Google canonical selections during index.inspect. Automatic in the scheduled daily job. No additional inspections.',
          ),
        snapshots: z
          .array(z.string().regex(/^snapshot-[a-z0-9-]{1,70}$/))
          .max(10)
          .optional()
          .describe(
            'Saved report snapshots to add issues from (never closes issues)',
          ),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Audit pages (default 10)'),
        notify: z
          .boolean()
          .optional()
          .describe('POST alerts to the profile webhook'),
        format,
      })
      .refine((v) => v.sources?.length !== 0 || !!v.snapshots?.length, {
        message: 'An empty sources list requires at least one saved snapshot.',
      }),
    run: syncReport,
  }),
  define({
    id: 'issues.list',
    category: 'reporting',
    requires: ['snapshots'],
    description:
      'List issues in a project ledger, optionally filtered by status, with their evidence, change and history.',
    schema: z.strictObject({
      project: projectName,
      canonicalReviews: z
        .boolean()
        .optional()
        .describe(
          'List Google canonical changes with two passing verdicts instead of ledger issues. Omit status.',
        ),
      status: z.array(z.enum(STATUSES)).min(1).max(7).optional(),
      limit: z.number().int().min(1).max(1000).optional(),
      format,
    }),
    run: listReport,
  }),
  define({
    id: 'issues.update',
    category: 'reporting',
    requires: ['snapshots'],
    description:
      'Accept, dismiss (with a reason), reopen or mark an issue shipped (with date, note, optional commit URL and unchanged comparison pages). Dismissed issues stay dismissed across syncs.',
    schema: z.strictObject({
      project: projectName,
      id: z.string().regex(/^[a-f0-9]{12}$/),
      action: z.enum(['accept', 'dismiss', 'ship', 'reopen']),
      reason: z.string().trim().min(1).max(500).optional(),
      date: calendarDay.optional().describe('Ship date, default today'),
      note: z.string().min(1).max(500).optional(),
      commitUrl: z.string().url().max(2048).optional(),
      controlUrls: z
        .array(z.string().trim().min(1).max(2048))
        .min(1)
        .max(10)
        .optional()
        .describe(
          'Only on ship. Freeze 1 to 10 distinct same-origin comparison pages expected to stay unchanged. Supply exact Search Console URLs without queries or fragments.',
        ),
    }),
    run: updateReport,
  }),
  define({
    id: 'issues.next',
    category: 'reporting',
    requires: ['snapshots'],
    description:
      'Rank today’s fixes with a change, verification step, evidence, confidence, effort and an illustrative click range. Use one saved GA4 event or organic CRM measure, including qualified contacts in approved industries or pipeline on pages losing clicks and position. Count each landing page once, compare the first task at half and standard commercial bonus and exclude overlapping deployments from learning.',
    schema: z.strictObject({
      project: projectName,
      commercial: commercialInput.optional(),
      alternates: z
        .number()
        .int()
        .min(0)
        .max(10)
        .optional()
        .describe('Default 2'),
      format,
    }),
    run: nextReport,
  }),
  define({
    id: 'issues.outcomes',
    category: 'reporting',
    requires: ['snapshots', 'google-search-console', 'web'],
    description:
      'Check shipped fixes after 7, 28, 56 and 90 days. Verify saved canonical paths and exact language pairs against a fresh completed crawl. Compare available Search Console windows with noise and year-over-year checks, optional controls and a selected organic GA4 event.',
    schema: z.strictObject({
      project: projectName,
      ids: z
        .array(z.string().regex(/^[a-f0-9]{12}$/))
        .min(1)
        .max(200)
        .optional(),
      outcomeGoal: outcomeGoalSchema,
      verificationCrawlId: largeId
        .optional()
        .describe(
          'Completed follow-up for saved canonical and hreflang issues. Defaults to the latest completed crawl at the original start URL.',
        ),
      recheckControls: z
        .boolean()
        .optional()
        .describe(
          'Retry missing or incomplete comparison rows only. Keep saved target totals and deployment observations.',
        ),
      recheckMissingEvents: z
        .boolean()
        .optional()
        .describe(
          'Recheck unavailable organic event counts for an unchanged goal. Keeps completed windows.',
        ),
      minImpressions: z
        .number()
        .int()
        .min(1)
        .max(1_000_000)
        .optional()
        .describe('Default 100'),
      minClicks: z
        .number()
        .int()
        .min(1)
        .max(1_000_000)
        .optional()
        .describe('Default 20'),
      thresholdPct: z
        .number()
        .min(1)
        .max(500)
        .optional()
        .describe('Default 15'),
      maxPages: z.number().int().min(1).max(50).optional(),
      record: z
        .boolean()
        .optional()
        .describe('Save checkpoints and status changes (default true)'),
      format,
    }),
    run: outcomesReport,
  }),
  define({
    id: 'reporting.progress',
    category: 'reporting',
    requires: ['snapshots'],
    description:
      'Weekly progress for a project: issues opened, shipped, verified and regressed, outcome checkpoints reached, optional saved GA4 event counts, the top three next fixes, and baseline versus now.',
    schema: z.strictObject({
      project: projectName,
      days: z.number().int().min(1).max(90).optional().describe('Default 7'),
      notify: z
        .boolean()
        .optional()
        .describe('POST the summary to the profile webhook'),
      format,
    }),
    run: progressReport,
  }),
]
