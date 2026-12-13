/**
 * Pure logic for the fix-first workflow: the issue ledger, prioritization,
 * outcome verdicts and calibration from past outcomes. No IO here, so the
 * same rules can run in a browser, a test, or a scheduled job.
 */
import { createHash } from 'node:crypto'
import { type Finding, GwgError, type Report } from '../model.js'
import { NOISE_GUARD } from './control-math.js'
import type { ConversionCheck, OutcomeGoal } from './conversion-checkpoints.js'
import type { CustomerFit } from './customer-fit.js'

export { NOISE_GUARD, verdict } from './control-math.js'

import {
  type ControlComparison,
  hasOtherShipment,
  shipmentLedger,
} from './outcome-controls.js'

/* ------------------------------ types ------------------------------ */

export type PageRule = { match: string; value?: number; label?: string }
export type Offering = { name: string; priority?: number; pages?: string[] }
export type Baseline = {
  capturedAt: string
  search?: {
    site: string
    window: { startDate: string; endDate: string; days: number }
    totals: { clicks: number; impressions: number }
    conversionPages: { url: string; clicks: number; impressions: number }[]
  }
  audit?: {
    url: string
    projectUrl?: string
    maxPages?: number
    score: number
    sampleKey?: string
  }
}
export type Profile = {
  project: string
  goals: string[]
  idealCustomers: string[]
  customerFit?: CustomerFit | null
  customerFitOrigin?: string
  offerings: Offering[]
  competitors: string[]
  conversionPages: PageRule[]
  highValuePages: PageRule[]
  brandTerms: string[]
  /** Search update dates you know about, used only as caveats on outcomes. */
  updateDates: { date: string; name?: string }[]
  webhookUrl?: string
  scheduledNotifications?: boolean
  outcomeGoal?: OutcomeGoal | null
  outcomeRevision?: string
  baseline?: Baseline
  baselines?: Baseline[]
  lastAudit?: {
    at: string
    url?: string
    projectUrl?: string
    maxPages?: number
    sampleKey?: string
    score: number
  }
  updatedAt?: string
}
export function emptyProfile(project: string): Profile {
  return {
    project,
    goals: [],
    idealCustomers: [],
    offerings: [],
    competitors: [],
    conversionPages: [],
    highValuePages: [],
    brandTerms: [],
    updateDates: [],
  }
}

export type IssueStatus =
  | 'open'
  | 'accepted'
  | 'dismissed'
  | 'shipped'
  | 'verified'
  | 'regressed'
  | 'resolved-observed'
export type Verdict =
  | 'improved'
  | 'no clear change'
  | 'worse'
  | 'not enough data'
export type YearOverYear = {
  available: boolean
  note: string
  lastYearChangePct?: number | null
  adjustedChangePts?: number | null
  adjustedVerdict?: Verdict
}
export type Checkpoint = {
  day: 7 | 28 | 56 | 90
  computedAt: string
  retry?: boolean
  thresholds?: typeof NOISE_GUARD
  deployment: {
    status:
      | 'deployed'
      | 'fix-not-deployed'
      | 'not-web-checkable'
      | 'not-checked'
    detail: string
    crawlId?: string
    crawlStartedAt?: string
    crawlCompletedAt?: string
  }
  search?: {
    before: { startDate: string; endDate: string }
    after: { startDate: string; endDate: string }
    metric: 'clicks' | 'impressions'
    beforeTotals: { clicks: number; impressions: number; position: number }
    afterTotals: { clicks: number; impressions: number; position: number }
    changePct: number | null
    verdict: Verdict
    yearOverYear: YearOverYear
    control?: ControlComparison
    caveats: string[]
  }
  searchNote?: string
  conversion?: ConversionCheck
}
export type HistoryEntry = {
  at: string
  from: IssueStatus | null
  to: IssueStatus
  reason?: string
}
export type StoredCrawlCheck = {
  snapshot: string
  crawlId: string
  start: string
  asOf: string
  projectUrl: string
}
export type Issue = {
  canonicalCheck?: StoredCrawlCheck
  alternate?: StoredCrawlCheck & {
    target: string
    channel: 'page' | 'sitemap'
    language: string
    selfLabels: string[]
  }
  id: string
  project: string
  source: string
  code: string
  family: Family
  severity: Finding['severity']
  url: string
  urls: string[]
  evidence: { observation: string; metrics: Record<string, number> }
  change: string
  verification: string
  deterministic: boolean
  // Scope fingerprints live beside the original traffic shape for older readers.
  trafficKey?: string
  actionKey?: string
  traffic?: {
    clicks: number
    impressions: number
    startDate: string
    endDate: string
  }
  status: IssueStatus
  reason?: string
  shippedAt?: string
  shippedUrls?: string[]
  controlUrls?: string[]
  controlSite?: string
  shipNote?: string
  commitUrl?: string
  stillObserved?: boolean
  firstSeen: string
  lastSeen: string
  lastAbsent?: string
  history: HistoryEntry[]
  checkpoints: Checkpoint[]
  previousShipments?: {
    shippedAt: string
    shippedUrls?: string[]
    controlUrls?: string[]
    controlSite?: string
    shipNote?: string
    commitUrl?: string
    checkpoints: Checkpoint[]
  }[]
}
export type Observed = Omit<
  Issue,
  | 'project'
  | 'status'
  | 'history'
  | 'checkpoints'
  | 'firstSeen'
  | 'lastSeen'
  | 'family'
  | 'deterministic'
