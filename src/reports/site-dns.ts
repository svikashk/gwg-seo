import { Resolver } from 'node:dns/promises'
import { type Finding, GwgError, report } from '../model.js'
import { finding } from './search-lib.js'
import type { RunContext } from './shared.js'
import { hostOf } from './site-tls.js'

/** The subset of node:dns/promises Resolver this report uses (tests inject a stub). */
export type DnsResolver = {
  resolve4(host: string): Promise<string[]>
  resolve6(host: string): Promise<string[]>
  resolveCname(host: string): Promise<string[]>
  resolveMx(host: string): Promise<{ priority: number; exchange: string }[]>
  resolveNs(host: string): Promise<string[]>
  resolveTxt(host: string): Promise<string[][]>
  resolveCaa(host: string): Promise<
    {
      critical: number
      issue?: string
      issuewild?: string
      iodef?: string
      contactemail?: string
      contactphone?: string
    }[]
  >
  resolveSoa(host: string): Promise<{
    nsname: string
    hostmaster: string
    serial: number
    refresh: number
    retry: number
    expire: number
    minttl: number
  }>
}

const NO_DATA = new Set(['ENODATA', 'ENOTFOUND', 'NOTFOUND', 'ENONAME'])

/** Mechanisms and modifiers that cost a DNS lookup under RFC 7208 section 4.6.4. */
const LOOKUP_TERMS = new Set([
  'include',
  'a',
  'mx',
  'ptr',
  'exists',
  'redirect',
])

/** Parse one SPF record into terms. Pure. */
export function parseSpf(record: string) {
  let reachedAll = false
  const terms = record
    .trim()
    .split(/\s+/)
    .slice(1)
    .filter(Boolean)
    .slice(0, 100)
    .map((raw) => {
      const qualifier = /^[+\-~?]/.test(raw) ? (raw[0] as string) : '+'
      const body =
        qualifier === raw[0] && /^[+\-~?]/.test(raw) ? raw.slice(1) : raw
      const m = body.match(/^([a-z0-9]+)(?:[:=](.*))?$/i)
      const cidr = body.match(/^(a|mx)(\/\d+(?:\/\/\d+)?|\/\/\d+)$/i)
      const name = (m?.[1] ?? cidr?.[1] ?? body).toLowerCase()
      const active = !reachedAll
      if (name === 'all') reachedAll = true
      return {
        raw,
        qualifier,
        name,
        value: m?.[2] ?? cidr?.[2] ?? '',
        lookup: active && LOOKUP_TERMS.has(name),
      }
    })
  const all = terms.find((t) => t.name === 'all')
  if (all)
    for (const term of terms) if (term.name === 'redirect') term.lookup = false
  return {
    terms,
    directLookups: terms.filter((t) => t.lookup).length,
    all: all ? `${all.qualifier}all` : null,
    redirect: terms.find((t) => t.name === 'redirect')?.value ?? null,
  }
}

