import { GwgError } from '../model.js'

export type ProviderRequest = {
  provider: string
  url: string
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: unknown
  maxBytes?: number
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}

/**
 * Bounded JSON request to a credentialed provider API. Credentials travel only
 * in headers supplied by the caller; redirects are refused so they never leak
 * to another host. Errors never echo the response body or credentials.
 */
export async function providerJson(
  request: ProviderRequest,
): Promise<Record<string, unknown>> {
  const code = request.provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')
  let response: Response
  try {
    response = await (request.fetch ?? globalThis.fetch)(request.url, {
      method: request.method ?? (request.body === undefined ? 'GET' : 'POST'),
      headers: {
        Accept: 'application/json',
        ...(request.body === undefined
          ? {}
          : { 'Content-Type': 'application/json' }),
        ...request.headers,
      },
      ...(request.body === undefined
        ? {}
        : { body: JSON.stringify(request.body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(request.timeoutMs ?? 60000),
    })
  } catch {
    throw new GwgError(
      `${code}_NETWORK`,
      `${request.provider} could not be reached. Check connectivity and try again.`,
    )
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new GwgError(
      `${code}_API`,
      `${request.provider} returned HTTP ${response.status}. Check credentials, plan limits, quotas, and parameters.`,
    )
  }
  const text = await boundedText(response, request.maxBytes ?? 4_000_000, code)
  try {
    const data: unknown = JSON.parse(text)
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error()
    return data as Record<string, unknown>
  } catch {
    throw new GwgError(
      `${code}_RESPONSE`,
      `${request.provider} returned invalid JSON.`,
    )
  }
}

export async function boundedText(
  response: Response,
  maxBytes: number,
  code: string,
): Promise<string> {
  if (!response.body)
    throw new GwgError(`${code}_RESPONSE`, 'Provider returned an empty body.')
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) {
        await reader.cancel()
        throw new GwgError(
          `${code}_LIMIT`,
          `Provider response exceeded ${Math.round(maxBytes / 1_000_000)} MB. Request fewer rows.`,
        )
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Read a credential from the supplied environment without exposing it. */
export function credential(
  env: Record<string, string | undefined> | undefined,
  name: string,
  hint: string,
): string {
  const value = (env ?? process.env)[name]
  if (!value)
    throw new GwgError(
      'CREDENTIAL_MISSING',
      `Set ${name} in the environment. ${hint}`,
    )
  return value
}
