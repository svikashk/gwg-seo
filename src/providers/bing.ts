import { GwgError } from '../model.js'
import type { RunContext } from '../reports/shared.js'
import { credential, providerJson } from './http.js'

const BASE = 'https://ssl.bing.com/webmaster/api.svc/json/'

/**
 * Call a Bing Webmaster Tools JSON method and return the unwrapped `d` value
 * as-is (a list, an object, or null). The API key travels as the `apikey`
 * query parameter, as Bing requires; redirects are refused so it cannot be
 * forwarded to another host.
 */
export async function bingValue(
  method: string,
  params: Record<string, string>,
  context: RunContext,
): Promise<unknown> {
  const key = credential(
    context.env,
    'BING_WEBMASTER_API_KEY',
    'Generate a key in Bing Webmaster Tools under Settings > API access.',
  )
  const query = new URLSearchParams({ ...params, apikey: key })
  const data = await providerJson({
    provider: 'Bing Webmaster',
    url: `${BASE}${method}?${query}`,
    method: 'GET',
    fetch: context.fetch,
    maxBytes: 8_000_000,
  })
  if (!Object.hasOwn(data, 'd'))
    throw new GwgError(
      'BING_WEBMASTER_RESPONSE',
      `Bing ${method} omitted its response field. Retry before using these results.`,
    )
  return data.d ?? null
}

/** Call a Bing Webmaster Tools JSON method that returns a list. */
export async function bingMethod(
  method: string,
  params: Record<string, string>,
  context: RunContext,
): Promise<Record<string, unknown>[]> {
  const d = await bingValue(method, params, context)
  if (d === null) return []
  if (!Array.isArray(d))
    throw new GwgError(
      'BING_WEBMASTER_RESPONSE',
      `Bing ${method} did not return a list.`,
    )
  if (d.some((x) => !x || typeof x !== 'object' || Array.isArray(x)))
    throw new GwgError(
      'BING_WEBMASTER_RESPONSE',
      `Bing ${method} returned an invalid row.`,
    )
  return d
}

/** Parse Bing's WCF date format, e.g. "/Date(1316156400000-0700)/". */
export function bingDate(value: unknown): string {
  if (typeof value !== 'string') return ''
  const match = /^\/Date\((-?\d+)([+-]\d{4})?\)\/$/.exec(value)
  if (!match) return value.slice(0, 40)
  const ms = Number(match[1])
  return Number.isFinite(new Date(ms).getTime())
    ? new Date(ms).toISOString().slice(0, 10)
    : ''
}
