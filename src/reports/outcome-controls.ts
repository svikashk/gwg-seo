import { GwgError, webUrl } from '../model.js'
import type { Project } from '../store.js'
import { comparePageGroups } from './control-math.js'
import type {
  Checkpoint,
  Issue,
  NOISE_GUARD,
  Verdict,
} from './outcomes-analysis.js'
import { type Row, totals } from './search-lib.js'

type Search = NonNullable<Checkpoint['search']>
type Counts = Pick<Row, 'clicks' | 'impressions'>
export type ControlComparison = {
  status: 'available' | 'unavailable'
  urls: string[]
  metric: Search['metric']
  beforeTotals: Counts | null
  afterTotals: Counts | null
  changePct: number | null
  differencePts: number | null
  verdict: Verdict
  note: string
  computedAt: string
  retry: boolean
}
type WindowRows = { rows: Row[]; gaps: string[] }
type Ledger = Map<string, Map<string, number>>

// Conservative overlap check only. Keep exact GSC URLs for measurement.
function pathKey(url: string) {
  try {
    const u = new URL(url)
    const normalized = decodeURIComponent(u.pathname)
      .normalize('NFC')
      .replaceAll('\\', '/')
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '')
    return u.origin + normalized
  } catch {
    return null
  }
}
function invalid(message: string): never {
  throw new GwgError('INVALID_INPUT', message)
}
export function controlPlan(issue: Issue, project: Project, urls: string[]) {
  const origin = new URL(project.url).origin
  const affected = issue.urls.map(pathKey)
  if (
    !affected.length ||
    affected.includes(null) ||
    issue.urls.some((u) => new URL(u).origin !== origin)
  )
    invalid('Use control pages only for affected URLs on this project origin.')
  const seen = new Set(affected)
  const planned = urls.map((value) => {
    if (
      !/^https?:\/\//i.test(value) ||
      /[?#\\\s]/u.test(value) ||
      /%(?:2f|5c|3f|23|25)/i.test(value) ||
      value.split('/')[2]?.includes('@')
    )
      invalid(
        'Provide absolute control URLs without credentials, query strings, fragments or ambiguous paths.',
      )
    let url: string
    try {
      url = webUrl(value)
    } catch {
      return invalid('Supply valid HTTP(S) control URLs without credentials.')
    }
    const key = pathKey(url)
    if (!key || new URL(url).origin !== origin)
      invalid('Every control URL must use the project origin.')
    if (seen.has(key))
      invalid(
        'Use distinct control pages that do not overlap any affected path.',
      )
    seen.add(key)
    return url
  })
  return planned.sort()
}

// Include archived shipments, even if the corresponding issue was later
// reopened or dismissed. A late entry can invalidate a recorded comparison.
export function shipmentLedger(issues: Issue[]): Ledger {
  const index: Ledger = new Map()
  for (const issue of issues) {
    for (const shipment of [issue, ...(issue.previousShipments ?? [])]) {
      if (!shipment.shippedAt) continue
      // A single deployment can list more than one alias of a page.
      // Distinct deployments on the same day must stay distinguishable.
      for (const key of new Set(
        (shipment.shippedUrls ?? issue.urls).map(pathKey),
      )) {
        if (!key) continue
        const dates = index.get(key) ?? new Map<string, number>()
        dates.set(shipment.shippedAt, (dates.get(shipment.shippedAt) ?? 0) + 1)
        index.set(key, dates)
      }
    }
  }
  return index
}
export function hasOtherShipment(
  issue: Issue,
  index: Ledger,
  start: string,
  end: string,
) {
  for (const url of issue.shippedUrls ?? issue.urls) {
    const key = pathKey(url)
    if (!key) continue
    for (const [date, count] of index.get(key) ?? []) {
      if (
        date >= start &&
        date <= end &&
        count > (date === issue.shippedAt ? 1 : 0)
      )
        return true
    }
  }
  return false
}

function conflict(issue: Issue, search: Search, index: Ledger) {
  if (
    issue.shippedUrls &&
    (issue.shippedUrls.length !== issue.urls.length ||
      issue.urls.some((u) => !issue.shippedUrls?.includes(u)))
  )
    return 'The affected pages changed since shipment. The groups no longer match.'
  for (const url of issue.controlUrls ?? []) {
    const key = pathKey(url)
    if (!key) return 'Invalid saved control path.'
    for (const date of index.get(key)?.keys() ?? []) {
      if (date >= search.before.startDate && date <= search.after.endDate)
        return 'The ledger records a shipment on a control page during the comparison period, including deployment day.'
    }
  }
}
function blocked(note: string, retry = false) {
  return {
    status: 'unavailable' as const,
    changePct: null,
    differencePts: null,
    verdict: 'not enough data' as const,
    note,
    retry,
  }
}
export function checkSavedControls(issues: Issue[]) {
  if (!issues.some((i) => i.controlUrls?.length)) return
  const ledger = shipmentLedger(issues)
  for (const issue of issues) {
    if (!issue.controlUrls?.length) continue
    for (const cp of issue.checkpoints) {
      if (!cp.search?.control) continue
      const problem = conflict(issue, cp.search, ledger)
      if (problem) Object.assign(cp.search.control, blocked(problem))
    }
  }
}

function exact(rows: Row[], urls: string[]): Counts | null {
  const set = new Set(urls)
  const selected = rows.filter((r) => set.has(r.page ?? ''))
  if (
    !set.size ||
    selected.length !== set.size ||
    new Set(selected.map((r) => r.page)).size !== set.size
  )
    return null
  const { clicks, impressions } = totals(selected)
  return { clicks, impressions }
}
export function compareControls(
  issue: Issue,
  search: Search,
  guard: typeof NOISE_GUARD,
  index: Ledger,
  site: string,
  windows: [WindowRows, WindowRows],
  at: string,
): ControlComparison {
  const urls = issue.controlUrls ?? []
  const metric = search.metric
  const base = {
    urls,
    metric,
    computedAt: at,
    beforeTotals: null,
    afterTotals: null,
  }
  const stop = (note: string, retry = false) => ({
    ...base,
    ...blocked(note, retry),
  })
  const changed = conflict(issue, search, index)
  if (changed) return stop(changed)
  if (issue.controlSite && issue.controlSite !== site)
    return stop(
      'The Search Console property changed after the comparison pages were selected.',
    )
  if (windows.some((w) => w.gaps.length))
    return stop(
      'Search Console coverage is incomplete or capped. Use complete page rows for both windows.',
      true,
    )
  for (const [i, side] of windows.entries()) {
    const original = i === 0 ? search.beforeTotals : search.afterTotals
    const current = exact(side.rows, issue.urls)
    if (
      !current ||
      current.clicks !== original.clicks ||
      current.impressions !== original.impressions
    )
      return stop(
        'The affected page totals no longer match the stored checkpoint. Its original measurements were retained.',
        true,
      )
  }
  const beforeTotals = exact(windows[0].rows, urls),
    afterTotals = exact(windows[1].rows, urls)
  if (!beforeTotals || !afterTotals)
    return stop(
      'Missing or duplicate control page rows. Each selected page must appear once in both windows.',
      true,
    )
  const comparison = comparePageGroups(
    search.beforeTotals,
    search.afterTotals,
    beforeTotals,
    afterTotals,
    guard,
  )
  if (comparison.metric !== metric || comparison.changePct !== search.changePct)
    return stop(
      'The saved measurement differs from its thresholds or totals. Inspect the original checkpoint.',
    )
  return {
    ...base,
    beforeTotals,
    afterTotals,
    status: comparison.status,
    changePct: comparison.controlChangePct,
    differencePts: comparison.differencePts,
    verdict: comparison.verdict,
    retry: false,
    note: comparison.note,
  }
}
