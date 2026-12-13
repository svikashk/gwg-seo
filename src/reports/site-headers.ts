import { CrawlSession } from '../crawl.js'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import { Network } from '../network.js'
import { finding } from './search-lib.js'
import type { RunContext } from './shared.js'

export type Hop = {
  url: string
  status: number
  location: string | null
  ms: number
}

const ACCEPT_ENCODING = 'gzip, deflate, br, zstd'
const REDIRECT = [301, 302, 303, 307, 308]

/** Follow a redirect chain one hop at a time, recording status and timing. */
export async function statusChain(
  network: Network,
  input: string,
  maxHops = 10,
  session = new CrawlSession({}, network),
): Promise<{ hops: Hop[]; headers: Record<string, string>; loop: boolean }> {
  let url = webUrl(input)
  const hops: Hop[] = []
  const seen = new Set<string>()
  for (let i = 0; i <= maxHops; i++) {
    const loop = seen.has(url)
    seen.add(url)
    await session.beforePage(url)
    const start = Date.now()
    const r = await network.probe(url, { acceptEncoding: ACCEPT_ENCODING })
    // Do not store session cookies or authentication challenges in exports.
    for (const field of [
      'set-cookie',
      'set-cookie2',
      'www-authenticate',
      'proxy-authenticate',
      'authentication-info',
    ])
      delete r.headers[field]
    const location =
      REDIRECT.includes(r.status) && r.headers.location
        ? webUrl(r.headers.location, url)
        : null
    hops.push({ url, status: r.status, location, ms: Date.now() - start })
    if (!location || loop || i === maxHops)
      return { hops, headers: r.headers, loop }
    url = location
  }
  throw new GwgError('REDIRECT_LIMIT', 'Redirect limit reached.')
}

const SECURITY = [
  'strict-transport-security',
  'content-security-policy',
  'x-content-type-options',
  'x-frame-options',
  'referrer-policy',
  'permissions-policy',
] as const

/** Parse an HSTS header (RFC 6797): max-age, includeSubDomains, preload. */
export function parseHsts(value: string) {
  const parts = value
    .split(';')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
  const ages = parts.filter((p) => /^max-age(?:\s|=|$)/.test(p))
  const age =
    ages.length === 1
      ? ages[0]?.match(/^max-age\s*=\s*(?:"(\d+)"|(\d+))$/)
      : null
  const n = Number(age?.[1] ?? age?.[2])
  return {
    maxAge: Number.isSafeInteger(n) ? n : null,
    includeSubDomains: parts.includes('includesubdomains'),
    preload: parts.includes('preload'),
  }
}

/** Parse Cache-Control into directive names and values. */
export function parseCacheControl(value: string) {
  const out: Record<string, string | true> = {}
  for (const part of value.split(',')) {
    const [k, v] = part.split('=')
    const key = (k ?? '').trim().toLowerCase()
    if (key) out[key] = v === undefined ? true : v.trim().replace(/"/g, '')
  }
  return out
}

// Ignore separators inside quoted parameters or angle-bracket targets.
export function canonicalLinks(value: string): string[] {
  const links: string[] = []
  let target = ''
  let seenRel = false
  for (const part of value.matchAll(
    /<([^>]*)>|"(?:[^"\\]|\\.)*"|,|;\s*rel\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,;\s]+))/gi,
  )) {
    if (part[0] === ',' || part[1] !== undefined) {
      target = part[1] ?? ''
      seenRel = false
    } else if (
      !seenRel &&
      target &&
      (part[2] !== undefined || part[3] !== undefined)
    ) {
      seenRel = true
      if (
        (part[2] ?? part[3] ?? '')
          .toLowerCase()
          .split(/\s+/)
          .includes('canonical')
      )
        links.push(target)
    }
  }
  return links
}

export function chainError(hops: Hop[], loop: boolean) {
  if (loop) return 'REDIRECT_LOOP'
  const last = hops.at(-1)
  if (last?.location) return 'REDIRECT_LIMIT'
  if (last && REDIRECT.includes(last.status)) return 'REDIRECT_NO_LOCATION'
  return null
}