/** Parse a DMARC record's tags (RFC 7489). Pure. */
export function parseDmarc(record: string) {
  const tags: Record<string, string> = {}
  for (const part of record.split(';')) {
    const i = part.indexOf('=')
    if (i > 0)
      tags[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim()
  }
  return {
    policy: tags.p?.toLowerCase() ?? null,
    subdomainPolicy: tags.sp?.toLowerCase() ?? null,
    pct: tags.pct ? Number(tags.pct) : 100,
    rua: (tags.rua ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    ruf: (tags.ruf ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    adkim: tags.adkim ?? 'r',
    aspf: tags.aspf ?? 'r',
    tags,
  }
}

type Txt = (host: string) => Promise<string[]>

/**
 * Count SPF DNS lookups recursively through include and redirect, as a
 * receiver evaluating the record would, bounded to 30 queried records.
 */
export async function countSpfLookups(
  domain: string,
  txt: Txt,
  record?: string,
) {
  let total = 0
  let fetched = 0
  const errors: string[] = []
  const tree: { domain: string; lookups: number; depth: number }[] = []
  const walk = async (d: string, depth: number, record?: string) => {
    let spf = record
    if (spf === undefined) {
      if (fetched >= 30 || depth > 10) {
        errors.push(`Stopped expanding at ${d} (bounded).`)
        return
      }
      fetched++
      const recs = (await txt(d)).filter((r) => /^v=spf1(\s|$)/i.test(r))
      if (recs.length !== 1) {
        errors.push(`${d}: ${recs.length} SPF records (expected 1).`)
        return
      }
      spf = recs[0] as string
    }
    const parsed = parseSpf(spf)
    if (spf.trim().split(/\s+/).length > 101)
      errors.push(`Stopped at 100 SPF terms at ${d}.`)
    if (
      parsed.terms.some(
        (t) =>
          t.lookup &&
          ['include', 'redirect'].includes(t.name) &&
          t.value.includes('%'),
      )
    )
      errors.push(`SPF macros at ${d} were not expanded.`)
    total += parsed.directLookups
    tree.push({ domain: d, lookups: parsed.directLookups, depth })
    for (const t of parsed.terms)
      if (t.lookup && t.name === 'include' && t.value && !t.value.includes('%'))
        await walk(t.value.toLowerCase(), depth + 1)
    if (parsed.redirect && !parsed.all && !parsed.redirect.includes('%'))
      await walk(parsed.redirect.toLowerCase(), depth + 1)
  }
  await walk(domain, 0, record)
  return { total, tree, errors }
}

async function safe<T>(
  fn: () => Promise<T>,
  fallback: T,
  errors: string[],
  label: string,
): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    const code = (error as { code?: string }).code ?? ''
    if (!NO_DATA.has(code)) errors.push(`${label}: ${code || 'lookup failed'}`)
    return fallback
  }
}

export async function dnsCheck(
  input: { domain: string; dkimSelectors?: string[] },
  ctx: RunContext,
) {
  const domain = hostOf(input.domain)
  if (/^[\d.]+$/.test(domain) || domain.includes(':') || !domain.includes('.'))
    throw new GwgError(
      'INVALID_INPUT',
      'Provide a domain name, not an IP address.',
    )
  const resolver: DnsResolver =
    ctx.dns ?? new Resolver({ timeout: 3000, tries: 2 })
  const errors: string[] = []
  const join = (rows: string[][]) => rows.map((r) => r.join(''))
  const [a, aaaa, cname, mx, ns, txt, caa, soa, dmarcTxt] = await Promise.all([
    safe(() => resolver.resolve4(domain), [], errors, 'A'),
    safe(() => resolver.resolve6(domain), [], errors, 'AAAA'),
    safe(() => resolver.resolveCname(domain), [], errors, 'CNAME'),
    safe(() => resolver.resolveMx(domain), [], errors, 'MX'),
    safe(() => resolver.resolveNs(domain), [], errors, 'NS'),
    safe(
      async () => join(await resolver.resolveTxt(domain)),
      [],
      errors,
      'TXT',
    ),
    safe(() => resolver.resolveCaa(domain), [], errors, 'CAA'),
    safe(() => resolver.resolveSoa(domain), null, errors, 'SOA'),
    safe(
      async () => join(await resolver.resolveTxt(`_dmarc.${domain}`)),
      [],
      errors,
      'DMARC',
    ),
  ])
  const spfRecords = txt.filter((r) => /^v=spf1(\s|$)/i.test(r))
  let spf = null
  if (spfRecords.length === 1) {
    const r = await countSpfLookups(
      domain,
      async (d) =>
        safe(
          async () => join(await resolver.resolveTxt(d)),
          [],
          errors,
          `SPF ${d}`,
        ),
      spfRecords[0],
    )
    spf = {
      record: spfRecords[0] as string,
      ...parseSpf(spfRecords[0] as string),
      totalLookups: r.total,
      limit: 10,
      includes: r.tree,
      expansionNotes: r.errors,
    }
  }
  const dmarcRecords = dmarcTxt.filter((r) => /^v=DMARC1\s*(;|$)/i.test(r))
  const dmarc =
    dmarcRecords.length === 1
      ? {
          record: dmarcRecords[0] as string,
          ...parseDmarc(dmarcRecords[0] as string),
        }
      : null
  const dkim: {
    selector: string
    found: boolean
    revoked: boolean
    keyType: string | null
  }[] = []
  for (const sel of input.dkimSelectors ?? []) {
    const recs = await safe(
      async () =>
        join(await resolver.resolveTxt(`${sel}._domainkey.${domain}`)),
      [],
      errors,
      `DKIM ${sel}`,
    )
    const rec = recs.find((r) => /(^|;)\s*p=/i.test(r))
    const tags = rec ? parseDmarc(rec).tags : {}
    dkim.push({
      selector: sel,
      found: !!rec,
      revoked: !!rec && !tags.p,
      keyType: rec ? (tags.k ?? 'rsa') : null,
    })
  }
  const at = `dns:${domain}`
  const f: Finding[] = []
  const nullMx = mx.length === 1 && mx[0]?.exchange === ''
  const hasInboundMx = mx.length > 0 && !nullMx
  const failed = (kind: string) => errors.some((e) => e.startsWith(`${kind}:`))
  if (!failed('TXT') && spfRecords.length === 0)
    f.push(
      finding(
        'spf-missing',
        at,
        `No SPF (v=spf1) TXT record at ${domain}.`,
        `Run dig +short TXT ${domain} and publish one SPF record listing every service that sends as this domain.`,
        'review',
      ),
    )
  else if (spfRecords.length > 1)
    f.push(
      finding(
        'spf-multiple-records',
        at,
        `${spfRecords.length} SPF records found; receivers treat this as a permanent error (RFC 7208).`,
        `Run dig +short TXT ${domain} and merge them into one v=spf1 record.`,
        'error',
      ),
    )
  if (spf && spf.totalLookups > 10)
    f.push(
      finding(
        'spf-lookup-limit',
        at,
        `Static expansion found ${spf.totalLookups} DNS lookup terms. A path evaluating more than 10 fails. Check which mechanisms are actually reached.`,
        'Remove unused include: entries or replace some with ip4:/ip6: ranges, then recount.',
        'error',
      ),
    )
  if (spf?.all === '+all')
    f.push(
      finding(
        'spf-pass-all',
        at,
        'SPF ends in +all, which authorizes every server on the internet.',
        'Change it to ~all or -all after listing your real senders.',
        'error',
      ),
    )
  if (dmarcRecords.length > 1)
    f.push(
      finding(
        'dmarc-multiple-records',
        at,
        'Multiple DMARC records returned.',
        'Check the TXT records and publish one DMARC policy.',
      ),
    )
  else if (!dmarc && !failed('DMARC'))
    f.push(
      finding(
        'dmarc-missing',
        at,
        `No DMARC record at _dmarc.${domain}.`,
        `Run dig +short TXT _dmarc.${domain}; start with v=DMARC1; p=none; rua=mailto:... and tighten once reports are clean.`,
        'review',
      ),
    )
  else if (dmarc?.policy === 'none')
    f.push(
      finding(
        'dmarc-policy-none',
        at,
        `DMARC policy is p=none, which requests no quarantine or rejection. Check reporting separately.`,
        'Review aggregate (rua) reports, then move to p=quarantine and later p=reject.',
      ),
    )
  if (dmarc && !dmarc.rua.length)
    f.push(
      finding(
        'dmarc-no-reports',
        at,
        'DMARC has no rua address, so you receive no aggregate reports.',
        'Add rua=mailto:<address> to the _dmarc record.',
      ),
    )
  for (const d of dkim)
    if (!failed(`DKIM ${d.selector}`) && (!d.found || d.revoked))
      f.push(
        finding(
          'dkim-selector-missing',
          at,
          `DKIM selector ${d.selector} ${d.found ? 'has an empty p= (revoked key)' : 'has no key record'}.`,
          `Run dig +short TXT ${d.selector}._domainkey.${domain} and compare with the selector in a sent message's DKIM-Signature header.`,
        ),
      )
  if (!caa.length && !errors.some((e) => e.startsWith('CAA')))
    f.push(
      finding(
        'caa-missing',
        at,
        'No CAA record at this exact host. A parent policy may still apply.',
        `Run dig CAA ${domain}; optionally publish CAA naming the CAs you use.`,
      ),
    )
  const reasons = [
    'Records come from one recursive resolver at one moment; caches and TTLs can delay changes.',
    'MX records describe inbound mail routing. Confirm outbound sending with the domain owner before changing SPF or DMARC.',
    'CAA is read at the exact name only; CAs also climb to parent domains.',
  ]
  if (!input.dkimSelectors?.length)
    reasons.push(
      'DKIM was not checked: selectors cannot be listed from DNS, pass dkimSelectors.',
    )
  if (spf?.expansionNotes.length)
    reasons.push(
      'SPF expansion was incomplete. Check expansionNotes before interpreting the count.',
    )
  if (errors.length)
    reasons.push(`Some lookups failed: ${errors.slice(0, 10).join('; ')}.`)
  const result = report(
    'site.dns',
    {
      domain,
      records: { a, aaaa, cname, mx, ns, txt: txt.slice(0, 50), caa, soa },
      email: {
        sendsMail: null,
        hasInboundMx: failed('MX') ? null : hasInboundMx,
        nullMx,
        spf,
        dmarc,
        dkim,
      },
      errors,
    },
    reasons,
    f,
  )
  if (
    !a.length &&
    !aaaa.length &&
    !mx.length &&
    !cname.length &&
    !caa.length &&
    !dmarcTxt.length &&
    !dkim.some((d) => d.found) &&
    !ns.length &&
    !soa &&
    !txt.length
  )
    result.coverage.status = 'unavailable'
  return result
}
