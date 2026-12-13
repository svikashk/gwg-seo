import type { DetailedPeerCertificate, PeerCertificate } from 'node:tls'
import tls from 'node:tls'
import { type Finding, failure, GwgError, report } from '../model.js'
import { Network, resolvePublic } from '../network.js'
import { finding } from './search-lib.js'
import type { RunContext } from './shared.js'
import { chainError, statusChain } from './site-headers.js'

const DAY = 86_400_000

/** Normalize a URL or bare hostname to a lowercase hostname. */
export function hostOf(input: string): string {
  const raw = input.trim()
  let host = raw
  try {
    host = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).hostname
  } catch {
    throw new GwgError('INVALID_INPUT', 'Provide a hostname or URL.')
  }
  host = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host.length > 253)
    throw new GwgError('INVALID_INPUT', 'Provide a hostname or URL.')
  return host
}

type CertLike = Pick<
  PeerCertificate,
  'subject' | 'issuer' | 'valid_from' | 'valid_to' | 'subjectaltname'
> & {
  fingerprint256?: string
  serialNumber?: string
  issuerCertificate?: CertLike
}

const name = (o: unknown) => {
  const r = (o ?? {}) as Record<string, string | string[]>
  const v = r.CN ?? r.O ?? ''
  return Array.isArray(v) ? v.join(', ') : v
}

/** Pure summary of a peer certificate: names, validity, host match and chain. */
export function summarizeCertificate(cert: CertLike, host: string, now: Date) {
  const sans = (cert.subjectaltname ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^(DNS|IP Address):/.test(s))
    .map((s) => s.replace(/^(DNS|IP Address):/, ''))
    .slice(0, 200)
  const validTo = new Date(cert.valid_to)
  const validFrom = new Date(cert.valid_from)
  const mismatch = tls.checkServerIdentity(host, cert as PeerCertificate)
  const chain: { subject: string; issuer: string }[] = []
  let node: CertLike | undefined = cert
  const seen = new Set<string>()
  while (node && chain.length < 10) {
    const key = node.fingerprint256 ?? `${name(node.subject)}|${chain.length}`
    if (seen.has(key)) break
    seen.add(key)
    chain.push({ subject: name(node.subject), issuer: name(node.issuer) })
    node = node.issuerCertificate
  }
  return {
    subject: name(cert.subject),
    issuer: name(cert.issuer),
    issuerOrganization:
      (cert.issuer as unknown as Record<string, string>)?.O ?? '',
    subjectAltNames: sans,
    hostMatches: !mismatch,
    validFrom: Number.isNaN(validFrom.getTime())
      ? null
      : validFrom.toISOString(),
    validTo: Number.isNaN(validTo.getTime()) ? null : validTo.toISOString(),
    daysToExpiry: Number.isNaN(validTo.getTime())
      ? null
      : Math.floor((validTo.getTime() - now.getTime()) / DAY),
    notYetValid: validFrom.getTime() > now.getTime(),
    fingerprint256: cert.fingerprint256 ?? null,
    chain,
  }
}

export type TlsHandshake = {
  authorized: boolean
  authorizationError: string | null
  protocol: string | null
  cipher: { name: string; version: string } | null
  certificate: CertLike | null
}

/** Complete a TLS handshake (with SNI) to a pinned address and disconnect. */
function handshake(
  address: string,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<TlsHandshake> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: address,
      port,
      servername: /^[\d.]+$|:/.test(host) ? undefined : host,
      rejectUnauthorized: false,
      ALPNProtocols: ['http/1.1'],
    })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new GwgError('TIMEOUT', 'TLS handshake exceeded its time limit.'))
    }, timeoutMs)
    socket.once('secureConnect', () => {
      clearTimeout(timer)
      const peer = socket.getPeerCertificate(true) as DetailedPeerCertificate
      const cipher = socket.getCipher()
      resolve({
        authorized: socket.authorized,
        authorizationError: socket.authorizationError
          ? String(socket.authorizationError)
          : null,
        protocol: socket.getProtocol(),
        cipher: cipher ? { name: cipher.name, version: cipher.version } : null,
        certificate: peer && Object.keys(peer).length ? peer : null,
      })
      socket.end()
    })
    socket.once('error', () => {
      clearTimeout(timer)
      reject(new GwgError('TLS_FAILED', 'TLS handshake failed.'))
    })
  })
}