/** Pure header analysis for one final response. */
export function analyzeHeaders(headers: Record<string, string>, url: string) {
  const https = url.startsWith('https:')
  const h = (k: string) => headers[k] ?? null
  const csp = h('content-security-policy') ?? ''
  const present = Object.fromEntries(SECURITY.map((k) => [k, h(k)]))
  const missing = SECURITY.filter((k) => {
    if (k === 'strict-transport-security' && !https) return false
    if (
      k === 'x-frame-options' &&
      /(?:^|[;,])\s*frame-ancestors\s+[^\s;,]/i.test(csp)
    )
      return false
    return !h(k)
  })
  const contentType = h('content-type') ?? ''
  const charset = contentType.match(/charset\s*=\s*"?([^;"\s]+)/i)?.[1] ?? null
  const canonical = canonicalLinks(h('link') ?? '')
  const serverTiming = (h('server-timing') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 20)
    .map((entry) => {
      const [name, ...params] = entry.split(';').map((p) => p.trim())
      const dur = params.find((p) => /^dur=/i.test(p))
      const desc = params.find((p) => /^desc=/i.test(p))
      return {
        name: name ?? '',
        durationMs: dur ? Number(dur.slice(4)) : null,
        description: desc ? desc.slice(5).replace(/"/g, '') : null,
      }
    })
  return {
    security: {
      present,
      missing,
      hsts: h('strict-transport-security')
        ? parseHsts(h('strict-transport-security') ?? '')
        : null,
    },
    caching: {
      cacheControl: h('cache-control'),
      directives: parseCacheControl(h('cache-control') ?? ''),
      etag: h('etag'),
      lastModified: h('last-modified'),
      age: h('age'),
      expires: h('expires'),
      vary: h('vary'),
    },
    content: {
      contentType: contentType || null,
      charset,
      contentEncoding: h('content-encoding'),
      contentLength: h('content-length'),
    },
    xRobotsTag: h('x-robots-tag'),
    canonicalLinkHeaders: canonical,
    serverTiming,
    server: h('server'),
  }
}

function chainFindings(hops: Hop[], loop: boolean, start: string): Finding[] {
  const f: Finding[] = []
  const last = hops[hops.length - 1]
  if (loop)
    f.push(
      finding(
        'redirect-loop-detected',
        start,
        `Redirect chain revisits ${last?.url}.`,
        `Run curl -sIL "${start}" and fix the rule that sends the URL back to itself.`,
        'error',
      ),
    )
  else if (chainError(hops, loop))
    f.push(
      finding(
        last?.location ? 'redirect-limit-reached' : 'redirect-location-missing',
        start,
        last?.location
          ? 'The redirect limit was reached before a final response.'
          : 'The redirect response had no Location target.',
        'Inspect the last redirect and its target before changing internal links.',
        'error',
      ),
    )
  else if (last && last.status >= 400)
    f.push(
      finding(
        'url-status-error',
        start,
        `Final status is HTTP ${last.status}${hops.length > 1 ? ` after ${hops.length - 1} redirects` : ''}.`,
        `Run curl -sIL "${start}" and check server or CDN logs for that status.`,
        'error',
      ),
    )
  const redirects = hops.filter((h) => h.location)
  if (
    redirects.length > 1 &&
    !chainError(hops, loop) &&
    last &&
    last.status < 400
  )
    f.push(
      finding(
        'redirect-chain-multi',
        start,
        `${redirects.length} redirects before the final URL ${last?.url}.`,
        'Point links and the first redirect straight at the final URL.',
      ),
    )
  for (const r of redirects)
    if (r.url.startsWith('https:') && r.location?.startsWith('http:'))
      f.push(
        finding(
          'redirect-https-downgrade',
          start,
          `${r.url} redirects to plain HTTP ${r.location}.`,
          'Fix the redirect target to use https.',
          'error',
        ),
      )
  return f
}

function headerFindings(a: ReturnType<typeof analyzeHeaders>, url: string) {
  const f: Finding[] = []
  if (url.startsWith('https:') && !a.security.hsts)
    f.push(
      finding(
        'hsts-missing',
        url,
        'No Strict-Transport-Security header on the HTTPS response.',
        `Run curl -sI "${url}" and add Strict-Transport-Security with a max-age once every subdomain serves HTTPS.`,
      ),
    )
  else if (url.startsWith('https:') && a.security.hsts?.maxAge === null)
    f.push(
      finding(
        'hsts-max-age-invalid',
        url,
        'The HTTPS response does not have a single readable HSTS max-age.',
        'Check the raw header for a missing, malformed, repeated or oversized max-age.',
      ),
    )
  else if (url.startsWith('https:') && a.security.hsts?.maxAge === 0)
    f.push(
      finding(
        'hsts-disabled',
        url,
        'Strict-Transport-Security has max-age=0, which tells browsers to forget the HSTS policy.',
        'Set a positive max-age if HTTPS is permanent.',
      ),
    )
  const other = a.security.missing.filter(
    (k) => k !== 'strict-transport-security',
  )
  if (other.length)
    f.push(
      finding(
        'security-headers-missing',
        url,
        `Missing security headers: ${other.join(', ')}.`,
        `Run curl -sI "${url}" to confirm, then add them at the server or CDN.`,
      ),
    )
  const ct = a.content.contentType ?? ''
  if (/^(text\/|application\/(json|xml|javascript))/i.test(ct)) {
    if (!a.content.contentEncoding)
      f.push(
        finding(
          'compression-missing',
          url,
          `A ${ct.split(';')[0]} response was sent uncompressed although the request accepted gzip, br and zstd.`,
          `Run curl -sI -H "Accept-Encoding: gzip, br" "${url}" and look for Content-Encoding.`,
        ),
      )
    if (/^text\/html/i.test(ct) && !a.content.charset)
      f.push(
        finding(
          'charset-header-missing',
          url,
          'Content-Type for HTML has no charset parameter.',
          'Add charset=utf-8 to Content-Type or confirm a <meta charset> appears in the first 1024 bytes.',
        ),
      )
  }
  return f
}

