import { GwgError } from '../model.js'
import type { RunContext } from '../reports/shared.js'
import { boundedText, credential } from './http.js'

const BASE = 'https://api.ahrefs.com/v3/'

export type AhrefsResult = {
  rows: Record<string, unknown>[]
  /** Units the request actually consumed (x-api-units-cost-total-actual). */
  units: number | null
}

/** Refuse paid Ahrefs calls unless the caller explicitly confirmed them. */
export function requirePaidAhrefs(allowPaid: boolean | undefined) {
  if (allowPaid !== true)
    throw new GwgError(
      'PAID_CONFIRMATION',
      'This report calls the Ahrefs API, which consumes API units from your plan. Set allowPaid: true to confirm.',
    )
}

/**
 * GET one Ahrefs API v3 endpoint with Bearer auth from AHREFS_API_KEY.
 * `listKey` is the array property in the JSON response (refdomains, pages,
 * competitors, backlinks). Errors never echo the response body or the key.
 */
export async function ahrefs(
  path: string,
  params: Record<string, string | number | undefined>,
  listKey: string,
  context: RunContext,
): Promise<AhrefsResult> {
  const key = credential(
    context.env,
    'AHREFS_API_KEY',
    'Create an API key in Ahrefs Account settings, API keys (API access needs an eligible paid plan).',
  )
  const url = new URL(`${BASE}${path}`)
  for (const [name, value] of Object.entries(params))
    if (value !== undefined) url.searchParams.set(name, String(value))
  url.searchParams.set('output', 'json')
  let response: Response
  try {
    response = await (context.fetch ?? globalThis.fetch)(url.href, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${key}` },
      redirect: 'error',
      signal: AbortSignal.timeout(120000),
    })
  } catch {
    throw new GwgError(
      'AHREFS_NETWORK',
      'Ahrefs could not be reached. Check connectivity and try again.',
    )
  }
  if (!response.ok) {
    await response.body?.cancel()
    const hint =
      response.status === 401 || response.status === 403
        ? 'Check AHREFS_API_KEY and that your plan includes API access.'
        : response.status === 429
          ? 'Ahrefs rate limit (60 requests per minute) or throttling; wait and retry.'
          : 'Check parameters and remaining API units.'
    throw new GwgError(
      'AHREFS_API',
      `Ahrefs returned HTTP ${response.status}. ${hint}`,
    )
  }
  const text = await boundedText(response, 16_000_000, 'AHREFS')
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new GwgError('AHREFS_RESPONSE', 'Ahrefs returned invalid JSON.')
  }
  const list =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)[listKey]
      : undefined
  if (!Array.isArray(list))
    throw new GwgError(
      'AHREFS_RESPONSE',
      `Ahrefs response had no ${listKey} list.`,
    )
  const header = Number(response.headers.get('x-api-units-cost-total-actual'))
  return {
    rows: list.filter(
      (r): r is Record<string, unknown> => !!r && typeof r === 'object',
    ),
    units:
      Number.isFinite(header) &&
      response.headers.has('x-api-units-cost-total-actual')
        ? header
        : null,
  }
}