>

/* ----------------------------- families ---------------------------- */

export type Family =
  | 'snippet'
  | 'content-refresh'
  | 'consolidation'
  | 'on-page-template'
  | 'crawl-index'
  | 'index-status'
  | 'other'

/**
 * Fixed table per finding family. Effort points: 1 quick edit, 2 single
 * technical fix, 3 template change, 5 content rewrite or consolidation.
 * uplift is the share of the affected pages' current clicks a fix of this kind
 * plausibly moves in 28 days. Its midpoint is the family reach in the score,
 * and the range scales the expected clicks shown with each issue.
 */
export const FAMILIES: Record<
  Family,
  {
    effort: number
    effortLabel: string
    deterministic: boolean
    webCheck: boolean
    uplift: [number, number]
  }
> = {
  snippet: {
    effort: 1,
    effortLabel: 'quick edit (title and description)',
    deterministic: false,
    webCheck: false,
    uplift: [0.25, 1],
  },
  'content-refresh': {
    effort: 5,
    effortLabel: 'content rewrite',
    deterministic: false,
    webCheck: false,
    uplift: [0.25, 1],
  },
  consolidation: {
    effort: 5,
    effortLabel: 'consolidate or differentiate pages',
    deterministic: false,
    webCheck: false,
    uplift: [0, 0.2],
  },
  'on-page-template': {
    effort: 3,
    effortLabel: 'template change',
    deterministic: true,
    webCheck: true,
    uplift: [0, 0.1],
  },
  'crawl-index': {
    effort: 2,
    effortLabel: 'single technical fix',
    deterministic: true,
    webCheck: true,
    uplift: [0.05, 0.5],
  },
  'index-status': {
    effort: 2,
    effortLabel: 'single technical fix',
    deterministic: true,
    webCheck: false,
    uplift: [0.1, 1],
  },
  other: {
    effort: 2,
    effortLabel: 'single fix',
    deterministic: false,
    webCheck: false,
    uplift: [0, 0.1],
  },
}

export function familyOf(code: string): Family {
  if (code === 'fix-quick-win' || code === 'fix-ctr-gap') return 'snippet'
  if (code === 'fix-decay' || code === 'audit-thin') return 'content-refresh'
  if (code === 'fix-cannibalization') return 'consolidation'
  if (
    /^audit-(start-reachable|start-indexable|canonical|sitemap|status|redirects|https|search-crawlers|answer-crawlers)$/.test(
      code,
    )
  )
    return 'crawl-index'
  if (code.startsWith('audit-')) return 'on-page-template'
  if (
    code === 'not-indexed' ||
    /^(blocked-by-robots|noindex|fetch-failed|canonical-mismatch|crawled-not-indexed|discovered-not-indexed|unknown-to-google)$/.test(
      code,
    )
  )
    return 'index-status'
  return 'other'
}

/* ------------------------------- ids ------------------------------- */

/** Stable issue ID: hash of source report, finding code and URL. */
export function issueId(source: string, code: string, url: string) {
  return createHash('sha256')
    .update(`${source}\n${code}\n${url}`)
    .digest('hex')
    .slice(0, 12)
}

/** Bind observations to a property, origin, exact URL set and date window. */
export function trafficKey(
  site: string,
  origin: string,
  urls: string[],
  window: { startDate: string; endDate: string },
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        site,
        origin,
        [...new Set(urls)].sort(),
        window.startDate,
        window.endDate,
      ]),
    )
    .digest('hex')
}

