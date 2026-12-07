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
      'DATAFORSEO_TASK',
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
  const message =
    typeof value.status_message === 'string'
      ? value.status_message.replace(/[^\w .,:'()-]/g, '').slice(0, 160)
      : 'no message'
  return `${code}: ${message}`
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
