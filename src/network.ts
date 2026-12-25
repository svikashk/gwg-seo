import type { LookupAddress } from 'node:dns'
import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import ipaddr from 'ipaddr.js'
import { GwgError, integer, webUrl } from './model.js'

export type NetworkOptions = {
  allowPrivate?: boolean
  timeoutMs?: number
  maxBytes?: number
  maxRequests?: number
}
export type ResponseData = {
  url: string
  status: number
  headers: Record<string, string>
  body: string
  bytes: number
  redirects: { url: string; status: number; location: string }[]
}
type OnceResult = Omit<ResponseData, 'redirects'> & {
  raw?: Buffer
  complete?: boolean
}
/**
 * Larger ceilings for the disk-backed large crawl. Ordinary reports use the
 * default ceilings; only code that streams results to disk should raise them.
 */
export type NetworkScale = {
  requestCeiling: number
  byteCeiling: number
  /** Reuse connections (bounded socket pool per host). */
  keepAliveSockets?: number
}
export class Network {
  bytes = 0
  requests = 0
  readonly byteLimit: number
  readonly requestLimit: number
  readonly timeout: number
  private agents?: { http: http.Agent; https: https.Agent }
  constructor(
    readonly options: NetworkOptions = {},
    scale?: NetworkScale,
  ) {
    this.byteLimit = integer(
      options.maxBytes,
      32_000_000,
      scale?.byteCeiling ?? 200_000_000,
      'maxBytes',
    )
    this.requestLimit = integer(
      options.maxRequests,
      250,
      scale?.requestCeiling ?? 5000,
      'maxRequests',
    )
    this.timeout = integer(options.timeoutMs, 15000, 120000, 'timeoutMs')
    if (scale?.keepAliveSockets) {
      const pool = {
        keepAlive: true,
        maxSockets: scale.keepAliveSockets,
        maxFreeSockets: scale.keepAliveSockets,
      }
      this.agents = { http: new http.Agent(pool), https: new https.Agent(pool) }
    }
  }
  /** Close pooled connections (only relevant with keepAliveSockets). */
  close() {
    this.agents?.http.destroy()
    this.agents?.https.destroy()
  }
  /**
   * One GET without following redirects, reading the body up to maxBody.
   * Address checks are the same as get(); the caller decides what to do with
   * a redirect Location.
   */
  async single(input: string, maxBody = 2_000_000) {
    return this.once(
      webUrl(input),
      Math.min(maxBody, this.byteLimit - this.bytes),
    )
  }
  async get(
    input: string,
    maxBody = 2_000_000,
    redirectGuard?: (url: string) => Promise<boolean>,
  ): Promise<ResponseData> {
    let url = webUrl(input)
    const redirects: ResponseData['redirects'] = []
    for (let hop = 0; hop <= 5; hop++) {
      const response = await this.once(
        url,
        Math.min(maxBody, this.byteLimit - this.bytes),
      )
      if (
        [301, 302, 303, 307, 308].includes(response.status) &&
        response.headers.location
      ) {
        if (hop === 5)
          throw new GwgError('REDIRECT_LIMIT', 'More than five redirects.')
        const next = webUrl(response.headers.location, url)
        if (redirectGuard && !(await redirectGuard(next)))
          throw new GwgError(
            'REDIRECT_BLOCKED',
            'Redirect destination is outside the allowed crawl scope or disallowed by robots.',
          )
        redirects.push({ url, status: response.status, location: next })
        url = next
      } else return { ...response, redirects }
    }
    throw new GwgError('REDIRECT_LIMIT', 'Redirect limit reached.')
  }
  /**
   * One request without following redirects, resolving on response headers.
   * Used for link and redirect probes; the body is never read.
   */
  async hop(
    input: string,
    method: 'HEAD' | 'GET' = 'HEAD',
  ): Promise<Omit<ResponseData, 'redirects'>> {
    return this.once(
      webUrl(input),
      Math.max(0, this.byteLimit - this.bytes),
      method,
      true,
    )
  }
  /**
   * Read at most the first maxBytes of a response body as raw bytes (for
   * file signatures and image headers), following up to five redirects.
   * Reading stops early without an error; the rest is never downloaded.
   */
  async prefix(
    input: string,
    maxBytes = 65_536,
    beforeFetch?: (url: string) => Promise<void>,
  ): Promise<ResponseData & { raw: Buffer; complete: boolean }> {
    let url = webUrl(input)
    const redirects: ResponseData['redirects'] = []
    for (let hop = 0; hop <= 5; hop++) {
      await beforeFetch?.(url)
      const response = await this.once(
        url,
        Math.min(maxBytes, Math.max(0, this.byteLimit - this.bytes)),
        'GET',
        false,
        { prefix: true, accept: '*/*' },
      )
      if (
        [301, 302, 303, 307, 308].includes(response.status) &&
        response.headers.location
      ) {
        if (hop === 5) break
        const next = webUrl(response.headers.location, url)
        redirects.push({ url, status: response.status, location: next })
        url = next
      } else
        return {
          ...response,
          redirects,
          raw: response.raw ?? Buffer.alloc(0),
          complete: response.complete ?? true,
        }
    }
    throw new GwgError('REDIRECT_LIMIT', 'More than five redirects.')
  }
  /**
   * One request without following redirects that resolves on headers, with
   * an optional Accept-Encoding so compression support can be observed.
   */
  async probe(
    input: string,
    options: { method?: 'HEAD' | 'GET'; acceptEncoding?: string } = {},
  ): Promise<Omit<ResponseData, 'redirects'>> {
    return this.once(
      webUrl(input),
      Math.max(0, this.byteLimit - this.bytes),
      options.method ?? 'GET',
      true,
      { acceptEncoding: options.acceptEncoding },
    )
  }
  private async once(
    url: string,
    limit: number,
    method: 'GET' | 'HEAD' = 'GET',
    statusOnly = false,
    extra: { prefix?: boolean; accept?: string; acceptEncoding?: string } = {},
  ): Promise<OnceResult> {
    if (this.requests >= this.requestLimit || limit <= 0)
      throw new GwgError(
        'ACQUISITION_LIMIT',
        'Network request or byte budget reached.',
      )
    this.requests++
    const u = new URL(url)
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const start = Date.now()
    const addresses = await resolvePublic(host, {
      allowPrivate: this.options.allowPrivate,
      timeoutMs: this.timeout,
    })
    const firstAddress = addresses[0] as LookupAddress
    return new Promise((resolve, reject) => {
      const transport = u.protocol === 'https:' ? https : http
      let settled = false
      const finish = (error?: Error, value?: OnceResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value as OnceResult)
      }
      const req = transport.request(
        u,
        {
          method,
          // Node stops at 16 KB of response headers. Some sites send more, so
          // the request failed even though the page was fine.
          maxHeaderSize: 65_536,
          ...(this.agents
            ? {
                agent:
                  u.protocol === 'https:'
                    ? this.agents.https
                    : this.agents.http,
              }
            : {}),
          headers: {
            'User-Agent': 'GWG-SEO/0.6',
            Accept:
              extra.accept ??
              'text/html,application/xml,text/plain,application/json',
            'Accept-Encoding': extra.acceptEncoding ?? 'identity',
          },
          lookup: (_hostname, opts, callback) => {
            if (opts.all) callback(null, addresses)
            else callback(null, firstAddress.address, firstAddress.family)
          },
        },
        (res) => {
          const headers: Record<string, string> = {}
          for (const [key, value] of Object.entries(res.headers))
            if (value !== undefined)
              headers[key] = Array.isArray(value) ? value.join(', ') : value
          if (statusOnly) {
            finish(undefined, {
              url,
              status: res.statusCode ?? 0,
              headers,
              body: '',
              bytes: 0,
            })
            res.destroy()
            return
          }
          if (
            headers['content-encoding'] &&
            headers['content-encoding'] !== 'identity'
          ) {
            finish(
              new GwgError(
                'ENCODING',
                'Server ignored identity encoding; response was not read.',
              ),
            )
            res.destroy()
            return
          }
          const chunks: Buffer[] = []
          let bytes = 0
          res.on('data', (chunk: Buffer) => {
            if (extra.prefix && bytes + chunk.length >= limit) {
              const part = chunk.subarray(0, limit - bytes)
              chunks.push(part)
              bytes += part.length
              this.bytes += part.length
              const raw = Buffer.concat(chunks)
              finish(undefined, {
                url,
                status: res.statusCode ?? 0,
                headers,
                body: '',
                bytes,
                raw,
                complete: false,
              })
              res.destroy()
              req.destroy()
              return
            }
            bytes += chunk.length
            this.bytes += chunk.length
            if (bytes > limit || this.bytes > this.byteLimit) {
              finish(
                new GwgError(
                  'BODY_LIMIT',
                  'Response exceeded the byte budget.',
                ),
              )
              res.destroy()
              req.destroy()
              return
            }
            chunks.push(chunk)
          })
          res.on('end', () => {
            const raw = Buffer.concat(chunks)
            finish(undefined, {
              url,
              status: res.statusCode ?? 0,
              headers,
              body: extra.prefix ? '' : raw.toString('utf8'),
              bytes,
              ...(extra.prefix ? { raw, complete: true } : {}),
            })
          })
          res.on('error', () =>
            finish(
              new GwgError('NETWORK', 'Response ended before completion.'),
            ),
          )
          res.on('aborted', () =>
            finish(new GwgError('NETWORK', 'Response was aborted.')),
          )
        },
      )
      const timer = setTimeout(
        () => {
          finish(new GwgError('TIMEOUT', 'Request exceeded its time limit.'))
          req.destroy()
        },
        Math.max(1, this.timeout - (Date.now() - start)),
      )
      req.on('error', () =>
        finish(new GwgError('NETWORK', 'Unable to fetch the requested URL.')),
      )
      req.end()
    })
  }
}