export async function httpHeaders(
  input: { url?: string; urls?: string[] },
  ctx: RunContext,
) {
  if (!input.url && !input.urls?.length)
    throw new GwgError('INVALID_INPUT', 'Provide url or urls.')
  const network = new Network({
    timeoutMs: 8000,
    ...ctx.network,
    maxRequests: Math.min(400, ctx.network?.maxRequests ?? 400),
  })
  const session = new CrawlSession({}, network)
  const reasons = [
    'Headers come from GET requests that stop after the response headers; bodies were not downloaded.',
    'Probes run from one location. CDNs can vary headers by region, device or cookie.',
  ]
  const findings: Finding[] = []
  let detail = null
  if (input.url) {
    const start = webUrl(input.url)
    const { hops, headers, loop } = await statusChain(
      network,
      start,
      10,
      session,
    )
    const last = hops[hops.length - 1] as Hop
    const analysis = analyzeHeaders(headers, last.url)
    const error = chainError(hops, loop)
    if (error)
      reasons.push(
        `Redirect check incomplete (${error}). Headers describe the last observed hop.`,
      )
    detail = {
      url: start,
      finalUrl: error ? null : last.url,
      finalStatus: error ? null : last.status,
      ...(error ? { error } : {}),
      chain: hops,
      totalMs: hops.reduce((s, h) => s + h.ms, 0),
      headers,
      ...analysis,
    }
    findings.push(
      ...chainFindings(hops, loop, start),
      ...(error ? [] : headerFindings(analysis, last.url)),
    )
  }
  let bulk = null
  if (input.urls?.length) {
    const list = [...new Set(input.urls.map((u) => webUrl(u)))]
    const rows: {
      url: string
      status: number | null
      finalUrl: string | null
      finalStatus: number | null
      redirects: number
      ms: number
      error?: string
    }[] = new Array(list.length)
    let next = 0
    const worker = async () => {
      while (next < list.length) {
        const i = next++
        const url = list[i] as string
        try {
          const { hops, loop } = await statusChain(network, url, 10, session)
          const last = hops[hops.length - 1] as Hop
          const error = chainError(hops, loop)
          rows[i] = {
            url,
            status: hops[0]?.status ?? null,
            finalUrl: error ? null : last.url,
            finalStatus: error ? null : last.status,
            ...(error ? { error } : {}),
            redirects: hops.filter((h) => h.location).length,
            ms: hops.reduce((s, h) => s + h.ms, 0),
          }
          if (url !== input.url)
            findings.push(...chainFindings(hops, loop, url))
        } catch (error) {
          rows[i] = {
            url,
            status: null,
            finalUrl: null,
            finalStatus: null,
            redirects: 0,
            ms: 0,
            error: failure(error).code,
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(5, list.length) }, worker))
    const counts: Record<string, number> = {}
    for (const r of rows) {
      const key =
        r.finalStatus === null
          ? 'error'
          : `${Math.floor(r.finalStatus / 100)}xx`
      counts[key] = (counts[key] ?? 0) + 1
    }
    bulk = { total: rows.length, byFinalStatusClass: counts, rows }
    if (rows.some((r) => r.error))
      reasons.push(
        'Some URLs could not be checked to completion. See the error codes.',
      )
  }
  const result = report(
    'site.http-headers',
    { detail, bulk },
    [...reasons, ...session.policyNotes],
    findings,
  )
  if (!detail && bulk?.rows.every((r) => r.error))
    result.coverage.status = 'unavailable'
  return result
}
