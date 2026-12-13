import { isIP } from 'node:net'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import { googleApiKey, googleKeyJson } from '../providers/google-key.js'
import {
  type CruxSamplePage,
  reviewCruxExport,
  validPeriods,
} from './crux-sample-analysis.js'
import { CWV_METRICS, summarizeCruxHistory } from './google-key-analysis.js'
import { selectCrawlSample } from './render-sample.js'
import type { RunContext } from './shared.js'

const CRUX =
  'https://chromeuxreport.googleapis.com/v1/records:queryHistoryRecord'
const id = 'site.cwv-history'
type Query =
  | { url: string; origin?: undefined }
  | { origin: string; url?: undefined }

export async function queryCrux(
  target: Query,
  formFactor: string,
  count: number,
  ctx: RunContext,
) {
  const response = await googleKeyJson(
    {
      provider: 'Chrome UX Report',
      endpoint: CRUX,
      body: {
        ...target,
        metrics: CWV_METRICS.map((m) => m.key),
        collectionPeriodCount: count,
        ...(formFactor === 'ALL_FORM_FACTORS' ? {} : { formFactor }),
      },
      maxBytes: 4_000_000,
    },
    ctx,
  )
  if (!response.ok) return { state: 'absent' } as const
  const record = response.data.record as
    | {
        key?: { url?: unknown; origin?: unknown; formFactor?: unknown }
        collectionPeriods?: unknown[]
      }
    | undefined
  const key = record?.key
  const returned = target.url ? key?.url : key?.origin
  const requested = target.url ?? target.origin
  let same = false
  try {
    same =
      typeof returned === 'string' &&
      returned.length <= 2048 &&
      (target.url ? key?.origin === undefined : key?.url === undefined) &&
      (key?.formFactor === undefined ? 'ALL_FORM_FACTORS' : key.formFactor) ===
        formFactor &&
      new URL(returned).href === new URL(requested).href
  } catch {}
  if (!same) return { state: 'mismatch' } as const
  if (
    !Array.isArray(record?.collectionPeriods) ||
    record.collectionPeriods.length > 40 ||
    'record' in record
  )
    return { state: 'invalid' } as const
  const summary = summarizeCruxHistory(record)
  if (!summary.periods.length || !summary.metrics.some((m) => m.latest))
    return { state: 'invalid' } as const
  return { state: 'observed', summary } as const
}

