import { GwgError } from '../model.js'
import type { RunContext } from '../reports/shared.js'
import { credential, providerJson } from './http.js'

const HINT =
  'Create an API key in Google Cloud (APIs & Services > Credentials) and enable the Chrome UX Report API and the Knowledge Graph Search API for its project.'

/** The plain Google Cloud API key (GOOGLE_API_KEY). Never logged or returned. */
export function googleApiKey(env: RunContext['env']): string {
  return credential(env, 'GOOGLE_API_KEY', HINT)
}

/** PageSpeed Insights key: PAGESPEED_API_KEY first, then GOOGLE_API_KEY. */
export function pagespeedKey(env: RunContext['env']): string {
  const source = env ?? process.env
  return source.PAGESPEED_API_KEY || source.GOOGLE_API_KEY || ''
}

export type GoogleKeyResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: 404 }

/**
 * Call a Google API that authenticates with a plain API key. The key travels in
 * the `key` query parameter, as these APIs require; providerJson refuses
 * redirects and never echoes the URL, so the key stays out of errors. A 404 is
 * returned to the caller (CrUX uses it for "not enough data") instead of
 * thrown.
 */
export async function googleKeyJson(
  request: {
    provider: string
    endpoint: string
    params?: Record<string, string | string[]>
    body?: unknown
    maxBytes?: number
  },
  context: RunContext,
): Promise<GoogleKeyResult> {
  const key = googleApiKey(context.env)
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(request.params ?? {}))
    for (const v of Array.isArray(value) ? value : [value])
      query.append(name, v)
  query.set('key', key)
  let status = 0
  const base = context.fetch ?? globalThis.fetch
  const tracked: typeof globalThis.fetch = async (input, init) => {
    const response = await base(input, init)
    status = response.status
    return response
  }
  try {
    const data = await providerJson({
      provider: request.provider,
      url: `${request.endpoint}?${query}`,
      method: request.body === undefined ? 'GET' : 'POST',
      body: request.body,
      fetch: tracked,
      maxBytes: request.maxBytes ?? 4_000_000,
      timeoutMs: 30000,
    })
    return { ok: true, data }
  } catch (error) {
    if (status === 404) return { ok: false, status: 404 }
    const code = request.provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
    if (status === 400)
      throw new GwgError(
        `${code}_API`,
        `${request.provider} rejected the request (HTTP 400). Check the input values.`,
      )
    if (status === 401 || status === 403)
      throw new GwgError(
        `${code}_API`,
        `${request.provider} refused GOOGLE_API_KEY (HTTP ${status}). Enable the API for the key's Google Cloud project and check the key's API restrictions.`,
      )
    if (status === 429)
      throw new GwgError(
        `${code}_API`,
        `${request.provider} quota exceeded (HTTP 429). Wait and try again, or raise the quota in Google Cloud.`,
      )
    throw error
  }
}
