import { GwgError } from '../model.js'
import type { RunContext } from '../reports/shared.js'
import { credential, providerJson } from './http.js'

const BASE = 'https://api.dataforseo.com/v3/'

export type DataForSeoResult = {
  /** Result objects from the first task. */
  result: Record<string, unknown>[]
  /** Cost reported by DataForSEO in USD, when present. */
  cost: number | null
}

/** Refuse paid provider calls unless the caller explicitly confirmed them. */
export function requirePaid(allowPaid: boolean | undefined) {
  if (allowPaid !== true)
    throw new GwgError(
      'PAID_CONFIRMATION',
      'This report calls DataForSEO, a paid API billed per request. Set allowPaid: true to confirm the charge.',
    )
}

/**
 * POST one task to a DataForSEO v3 live endpoint with Basic auth from
 * DATAFORSEO_LOGIN / DATAFORSEO_PASSWORD. Validates the envelope and task
 * status codes (20000 = OK) without echoing credentials.
 */
export async function dataForSeo(
  path: string,
  task: Record<string, unknown>,
  context: RunContext,
): Promise<DataForSeoResult> {
  const hint = 'Create API access at https://app.dataforseo.com/api-access.'
  const login = credential(context.env, 'DATAFORSEO_LOGIN', hint)
  const password = credential(context.env, 'DATAFORSEO_PASSWORD', hint)
  const data = await providerJson({
    provider: 'DataForSEO',
    url: `${BASE}${path}`,
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`,
    },
    body: [task],
    fetch: context.fetch,
    timeoutMs: 120000,
    maxBytes: 16_000_000,
  })
  if (data.status_code !== 20000)
    throw new GwgError(
      'DATAFORSEO_API',
      `DataForSEO request failed (${safeStatus(data)}).`,
    )
  const tasks = Array.isArray(data.tasks) ? data.tasks : []
  const first = tasks[0] as Record<string, unknown> | undefined
  if (!first)
    throw new GwgError('DATAFORSEO_RESPONSE', 'DataForSEO returned no task.')
  if (first.status_code !== 20000)
    throw new GwgError(
      [401, 402, 403, 429].includes(Math.floor(Number(first.status_code) / 100))
        ? 'DATAFORSEO_API'
        : 'DATAFORSEO_TASK',
      `DataForSEO task failed (${safeStatus(first)}).`,
    )
  const result = Array.isArray(first.result)
    ? (first.result.filter((r) => r && typeof r === 'object') as Record<
        string,
        unknown
      >[])
    : []
  const cost =
    typeof first.cost === 'number'
      ? first.cost
      : typeof data.cost === 'number'
        ? data.cost
        : null
  return { result, cost }
}

function safeStatus(value: Record<string, unknown>) {
  const code = typeof value.status_code === 'number' ? value.status_code : '?'
  return `${code}. Check the provider dashboard for task details`
}

/** Items of the first result object, bounded. */
export function items(result: Record<string, unknown>[], max = 5000) {
  const first = result[0]
  const list = first && Array.isArray(first.items) ? first.items : []
  return list
    .slice(0, max)
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
}

export const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null
export const str = (value: unknown, max = 2048): string =>
  typeof value === 'string' ? value.slice(0, max) : ''
export const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

export type KeywordRow = {
  keyword: string
  searchVolume: number | null
  cpc: number | null
  competition: number | null
  competitionLevel: string
  difficulty: number | null
  intent: string
}

/** Normalize a DataForSEO Labs keyword_data-style object. */
export function keywordRow(item: Record<string, unknown>): KeywordRow {
  const info = obj(item.keyword_info)
  const props = obj(item.keyword_properties)
  const intent = obj(item.search_intent_info)
  return {
    keyword: str(item.keyword, 200),
    searchVolume: num(info.search_volume),
    cpc: num(info.cpc),
    competition: num(info.competition),
    competitionLevel: str(info.competition_level, 20),
    difficulty: num(props.keyword_difficulty),
    intent: str(intent.main_intent, 40),
  }
}

export type PaidBatch<T, R> = {
  done: { item: T; value: R }[]
  failures: { item: T; code: string }[]
  /** Items never sent because an account-level error stopped the batch. */
  skipped: T[]
  /** Sum of reported costs of completed requests (null when none reported). */
  cost: number | null
  /** Error code that stopped the batch early, if any. */
  stoppedBy: string | null
}

/**
 * Run one paid request per item with bounded concurrency, keeping every
 * completed (already billed) result. A task-level failure only fails that
 * item. Any other error (network, HTTP 402/429, invalid response) stops new
 * requests: in-flight ones finish, the rest are listed as skipped. If nothing
 * completed, the first error is rethrown so setup problems stay visible.
 */
export async function paidBatch<T, R>(
  list: T[],
  run: (item: T) => Promise<{ value: R; cost: number | null }>,
  concurrency = 1,
): Promise<PaidBatch<T, R>> {
  const out: PaidBatch<T, R> = {
    done: [],
    failures: [],
    skipped: [],
    cost: null,
    stoppedBy: null,
  }
  let next = 0
  let firstError: unknown = null
  const order = new Map<T, number>()
  list.forEach((item, i) => {
    order.set(item, i)
  })
  async function worker() {
    while (next < list.length && out.stoppedBy === null) {
      const item = list[next++] as T
      try {
        const r = await run(item)
        out.done.push({ item, value: r.value })
        if (r.cost !== null)
          out.cost =
            Math.round(((out.cost ?? 0) + r.cost) * 1_000_000) / 1_000_000
      } catch (error) {
        const code = error instanceof GwgError ? error.code : 'FAILED'
        out.failures.push({ item, code })
        if (code !== 'DATAFORSEO_TASK') {
          firstError ??= error
          out.stoppedBy = code
        }
      }
    }
  }
  await Promise.all(
    Array.from(
      { length: Math.max(1, Math.min(concurrency, list.length)) },
      worker,
    ),
  )
  out.skipped = list.slice(next)
  if (!out.done.length && firstError) throw firstError
  const byOrder = (a: { item: T }, b: { item: T }) =>
    (order.get(a.item) ?? 0) - (order.get(b.item) ?? 0)
  out.done.sort(byOrder)
  out.failures.sort(byOrder)
  return out
}

/** Coverage reasons describing failures and an early stop of a paid batch. */
export function batchReasons(
  batch: { failures: unknown[]; skipped: unknown[]; stoppedBy: string | null },
  noun: string,
): string[] {
  const reasons: string[] = []
  if (batch.failures.length)
    reasons.push(
      'Cost totals cover reported successful calls only. A failed or interrupted request may also have incurred charges.',
    )
  if (batch.failures.length)
    reasons.push(`${batch.failures.length} ${noun} failed (see failures).`)
  if (batch.stoppedBy)
    reasons.push(
      `Stopped after a ${batch.stoppedBy} error; ${batch.skipped.length} ${noun} were not requested. Completed results and their cost are kept.`,
    )
  return reasons
}