/**
 * Resolve a hostname once and refuse private or special-use destinations
 * unless allowPrivate is set. Callers pin their connection to the returned
 * addresses so a second lookup cannot rebind to another address.
 */
export async function resolvePublic(
  host: string,
  options: { allowPrivate?: boolean; timeoutMs?: number } = {},
): Promise<LookupAddress[]> {
  let dnsTimer: ReturnType<typeof setTimeout> | undefined
  const addresses = await Promise.race([
    lookup(host, { all: true, verbatim: true }).catch(() => {
      throw new GwgError('DNS_FAILED', 'Host could not be resolved.')
    }),
    new Promise<never>((_, reject) => {
      dnsTimer = setTimeout(
        () =>
          reject(
            new GwgError('TIMEOUT', 'DNS resolution exceeded its time limit.'),
          ),
        options.timeoutMs ?? 15000,
      )
    }),
  ]).finally(() => clearTimeout(dnsTimer))
  if (!addresses[0])
    throw new GwgError('DNS_FAILED', 'Host returned no addresses.')
  if (
    !options.allowPrivate &&
    addresses.some(
      ({ address }) => ipaddr.process(address).range() !== 'unicast',
    )
  )
    throw new GwgError(
      'PRIVATE_ADDRESS',
      'Private and special-use network destinations require allowPrivate=true.',
    )
  return addresses
}