/* --------------------------- page matching ------------------------- */

/**
 * A rule matches a URL exactly (when it starts with http) or by path with
 * `*` as a wildcard (when it starts with /). Trailing slashes are ignored.
 */
export function matchPage(rule: string, url: string) {
  const trim = (s: string) => (s.length > 1 ? s.replace(/\/+$/, '') : s)
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (/^https?:\/\//i.test(rule)) {
    try {
      const r = new URL(rule)
      return (
        r.origin === u.origin &&
        trim(r.pathname) === trim(u.pathname) &&
        r.search === u.search
      )
    } catch {
      return false
    }
  }
  if (!rule.startsWith('/')) return false
  // Linear glob matching avoids converting a user-supplied chain of
  // wildcards into a backtracking expression.
  const parts = trim(rule).split('*')
  const path = trim(u.pathname)
  if (parts.length === 1) return parts[0] === path
  const start = parts.shift() ?? '',
    end = parts.pop() ?? ''
  if (!path.startsWith(start) || !path.endsWith(end)) return false
  let offset = start.length
  for (const part of parts) {
    const at = path.indexOf(part, offset)
    if (at < 0) return false
    offset = at + part.length
  }
  return offset <= path.length - end.length
}

/** The highest value the profile gives any of these URLs, and why. */
export function pageValue(urls: string[], profile?: Profile) {
  let best: { value?: number; source: string } | undefined
  if (!profile) return best
  const rules: { rule: string; value?: number; source: string }[] = [
    ...profile.conversionPages.map((r) => ({
      rule: r.match,
      value: r.value,
      source: `conversion page ${r.label ?? r.match}`,
    })),
    ...profile.highValuePages.map((r) => ({
      rule: r.match,
      value: r.value,
      source: `high-value page ${r.label ?? r.match}`,
    })),
    ...profile.offerings.flatMap((o) =>
      (o.pages ?? []).map((p) => ({
        rule: p,
        value: o.priority,
        source: `page for ${o.name}`,
      })),
    ),
  ]
  for (const r of rules)
    if (urls.some((u) => matchPage(r.rule, u)))
      if (!best || (r.value ?? -1) > (best.value ?? -1))
        best = { value: r.value, source: r.source }
  return best
}
export function maxProfileValue(profile?: Profile) {
  if (!profile) return 0
  return Math.max(
    0,
    ...profile.conversionPages.map((r) => r.value ?? 0),
    ...profile.highValuePages.map((r) => r.value ?? 0),
    ...profile.offerings.map((o) => o.priority ?? 0),
  )
}

/* ------------------------ findings to issues ----------------------- */

const URL_RE = /https?:\/\/[^\s,;|)]+/g
const trailing = (u: string) => u.replace(/[.:]+$/, '')

/**
 * Turn one source report into observed issues. Findings with the same ID
 * (same source, code and URL) are merged and their numbers summed.
 */
export function observe(r: Report): Observed[] {
  const out = new Map<string, Observed>()
  const actions =
    r.id === 'reporting.action-list'
      ? ((r.data as { actions?: Record<string, unknown>[] }).actions ?? [])
      : []
  for (const f of r.findings) {
    let urls: string[]
    const metrics: Record<string, number> = {}
    let change = f.verify
    let verification = f.verify
    if (r.id === 'reporting.action-list') {
      urls = f.url.split(' | ')
      const type = f.code.replace(/^fix-/, '')
      const a = actions.find(
        (x) =>
          x.type === type &&
          x.target === f.url &&
          (x.evidence === undefined || x.evidence === f.observation),
      )
      if (a) {
        if (typeof a.action === 'string') change = a.action
        if (typeof a.score === 'number')
          metrics[type === 'decay' ? 'lostClicks' : 'clickGap'] = a.score
      }
    } else if (r.id === 'site.seo-audit') {
      const found = (f.observation.match(URL_RE) ?? []).map(trailing)
      const pages =
        (r.data as { pages?: { url: string; status: number }[] }).pages ?? []
      // The audit displays only three example URLs. Keep the original sample
      // for aggregate or truncated checks so a smaller sample cannot clear it.
      const allPages =
        / and \d+ more\.?$/.test(f.observation) || f.code === 'audit-image-alt'
      urls =
        allPages && pages.length
          ? [...new Set(pages.map((p) => p.url))]
          : found.length && f.code !== 'audit-sitemap'
            ? [...new Set(found)]
            : [f.url]
      verification = `Re-run site.seo-audit on ${f.url} and confirm ${f.code.replace(/^audit-/, '')} no longer warns or fails for these URLs.`
    } else {
      urls = [f.url]
    }
    const id = issueId(r.id, f.code, f.url)
    const prev = out.get(id)
    if (prev) {
      for (const [k, v] of Object.entries(metrics))
        prev.evidence.metrics[k] = (prev.evidence.metrics[k] ?? 0) + v
      if (prev.evidence.observation.length < 800)
        prev.evidence.observation += ` | ${f.observation}`
      continue
    }
    out.set(id, {
      id,
      source: r.id,
      code: f.code,
      severity: f.severity,
      url: f.url,
      urls,
      evidence: { observation: f.observation, metrics },
      change,
      verification,
    })
  }
  return [...out.values()]
}