export async function cruxSample(
  input: {
    url: string
    crawlId: string
    maxPages?: number
    templateOffset?: number
    confirmSample?: string
  },
  formFactor: string,
  collectionPeriodCount: number,
  ctx: RunContext,
) {
  const start = webUrl(input.url)
  const host = new URL(start).hostname.replace(/^\[|\]$|\.$/g, '')
  if (
    isIP(host) ||
    !host.includes('.') ||
    /(^|\.)(localhost|local|internal|lan|home|arpa)$/i.test(host)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Select a completed crawl of a public website. Local names and IP literals cannot be sent in a CrUX batch.',
    )
  const { maxPages = 5, templateOffset = 0, confirmSample } = input
  const limits = {
    maxPages,
    templateOffset,
    formFactor,
    collectionPeriodCount,
    endpoint: CRUX,
    runBudgetMs: 180000,
  }
  const plan = await selectCrawlSample(
    ctx,
    input.crawlId,
    start,
    maxPages,
    'crux-sample-v1',
    limits,
    templateOffset,
    confirmSample,
  )
  if (plan.selected.some((p) => p.url.length > 2048))
    throw new GwgError(
      'INVALID_INPUT',
      'A selected URL exceeds 2,048 characters. Narrow the crawl before requesting field data.',
    )
  const maxRequests = plan.selected.length
  const sample = {
    ...plan,
    mode: confirmSample ? 'measure' : 'preview',
    maxRequests,
    estimatedUsdMax: 0,
  }
  const notes = [
    'Each selected public URL goes to the Chrome UX Report History API only after confirmation. The free API shares project quota. Each URL costs one request, with no retries or origin fallback.',
    'Counts describe sampled pages in path groups. They do not represent visitors or a template-wide p75. Records exclude query strings. Paths can still contain sensitive information.',
  ]
  const reasons: string[] = []
  if (plan.eligiblePages > maxRequests)
    reasons.push(
      'Only selected pages are included. Review omitted patterns with nextTemplateOffset or inspect high-value URLs separately.',
    )
  if (!confirmSample || !maxRequests) {
    if (!maxRequests)
      reasons.push(
        'No eligible HTML pages. Check the completed crawl and exclusions.',
      )
    const preview = report(
      id,
      { formFactor, sample, requests: 0, pages: [] },
      reasons,
      [],
      [
        ...notes,
        'Offline selection only. Check every selected path locally. For an approved batch, repeat these inputs with confirmSample set to data.sample.digest.',
      ],
    )
    if (!maxRequests) preview.coverage.status = 'unavailable'
    return preview
  }
  googleApiKey(ctx.env)
  const pages: CruxSamplePage[] = []
  const findings: Finding[] = []
  let stopped = '',
    requests = 0,
    missingHistory = 0
  const deadline = Date.now() + limits.runBudgetMs
  for (const page of plan.selected) {
    if (!stopped && Date.now() >= deadline)
      stopped = 'The run reached its time budget.'
    if (stopped) {
      pages.push({ ...page, state: 'unattempted', reason: stopped })
      continue
    }
    try {
      requests++
      const result = await queryCrux(
        { url: page.url },
        formFactor,
        collectionPeriodCount,
        ctx,
      )
      if (result.state !== 'observed') {
        const reason = {
          absent:
            'No URL record for this device. The page may lack enough eligible traffic.',
          mismatch: 'The returned URL or device differed from the request.',
          invalid: 'No usable dated field values.',
        }[result.state]
        pages.push({ ...page, state: 'unavailable', reason })
        continue
      }
      const { periods, metrics } = result.summary
      if (
        !validPeriods(periods) ||
        periods.length > collectionPeriodCount ||
        periods.some(
          (p) => Date.parse(p.end) > (ctx.now?.getTime() ?? Date.now()),
        )
      ) {
        pages.push({
          ...page,
          state: 'unavailable',
          reason: 'Unexpected date range or number of collection periods.',
        })
        continue
      }
      if (
        periods.length < collectionPeriodCount ||
        metrics.length < CWV_METRICS.length ||
        metrics.some((m) => m.periodsWithData !== periods.length) ||
        periods.some(
          (p, i) =>
            i > 0 &&
            Date.parse(p.end) - Date.parse(periods[i - 1]?.end ?? '') !==
              7 * 86400000,
        )
      )
        missingHistory++
      pages.push({
        ...page,
        state: 'observed',
        periods,
        metrics: metrics.map(({ name, series }) => ({ name, series })),
      })
    } catch (err) {
      const error = failure(err)
      pages.push({ ...page, state: 'failed', reason: error.message })
      if (/HTTP (401|403|429)\b/.test(error.message))
        stopped =
          'Stopped after a provider permission or quota error. Resolve it before another batch.'
    }
  }
  const analysis = reviewCruxExport({ id, data: { formFactor, sample, pages } })
  const measured = pages.filter((p) => p.state === 'observed').length
  if (stopped) reasons.push(stopped)
  if (measured < pages.length)
    reasons.push(
      `${pages.length - measured} selected URLs have no usable record. Inspect each page state and reason.`,
    )
  if (missingHistory)
    reasons.push(
      `${missingHistory} URL histories are missing dates, requested metrics or percentiles. Missing values stay unknown.`,
    )
  if (analysis.rows.some((r) => r.status === 'insufficient'))
    reasons.push(
      'At least one observed URL lacks all three Core Web Vitals together at the latest returned end date. Older values are not substituted.',
    )
  notes.push(
    'The assessment uses the newest returned window for this device. Each period spans 28 days. A regression compares values four weekly steps apart. A missing comparison means the trend is unknown.',
  )
  for (const row of analysis.rows) {
    for (const def of CWV_METRICS.slice(0, 3)) {
      const v = row[def.name.toLowerCase() as 'lcp' | 'inp' | 'cls']
      if (v === null) continue
      const regressed = row.regressed.includes(def.name)
      if (v > def.poor || regressed)
        findings.push({
          url: row.url,
          code: v > def.poor ? 'cwv-failing' : 'cwv-regressed',
          severity: v > def.poor ? 'error' : 'review',
          observation: `${def.name} p75 was ${v}${def.unit === 'ms' ? ' ms' : ''} for ${formFactor} ending ${analysis.end}.${regressed ? ' It regressed over four weekly steps.' : ''}`,
          verify:
            'Compare another URL using this layout and device. Profile this page in DevTools before recommending a shared template change.',
        })
    }
  }
  if (analysis.checks.length)
    notes.push(
      'Checks are ordered by affected URL count, then poor count. Ties follow the selection and LCP, INP, CLS order. Verify the suspected layout in a trace before editing.',
    )
  const result = report(
    id,
    { formFactor, sample, requests, pages, analysis },
    reasons,
    findings,
    notes,
  )
  if (!measured) result.coverage.status = 'unavailable'
  return result
}
