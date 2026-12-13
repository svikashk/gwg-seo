import { isIP } from 'node:net'
import { domainToASCII } from 'node:url'
import { z } from 'zod'
import { failure, report } from '../model.js'
import { Network } from '../network.js'
import { define, type RunContext, url } from './shared.js'
import { favicon } from './site-identifiers-icons.js'

const bootstrapUrl = 'https://data.iana.org/rdap/dns.json'
const asciiName = (input: string) => {
  if (!input || input.length > 1024 || /[\s\p{Cc}/\\?#:@%[\]]/u.test(input))
    return ''
  const name = domainToASCII(input).toLowerCase().replace(/\.$/, '')
  if (
    name.length > 253 ||
    isIP(name) ||
    !name.includes('.') ||
    /\.\d+$/.test(name)
  )
    return ''
  return name
    .split('.')
    .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ? name
    : ''
}

// The provider comes only from IANA. Resolve the longest matching suffix
// before filtering endpoints, so an unsafe entry never broadens the lookup.
function registryFor(raw: unknown, domain: string) {
  const services = z
    .object({
      services: z.array(z.tuple([z.array(z.string()), z.array(z.string())])),
    })
    .parse(raw).services
  let longest = 0
  const candidates: string[] = []
  for (const [suffixes, bases] of services) {
    let match = 0
    for (const item of suffixes) {
      const suffix = item.toLowerCase()
      if (suffix && (domain === suffix || domain.endsWith(`.${suffix}`)))
        match = Math.max(match, suffix.length)
    }
    if (!match || match < longest) continue
    if (match > longest) candidates.length = 0
    longest = match
    for (const base of bases) candidates.push(base)
  }
  for (const base of candidates) {
    if (
      base.length > 2048 ||
      !/^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-z0-9./_~-]*)?$/i.test(base)
    )
      continue
    const u = URL.parse(base)
    if (!u || !asciiName(u.hostname)) continue
    if (!u.pathname.endsWith('/')) u.pathname += '/'
    return new URL(`domain/${domain}`, u).href
  }
  return null
}

const eventTime = z.iso.datetime({ offset: true })
const rdapDomain = z.object({
  objectClassName: z.literal('domain'),
  ldhName: z.string().optional(),
  unicodeName: z.string().optional(),
  events: z
    .array(
      z.object({ eventAction: z.string(), eventDate: z.unknown().optional() }),
    )
    .optional(),
})
async function registration(input: { domain: string }, ctx: RunContext) {
  const domain = asciiName(input.domain)
  const now = ctx.now ?? new Date()
  const network = new Network({
    allowPrivate: false,
    timeoutMs: Math.min(ctx.network?.timeoutMs ?? 8000, 8000),
    maxBytes: Math.min(ctx.network?.maxBytes ?? 3000000, 3000000),
    maxRequests: Math.min(ctx.network?.maxRequests ?? 2, 2),
  })
  let registryUrl: string | null = null
  let httpStatus: number | null = null
  const result = (registeredAt: string | null, reason?: string) => {
    const out = report(
      'site.registration',
      {
        domain,
        asOf: now.toISOString(),
        bootstrapUrl,
        registryUrl,
        httpStatus,
        registeredAt,
        ageDays: registeredAt
          ? Math.floor((now.getTime() - Date.parse(registeredAt)) / 86400000)
          : null,
        providerCostUsd: 0,
        limitation:
          'The registry event alone cannot establish launch date, ownership history, availability or ranking impact.',
      },
      reason ? [reason] : [],
    )
    if (!registeredAt) out.coverage.status = 'unavailable'
    return out
  }
  try {
    const bootstrap = await network.single(bootstrapUrl, 2000000)
    if (bootstrap.status !== 200)
      return result(
        null,
        `IANA bootstrap returned HTTP ${bootstrap.status}. Retry after checking registry availability.`,
      )
    registryUrl = registryFor(JSON.parse(bootstrap.body), domain)
    if (!registryUrl)
      return result(
        null,
        'IANA listed no supported HTTPS RDAP service for this suffix. Check the registry directly.',
      )
    const response = await network.single(registryUrl, 1000000)
    httpStatus = response.status
    if (httpStatus !== 200) {
      if (httpStatus === 404)
        return result(
          null,
          'Registry returned HTTP 404. Check the exact registered domain and omit any subdomain. This does not establish availability.',
        )
      if (httpStatus === 429)
        return result(
          null,
          'Registry returned HTTP 429. Wait for its rate limit to reset before retrying.',
        )
      return result(
        null,
        `Registry returned HTTP ${httpStatus}. Redirects and referrals are disabled. Check the registry directly.`,
      )
    }
    const data = rdapDomain.parse(JSON.parse(response.body))
    if (asciiName(data.ldhName ?? data.unicodeName ?? '') !== domain)
      return result(
        null,
        'RDAP response did not identify the requested domain. Verify the domain at the registry.',
      )
    const events =
      data.events?.filter((e) => e.eventAction === 'registration') ?? []
    if (!events.length)
      return result(
        null,
        'No public registration event. The registry may suppress dates. Check your registrar records.',
      )
    const dates = new Set<string>()
    for (const event of events) {
      const stamp = eventTime.safeParse(event.eventDate)
      if (
        !stamp.success ||
        !/T\d\d:\d\d:\d\d/.test(stamp.data) ||
        !Number.isFinite(Date.parse(stamp.data))
      )
        return result(
          null,
          'Invalid RDAP registration timestamp. Check your registrar records.',
        )
      const date = new Date(stamp.data)
      if (date > now)
        return result(
          null,
          'Registration timestamp is in the future. Check the registry and system clock.',
        )
      dates.add(date.toISOString())
    }
    if (dates.size !== 1)
      return result(
        null,
        'Conflicting registration events. Verify registration history at the registry.',
      )
    return result([...dates][0] ?? null)
  } catch (error) {
    const kind =
      error instanceof SyntaxError || error instanceof z.ZodError
        ? 'invalid response'
        : failure(error).code
    return result(
      null,
      `${registryUrl ? 'RDAP' : 'IANA'} lookup failed (${kind}). Check registry availability and retry later.`,
    )
  }
}

export const reports = [
  define({
    id: 'site.registration',
    category: 'site',
    requires: ['web'],
    description:
      'Read the exact domain’s public RDAP registration event and age in days via IANA. No API key or provider charge. Registries can suppress dates or throttle requests.',
    schema: z.strictObject({
      domain: z
        .string()
        .trim()
        .max(1024)
        .refine(
          (value) => !!asciiName(value),
          'Provide a bare registered domain, such as example.co.uk, without a URL, path or port.',
        )
        .describe(
          'Exact registered domain, including the suffix. Unicode accepted. The registry receives this name.',
        ),
    }),
    run: registration,
  }),
  define({
    id: 'page.favicon',
    category: 'site',
    requires: ['web'],
    description:
      'Inspect favicon links, HTTP status, image headers, MIME and sizes from public HTML. No API charge. Reads up to ten declarations and checks a conventional fallback when needed.',
    schema: z.strictObject({
      url,
      includeExternal: z
        .boolean()
        .optional()
        .describe(
          'Also request cross-origin icon URLs and follow cross-origin icon redirects. Defaults to false.',
        ),
    }),
    run: favicon,
  }),
]