/* ------------------------------ ledger ----------------------------- */

export type SyncScope = Map<
  string,
  'all' | Set<string> | ((issue: Issue) => boolean)
>
export type LedgerChanges = {
  opened: string[]
  reopened: string[]
  regressed: string[]
  resolved: string[]
  verified: string[]
  stillObserved: string[]
}

function move(issue: Issue, to: IssueStatus, at: string, reason?: string) {
  issue.history.push({ at, from: issue.status, to, reason })
  issue.status = to
}

/**
 * Upsert observed findings into the ledger.
 * - New finding: open.
 * - Seen again: evidence refreshed. Dismissed stays dismissed. Shipped stays
 *   shipped but is flagged stillObserved. Verified becomes regressed.
 *   Resolved-observed reopens.
 * - Missing from a source that ran (and covered the issue's URL): open,
 *   accepted and regressed become resolved-observed; shipped becomes verified.
 * Issues from sources that did not run are left alone.
 */
export function mergeLedger(
  existing: Issue[],
  observed: Observed[],
  scope: SyncScope,
  project: string,
  at: string,
) {
  const byId = new Map(existing.map((i) => [i.id, structuredClone(i)]))
  const changes: LedgerChanges = {
    opened: [],
    reopened: [],
    regressed: [],
    resolved: [],
    verified: [],
    stillObserved: [],
  }
  const seen = new Set<string>()
  for (const o of observed) {
    seen.add(o.id)
    const fam =
      (o.alternate || o.canonicalCheck) && o.severity === 'error'
        ? 'crawl-index'
        : familyOf(o.code)
    const cur = byId.get(o.id)
    if (!cur) {
      const issue: Issue = {
        ...o,
        project,
        family: fam,
        deterministic: FAMILIES[fam].deterministic,
        status: 'open',
        firstSeen: at,
        lastSeen: at,
        history: [{ at, from: null, to: 'open', reason: 'first observed' }],
        checkpoints: [],
      }
      byId.set(o.id, issue)
      changes.opened.push(o.id)
      continue
    }
    Object.assign(cur, {
      severity: o.severity,
      urls:
        cur.status === 'shipped'
          ? [...new Set([...cur.urls, ...o.urls])]
          : o.urls,
      evidence: o.evidence,
      change: o.change,
      verification: o.verification,
      trafficKey: o.trafficKey,
      actionKey: o.actionKey,
      traffic:
        cur.status === 'shipped' && cur.urls.some((u) => !o.urls.includes(u))
          ? undefined
          : o.traffic,
      lastSeen: at,
    })
    if (cur.status === 'verified') {
      move(cur, 'regressed', at, 'finding observed again after it was gone')
      changes.regressed.push(cur.id)
    } else if (cur.status === 'resolved-observed') {
      move(cur, 'open', at, 'finding observed again')
      changes.reopened.push(cur.id)
    } else if (cur.status === 'shipped') {
      cur.stillObserved = true
      changes.stillObserved.push(cur.id)
    }
  }
  for (const issue of byId.values()) {
    if (seen.has(issue.id)) continue
    const s = scope.get(issue.source)
    if (!s) continue
    if (
      typeof s === 'function'
        ? !s(issue)
        : s !== 'all' &&
          (!issue.urls.length || !issue.urls.every((u) => s.has(u)))
    )
      continue
    issue.lastAbsent = at
    if (['open', 'accepted', 'regressed'].includes(issue.status)) {
      move(issue, 'resolved-observed', at, 'finding no longer reported')
      changes.resolved.push(issue.id)
    } else if (issue.status === 'shipped') {
      issue.stillObserved = false
      move(issue, 'verified', at, 'finding no longer reported after ship')
      changes.verified.push(issue.id)
    }
  }
  return {
    issues: [...byId.values()].sort((a, b) => cmp(a.id, b.id)),
    changes,
  }
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

export type UpdateAction =
  | { action: 'accept'; reason?: string }
  | { action: 'dismiss'; reason: string }
  | {
      action: 'ship'
      date: string
      controlUrls?: string[]
      controlSite?: string
      note?: string
      commitUrl?: string
    }
  | { action: 'reopen'; reason?: string }

/** Apply a manual status change; returns the updated copy. */
export function applyUpdate(issue: Issue, u: UpdateAction, at: string) {
  const next = structuredClone(issue)
  if (u.action === 'accept') move(next, 'accepted', at, u.reason)
  else if (u.action === 'dismiss') {
    next.reason = u.reason
    move(next, 'dismissed', at, u.reason)
  } else if (u.action === 'reopen') {
    next.reason = undefined
    move(next, 'open', at, u.reason)
  } else {
    if (
      next.shippedAt &&
      u.date < next.shippedAt &&
      (u.controlUrls ||
        next.controlUrls ||
        next.previousShipments?.some((s) => s.controlUrls))
    )
      throw new GwgError(
        'INVALID_INPUT',
        'A controlled shipment cannot be replaced by an earlier shipment. Keep the original dates.',
      )
    if (next.shippedAt === u.date) {
      if (
        u.controlUrls &&
        JSON.stringify(next.controlUrls) !== JSON.stringify(u.controlUrls)
      )
        throw new GwgError(
          'INVALID_INPUT',
          'Comparison pages are fixed on the shipment date. Keep the original set for this shipment.',
        )
      if (next.controlUrls) {
        if (
          (u.note !== undefined && next.shipNote !== u.note) ||
          (u.commitUrl !== undefined && next.commitUrl !== u.commitUrl)
        )
          throw new GwgError(
            'INVALID_INPUT',
            'A controlled shipment already exists on this date. Keep its original note, commit and comparison pages.',
          )
        return next
      }
    }
    if (
      next.shippedAt === u.date &&
      next.shipNote === u.note &&
      next.commitUrl === u.commitUrl &&
      ['shipped', 'verified'].includes(next.status)
    )
      return next
    if (next.shippedAt)
      next.previousShipments = [
        ...(next.previousShipments ?? []),
        {
          shippedAt: next.shippedAt,
          shippedUrls: next.shippedUrls ?? next.urls,
          controlUrls: next.controlUrls,
          controlSite: next.controlSite,
          shipNote: next.shipNote,
          commitUrl: next.commitUrl,
          checkpoints: next.checkpoints,
        },
      ]
    next.shippedAt = u.date
    next.shippedUrls = [...next.urls]
    next.controlUrls = u.controlUrls
    next.controlSite = u.controlSite
    next.shipNote = u.note
    next.commitUrl = u.commitUrl
    next.stillObserved = false
    next.checkpoints = []
    move(next, 'shipped', at, u.note ?? `shipped ${u.date}`)
  }
  return next
}

/* --------------------------- calibration --------------------------- */

export type Calibration = Record<
  string,
  {
    outcomes: number
    improved: number
    noChange: number
    worse: number
    multiplier: number
  }
>

/**
 * Learn from past outcomes. Per family:
 *   multiplier = clamp(1 + 0.5 * (improved - worse) / (n + 3), 0.75, 1.25)
 * The +3 shrinks small samples toward 1, and the clamp keeps any family from
 * moving more than 25% either way. "not enough data" outcomes are ignored.
 */
export function calibrate(
  outcomes: { family: string; verdict: Verdict }[],
): Calibration {
  const out: Calibration = {}
  for (const o of outcomes) {
    if (o.verdict === 'not enough data') continue
    const c = Object.hasOwn(out, o.family) ? out[o.family] : undefined
    const row = c ?? {
      outcomes: 0,
      improved: 0,
      noChange: 0,
      worse: 0,
      multiplier: 1,
    }
    Object.defineProperty(out, o.family, {
      value: row,
      enumerable: true,
      configurable: true,
      writable: true,
    })
    row.outcomes++
    if (o.verdict === 'improved') row.improved++
    else if (o.verdict === 'worse') row.worse++
    else row.noChange++
  }
  for (const c of Object.values(out))
    c.multiplier = round(
      Math.min(
        1.25,
        Math.max(0.75, 1 + (0.5 * (c.improved - c.worse)) / (c.outcomes + 3)),
      ),
      3,
    )
  return out
}

/** Count at most one usable checkpoint per verified issue. A site-wide
 * search update or unverified deployment is not training evidence. */
export function learningSample(
  issues: Issue[],
  updates: Profile['updateDates'] = [],
) {
  const outcomes: { family: string; verdict: Verdict }[] = []
  const ledger = shipmentLedger(issues)
  let excludedOverlap = 0,
    excludedUpdate = 0,
    excludedScope = 0
  for (const i of issues) {
    if (i.status !== 'verified') continue
    const last = [...i.checkpoints]
      .filter(
        (c) =>
          !c.retry &&
          c.deployment.status === 'deployed' &&
          c.search &&
          c.search.verdict !== 'not enough data',
      )
      .sort((a, b) => b.day - a.day)[0]?.search
    if (!last || (i.controlUrls && last.control?.status !== 'available'))
      continue
    const verdict = last.control
      ? last.control.verdict
      : last.yearOverYear.available
        ? (last.yearOverYear.adjustedVerdict ?? last.verdict)
        : last.verdict
    if (verdict === 'not enough data') continue
    if (
      i.shippedUrls &&
      (i.shippedUrls.length !== i.urls.length ||
        i.urls.some((url) => !i.shippedUrls?.includes(url)))
    ) {
      excludedScope++
      continue
    }
    // A later ledger entry can invalidate a previously clean observation.
    // Never fall back to a shorter checkpoint to bypass an exclusion.
    const windows = [[last.before.startDate, last.after.endDate] as const]
    if (
      !last.control &&
      last.yearOverYear.available &&
      last.yearOverYear.adjustedVerdict
    )
      windows.push([
        addDays(last.before.startDate, -364),
        addDays(last.after.endDate, -364),
      ])
    if (
      last.caveats.length ||
      windows.some(([start, end]) =>
        updates.some((u) => u.date >= start && u.date <= end),
      )
    ) {
      excludedUpdate++
      continue
    }
    if (
      windows.some(([start, end]) => hasOtherShipment(i, ledger, start, end))
    ) {
      excludedOverlap++
      continue
    }
    outcomes.push({ family: i.family, verdict })
  }
  return {
    outcomes,
    learning: {
      eligible: outcomes.length,
      excludedOverlap,
      excludedUpdate,
      excludedScope,
    },
  }
}

// Preserve the original public return shape for library consumers.
export function pastOutcomes(issues: Issue[]) {
  return learningSample(issues).outcomes
}

/* ---------------------------- ranking ------------------------------ */

export const RANK_FORMULA =
  'score = impact x confidence / effort. impact = (clicks + 0.01 x impressions + 1) x family reach x value weight x severity weight x learned multiplier, using the affected URLs over the last 28 days of Search Console. family reach = an assumed ranking weight (snippet and content 0.625, index status 0.55, crawl and index config 0.275, consolidation 0.1, template and other 0.05). value weight = 1 + 2 x page value / highest value in the profile (1.5 for a listed page without a value, 1 otherwise). severity weight = 1.5 for error, 1 for review. confidence = 0.9 for deterministic checks or 0.6 for heuristics, times 1 (1000+ impressions), 0.85 (100+), 0.7 (1+) or 0.6 (no search data). effort = fixed points per finding family (1 quick edit, 2 single technical fix, 3 template change, 5 content rewrite).'

export type Ranked = {
  rank: number
  id: string
  code: string
  family: Family
  status: IssueStatus
  severity: Finding['severity']
  urls: string[]
  evidence: Issue['evidence']
  change: string
  verification: string
  score: number
  impact: number
  confidence: number
  effort: number
  effortLabel: string
  expectedClicks: { low: number; high: number; per: string } | null
  why: string
}

const ACTIONABLE: IssueStatus[] = ['open', 'accepted', 'regressed']

/**
 * Rank actionable issues (open, accepted, regressed). Pure and deterministic:
 * ties break on issue ID.
 */
export function rankIssues(
  issues: Issue[],
  profile?: Profile,
  calibration: Calibration = {},
): Ranked[] {
  const maxValue = maxProfileValue(profile)
  const hasValues = maxValue > 0
  const scored = issues
    .filter((i) => ACTIONABLE.includes(i.status))
    .map((i) => {
      const fam = FAMILIES[i.family] ?? FAMILIES.other
      const clicks = i.traffic?.clicks ?? 0,
        impressions = i.traffic?.impressions ?? 0
      const pv = pageValue(i.urls, profile)
      const valueWeight = pv
        ? pv.value !== undefined && hasValues
          ? 1 + (2 * pv.value) / maxValue
          : 1.5
        : 1
      const sevWeight = i.severity === 'error' ? 1.5 : 1
      const cal = calibration[i.family]
      const learned = cal?.multiplier ?? 1
      const reach = (fam.uplift[0] + fam.uplift[1]) / 2
      const impact = round(
        (clicks + 0.01 * impressions + 1) *
          reach *
          valueWeight *
          sevWeight *
          learned,
        2,
      )
      const volume = !i.traffic
        ? 0.6
        : impressions >= 1000
          ? 1
          : impressions >= 100
            ? 0.85
            : impressions > 0
              ? 0.7
              : 0.6
      const confidence = round((i.deterministic ? 0.9 : 0.6) * volume, 2)
      const score = round((impact * confidence) / fam.effort, 2)
      const gap = i.evidence.metrics.clickGap ?? i.evidence.metrics.lostClicks
      let expectedClicks: Ranked['expectedClicks'] = null
      const action = i.source === 'reporting.action-list'
      if (
        gap !== undefined &&
        Number.isFinite(gap) &&
        gap > 0 &&
        i.traffic &&
        (!action ||
          (i.code !== 'fix-cannibalization' &&
            i.actionKey &&
            i.actionKey === i.trafficKey))
      )
        expectedClicks = {
          low: round(gap * fam.uplift[0] * learned, 1),
          high: round(gap * fam.uplift[1] * learned, 1),
          per: '28 days',
        }
      else if (!action && gap === undefined && i.traffic && clicks > 0)
        expectedClicks = {
          low: round(clicks * fam.uplift[0] * learned, 1),
          high: round(clicks * fam.uplift[1] * learned, 1),
          per: '28 days',
        }
      const parts: string[] = []
      parts.push(
        i.traffic
          ? `The affected URL${i.urls.length > 1 ? 's' : ''} had ${clicks} clicks and ${impressions} impressions from ${i.traffic.startDate} to ${i.traffic.endDate}.`
          : 'No Search Console data was attached, so traffic at stake is unknown and the rank leans on severity and effort.',
      )
      if (action && !expectedClicks)
        parts.push(
          i.code === 'fix-cannibalization'
            ? 'Split impressions alone do not establish a click gap.'
            : 'The action lacks a positive click gap verified against the current traffic scope. Refresh reporting.action-list through issues.sync before estimating a range.',
        )
      if (pv)
        parts.push(
          pv.value !== undefined && hasValues
            ? `It touches a ${pv.source} you valued at ${pv.value} (highest in the profile: ${maxValue}), weight ${round(valueWeight, 2)}.`
            : `It touches a ${pv.source} without a value, weight 1.5.`,
        )
      parts.push(`Evidence: ${i.evidence.observation.slice(0, 300)}`)
      parts.push(
        `Severity ${i.severity}. Confidence ${confidence} (${i.deterministic ? 'deterministic check' : (i.alternate || i.canonicalCheck) ? 'review of saved crawl evidence' : 'heuristic from search data'}${i.traffic ? `, ${impressions} impressions of data` : ''}). Effort ${fam.effort} (${fam.effortLabel}).`,
      )
      parts.push(
        cal
          ? `Based on ${cal.outcomes} past outcome${cal.outcomes === 1 ? '' : 's'} for ${i.family} fixes (${cal.improved} improved, ${cal.noChange} no clear change, ${cal.worse} worse), impact multiplier ${cal.multiplier}.`
          : `Based on 0 past outcomes for ${i.family} fixes, multiplier 1.`,
      )
      if (!hasValues)
        parts.push(
          'No page values are set in the profile. The base score ranks by traffic where available, severity, confidence and effort.',
        )
      if (i.status === 'regressed')
        parts.push('This issue regressed after an earlier fix.')
      return {
        id: i.id,
        code: i.code,
        family: i.family,
        status: i.status,
        severity: i.severity,
        urls: i.urls,
        evidence: i.evidence,
        change: i.change,
        verification: i.verification,
        score,
        impact,
        confidence,
        effort: fam.effort,
        effortLabel: fam.effortLabel,
        expectedClicks,
        why: parts.join(' '),
      }
    })
  scored.sort((a, b) => b.score - a.score || cmp(a.id, b.id))
  return scored.map((s, i) => ({ rank: i + 1, ...s }))
}

/* ---------------------------- outcomes ----------------------------- */

export const CHECKPOINTS = [7, 28, 56, 90] as const

/**
 * Checkpoints whose after-window is complete. Search Console lags about three
 * days, so a checkpoint of N days is reached when ship date + N is on or
 * before today minus 3 days.
 */
export function dueCheckpoints(shippedAt: string, today: string) {
  const latest = addDays(today, -3)
  return CHECKPOINTS.filter((n) => addDays(shippedAt, n) <= latest)
}

export const NOISE_RULE =
  'Verdict rule: both windows must reach minImpressions. Use clicks when either reaches minClicks, otherwise impressions. A zero baseline cannot yield a percentage. A change of at least +thresholdPct% is "improved", at most -thresholdPct% is "worse", anything between is "no clear change". Defaults: 100 impressions, 20 clicks, 15%.'

type T = { clicks: number; impressions: number }
/** Equal before and after windows around a ship date, excluding the day. */
export function outcomeWindows(shippedAt: string, days: number) {
  return {
    before: {
      startDate: addDays(shippedAt, -days),
      endDate: addDays(shippedAt, -1),
    },
    after: {
      startDate: addDays(shippedAt, 1),
      endDate: addDays(shippedAt, days),
    },
  }
}

/**
 * Year-over-year adjustment: the same windows 364 days earlier (same weekday).
 * adjusted change = this year's change minus last year's change, in points.
 */
export function yearAdjust(
  thisYear: { changePct: number | null; metric: 'clicks' | 'impressions' },
  lastBefore: T,
  lastAfter: T,
  guard = NOISE_GUARD,
): YearOverYear {
  if (
    Math.min(lastBefore.impressions, lastAfter.impressions) <
      guard.minImpressions ||
    (thisYear.metric === 'clicks' &&
      Math.max(lastBefore.clicks, lastAfter.clicks) < guard.minClicks)
  )
    return {
      available: false,
      note: 'Search Console has too little or no data for the same windows a year earlier, so no seasonal adjustment was made.',
    }
  const b = lastBefore[thisYear.metric],
    a = lastAfter[thisYear.metric]
  const last = b ? round(((a - b) / b) * 100, 1) : null
  if (thisYear.changePct === null || last === null)
    return {
      available: false,
      note: 'Last year had no baseline for this metric, so no seasonal adjustment was made.',
      lastYearChangePct: last,
    }
  const adj = round(thisYear.changePct - last, 1)
  return {
    available: true,
    note: `The same windows a year earlier moved ${last}%; adjusted change is ${adj} points.`,
    lastYearChangePct: last,
    adjustedChangePts: adj,
    adjustedVerdict:
      adj >= guard.thresholdPct
        ? 'improved'
        : adj <= -guard.thresholdPct
          ? 'worse'
          : 'no clear change',
  }
}

/* ----------------------------- output ------------------------------ */

/** CSV with a fixed header; values are quoted when needed. */
export function toCsv(rows: Record<string, unknown>[], columns?: string[]) {
  const cols = columns ?? [...new Set(rows.flatMap((r) => Object.keys(r)))]
  if (cols.length * rows.length > 2_000_000)
    throw new GwgError(
      'OUTPUT_LIMIT',
      'CSV would expand into more than two million cells. Use JSON or reduce the input.',
    )
  const cell = (v: unknown) => {
    const s =
      v === undefined || v === null
        ? ''
        : typeof v === 'object'
          ? JSON.stringify(v)
          : String(v)
    const safe =
      typeof v !== 'number' &&
      /^(?:[\t\r\n]|[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠])/u.test(s)
        ? `'${s}`
        : s
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
  }
  return [
    cols.map(cell).join(','),
    ...rows.map((r) =>
      cols.map((c) => cell(Object.hasOwn(r, c) ? r[c] : undefined)).join(','),
    ),
  ].join('\n')
}

export function markdownTable(
  rows: Record<string, unknown>[],
  columns: string[],
) {
  const esc = (v: unknown) =>
    String(v ?? '')
      .replace(/\|/g, '\\|')
      .replace(/\n/g, ' ')
  return [
    `| ${columns.join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${columns.map((c) => esc(r[c])).join(' | ')} |`),
  ].join('\n')
}

/* ----------------------------- helpers ----------------------------- */

export function addDays(value: string, days: number) {
  return new Date(Date.parse(`${value}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10)
}
function round(n: number, digits = 2) {
  const f = 10 ** digits
  return Math.round(n * f) / f
}