export async function tlsCheck(
  input: { host: string; port?: number },
  ctx: RunContext,
) {
  const host = hostOf(input.host)
  const port = input.port ?? 443
  const timeoutMs = Math.min(ctx.network?.timeoutMs ?? 8000, 15000)
  const addresses = await resolvePublic(host, {
    allowPrivate: ctx.network?.allowPrivate,
    timeoutMs,
  })
  const first = addresses[0] as { address: string; family: number }
  const hs = await handshake(first.address, host, port, timeoutMs)
  const now = ctx.now ?? new Date()
  const cert = hs.certificate
    ? summarizeCertificate(hs.certificate, host, now)
    : null
  const findings: Finding[] = []
  const at = `https://${host}${port === 443 ? '' : `:${port}`}/`
  const verify = `Run openssl s_client -connect ${host}:${port} -servername ${host} </dev/null and read the certificate and verify result.`
  if (!cert)
    findings.push(
      finding(
        'tls-no-certificate',
        at,
        'The server presented no certificate.',
        verify,
        'error',
      ),
    )
  if (cert && !cert.hostMatches)
    findings.push(
      finding(
        'tls-host-mismatch',
        at,
        `Certificate names (${cert.subjectAltNames.slice(0, 5).join(', ') || cert.subject}) do not cover ${host}.`,
        verify,
        'error',
      ),
    )
  if (cert?.notYetValid)
    findings.push(
      finding(
        'tls-not-yet-valid',
        at,
        `Certificate validity begins at ${cert.validFrom}.`,
        verify,
        'error',
      ),
    )
  if (cert?.daysToExpiry !== null && cert?.daysToExpiry !== undefined) {
    if (cert.daysToExpiry < 0)
      findings.push(
        finding(
          'tls-expired',
          at,
          `Certificate expired at ${cert.validTo}.`,
          verify,
          'error',
        ),
      )
    else if (cert.daysToExpiry <= 14)
      findings.push(
        finding(
          'tls-expiring-soon',
          at,
          `Certificate expires in ${cert.daysToExpiry} days (${cert.validTo}).`,
          `${verify} Then check that automatic renewal is running.`,
        ),
      )
  }
  if (
    !hs.authorized &&
    hs.authorizationError &&
    hs.authorizationError !== 'ERR_TLS_CERT_ALTNAME_INVALID'
  )
    findings.push(
      finding(
        'tls-untrusted-chain',
        at,
        `Node's default trust store rejected the chain: ${hs.authorizationError}.`,
        `${verify} A missing intermediate shows as "unable to verify the first certificate".`,
        'error',
      ),
    )
  if (hs.protocol && /^(SSLv|TLSv1(\.1)?$)/.test(hs.protocol))
    findings.push(
      finding(
        'tls-old-protocol',
        at,
        `Negotiated ${hs.protocol}; TLS 1.0 and 1.1 are deprecated (RFC 8996).`,
        verify,
      ),
    )
  let redirect: {
    from: string
    chain: { url: string; status: number }[]
    endsOnHttps: boolean | null
    error?: string
  } = { from: `http://${host}/`, chain: [], endsOnHttps: null }
  if (port === 443) {
    try {
      const network = new Network({
        timeoutMs,
        ...ctx.network,
        maxRequests: 12,
      })
      const { hops, loop } = await statusChain(network, `http://${host}/`, 5)
      const last = hops[hops.length - 1]
      const error = chainError(hops, loop)
      redirect = {
        from: `http://${host}/`,
        chain: hops.map((h) => ({ url: h.url, status: h.status })),
        endsOnHttps:
          error || !last
            ? null
            : last.url.startsWith('https:') && last.status < 400,
        ...(error ? { error } : {}),
      }
      if (error)
        findings.push(
          finding(
            'http-redirect-incomplete',
            redirect.from,
            `The HTTP redirect check stopped (${error}).`,
            'Inspect the last recorded hop and its Location header before deciding where HTTP requests end.',
            'error',
          ),
        )
      else if (last?.url.startsWith('https:') && last.status >= 400)
        findings.push(
          finding(
            'http-redirect-target-error',
            redirect.from,
            `The HTTPS destination returned HTTP ${last.status}.`,
            'Check the destination URL and the status it serves to anonymous visitors.',
            'error',
          ),
        )
      else if (!redirect.endsOnHttps)
        findings.push(
          finding(
            'http-not-redirected',
            `http://${host}/`,
            `http://${host}/ ends at ${last?.url} (HTTP ${last?.status}) instead of an HTTPS URL.`,
            `Run curl -sIL "http://${host}/" and add a permanent redirect to https.`,
          ),
        )
    } catch (error) {
      redirect.error = failure(error).code
    }
  }
  const reasons = [
    'One handshake to the first resolved address; other addresses or CDN edges can serve different certificates.',
    "Chain trust uses Node.js's bundled root store, which can differ from browsers.",
  ]
  if (redirect.error)
    reasons.push(`The http:// redirect check failed (${redirect.error}).`)
  if (port !== 443)
    reasons.push('The http to https redirect check runs only for port 443.')
  return report(
    'site.tls',
    {
      host,
      port,
      address: first.address,
      protocol: hs.protocol,
      cipher: hs.cipher,
      authorized: hs.authorized,
      authorizationError: hs.authorizationError,
      certificate: cert,
      httpRedirect: redirect,
    },
    reasons,
    findings,
  )
}
