import { lookup, reverse } from 'node:dns/promises'
import ipaddr from 'ipaddr.js'
import { failure } from '../model.js'
import { providerJson } from '../providers/http.js'

/**
 * How each crawler family (as named by site.server-logs) can be verified.
 * Range lists are the vendors' own published JSON files; hostname suffixes are
 * the vendors' documented reverse-DNS domains (forward-confirmed).
 */
export const VERIFICATION: Record<
  string,
  { ranges: string[]; hostnames: string[] }
> = {
  Google: {
    ranges: [
      'https://developers.google.com/static/crawling/ipranges/common-crawlers.json',
      'https://developers.google.com/static/crawling/ipranges/special-crawlers.json',
      'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers.json',
      'https://developers.google.com/static/crawling/ipranges/user-triggered-fetchers-google.json',
    ],
    hostnames: ['googlebot.com', 'google.com', 'googleusercontent.com'],
  },
  Bing: {
    ranges: ['https://www.bing.com/toolbox/bingbot.json'],
    hostnames: ['search.msn.com'],
  },
  'OpenAI GPTBot': {
    ranges: ['https://openai.com/gptbot.json'],
    hostnames: [],
  },
  'OpenAI SearchBot': {
    ranges: ['https://openai.com/searchbot.json'],
    hostnames: [],
  },
  'OpenAI ChatGPT-User': {
    ranges: ['https://openai.com/chatgpt-user.json'],
    hostnames: [],
  },
  Perplexity: {
    ranges: [
      'https://www.perplexity.ai/perplexitybot.json',
      'https://www.perplexity.ai/perplexity-user.json',
    ],
    hostnames: [],
  },
  Apple: {
    ranges: ['https://search.developer.apple.com/applebot.json'],
    hostnames: ['applebot.apple.com'],
  },
  Amazon: { ranges: [], hostnames: ['crawl.amazonbot.amazon'] },
  Yandex: { ranges: [], hostnames: ['yandex.ru', 'yandex.net', 'yandex.com'] },
  Baidu: { ranges: [], hostnames: ['baidu.com', 'baidu.jp'] },
}

export type Resolver = {
  reverse(ip: string): Promise<string[]>
  lookup(host: string): Promise<string[]>
}
const systemResolver: Resolver = {
  reverse: (ip) => reverse(ip),
  lookup: async (host) =>
    (await lookup(host, { all: true, verbatim: true })).map((a) => a.address),
}
let resolver: Resolver = systemResolver
/** Replace DNS resolution (tests). Pass undefined to restore system DNS. */
export function setDnsResolver(value: Resolver | undefined) {
  resolver = value ?? systemResolver
}

export type Verdict = 'verified' | 'spoofed' | 'unverifiable'
type Cidr = [ipaddr.IPv4 | ipaddr.IPv6, number]

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function parsePrefixes(data: Record<string, unknown>): Cidr[] {
  const out: Cidr[] = []
  const list = Array.isArray(data.prefixes) ? data.prefixes : []
  for (const p of list.slice(0, 20000)) {
    const entry = p as Record<string, unknown>
    const value = entry.ipv4Prefix ?? entry.ipv6Prefix
    if (typeof value !== 'string') continue
    try {
      out.push(ipaddr.parseCIDR(value) as Cidr)
    } catch {}
  }
  return out
}
function inRanges(ip: string, ranges: Cidr[]) {
  let addr: ipaddr.IPv4 | ipaddr.IPv6
  try {
    addr = ipaddr.process(ip)
  } catch {
    return false
  }
  return ranges.some(([net, bits]) => {
    if (addr.kind() !== net.kind()) return false
    return addr.match([net, bits] as never)
  })
}

export type VerifyContext = {
  fetch?: typeof globalThis.fetch
  maxIps?: number
  concurrency?: number
}

/**
 * Verify claimed crawler IPs. Returns a verdict per family+IP and coverage
 * notes. "spoofed" means a verification method existed and definitively
 * failed; network or DNS errors give "unverifiable".
 */
export async function verifyCrawlers(
  claims: Map<string, Set<string>>,
  options: VerifyContext = {},
) {
  const reasons: string[] = []
  const methods: Record<string, string> = {}
  const verdicts = new Map<string, Map<string, Verdict>>()
  const rangeCache = new Map<string, Promise<Cidr[] | undefined>>()
  const loadRange = (url: string) => {
    let pending = rangeCache.get(url)
    if (!pending) {
      pending = providerJson({
        provider: 'Crawler IP ranges',
        url,
        fetch: options.fetch,
        maxBytes: 2_000_000,
        timeoutMs: 20000,
      })
        .then(parsePrefixes)
        .catch((error) => {
          reasons.push(
            `Published IP range list ${url} could not be loaded (${failure(error).code}).`,
          )
          return undefined
        })
      rangeCache.set(url, pending)
    }
    return pending
  }
  const maxIps = options.maxIps ?? 500
  let checked = 0,
    skipped = 0
  const jobs: (() => Promise<void>)[] = []
  for (const [family, ips] of [...claims].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const how = VERIFICATION[family]
    const out = new Map<string, Verdict>()
    verdicts.set(family, out)
    if (!how) {
      methods[family] = 'none'
      for (const ip of ips) out.set(ip, 'unverifiable')
      continue
    }
    methods[family] = [
      how.ranges.length ? 'published-ranges' : '',
      how.hostnames.length ? 'reverse-dns' : '',
    ]
      .filter(Boolean)
      .join('+')
    for (const ip of [...ips].sort()) {
      if (checked >= maxIps) {
        out.set(ip, 'unverifiable')
        skipped++
        continue
      }
      checked++
      jobs.push(async () => {
        let definitive = true
        if (how.ranges.length) {
          const lists = await Promise.all(how.ranges.map(loadRange))
          if (lists.some((l) => l && inRanges(ip, l))) {
            out.set(ip, 'verified')
            return
          }
          if (lists.some((l) => !l)) definitive = false
        }
        if (how.hostnames.length) {
          try {
            const names = await withTimeout(resolver.reverse(ip), 5000)
            for (const name of names.slice(0, 5)) {
              const host = name.toLowerCase().replace(/\.$/, '')
              if (
                !how.hostnames.some((s) => host === s || host.endsWith(`.${s}`))
              )
                continue
              const forward = await withTimeout(resolver.lookup(host), 5000)
              const want = ipaddr.process(ip).toNormalizedString()
              if (
                forward.some((a) => {
                  try {
                    return ipaddr.process(a).toNormalizedString() === want
                  } catch {
                    return false
                  }
                })
              ) {
                out.set(ip, 'verified')
                return
              }
            }
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            // No PTR record is a definitive answer; timeouts are not.
            if (code !== 'ENOTFOUND' && code !== 'ENODATA') definitive = false
          }
        }
        out.set(ip, definitive ? 'spoofed' : 'unverifiable')
      })
    }
  }
  const concurrency = options.concurrency ?? 10
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (next < jobs.length) {
        const job = jobs[next++]
        await job?.()
      }
    }),
  )
  if (skipped)
    reasons.push(
      `Verification stopped at ${maxIps} unique IPs; ${skipped} further IPs are counted as unverifiable.`,
    )
  return { verdicts, methods, reasons }
}
