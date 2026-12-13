import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isIP } from 'node:net'
import { type Finding, GwgError, report } from '../model.js'
import { type Verdict, verifyCrawlers } from './deep-render-verify.js'
import type { RunContext } from './shared.js'

export const FAMILIES: [RegExp, string][] = [
  [/adsbot-google/i, 'Google AdsBot'],
  [/googlebot|google-inspectiontool|googleother/i, 'Google'],
  [/google-extended/i, 'Google-Extended'],
  [/bingbot|bingpreview/i, 'Bing'],
  [/gptbot/i, 'OpenAI GPTBot'],
  [/oai-searchbot/i, 'OpenAI SearchBot'],
  [/chatgpt-user/i, 'OpenAI ChatGPT-User'],
  [/claudebot|claude-searchbot|claude-user|anthropic/i, 'Anthropic'],
  [/perplexity/i, 'Perplexity'],
  [/applebot/i, 'Apple'],
  [/ccbot/i, 'Common Crawl'],
  [/bytespider/i, 'ByteDance'],
  [/meta-externalagent|facebookexternalhit/i, 'Meta'],
  [/amazonbot/i, 'Amazon'],
  [/duckduckbot/i, 'DuckDuckGo'],
  [/yandex/i, 'Yandex'],
  [/baiduspider/i, 'Baidu'],
  [/ahrefsbot|semrushbot|mj12bot|dotbot/i, 'SEO tools'],
  [/bot|crawler|spider|slurp/i, 'Other bots'],
]
/** Crawler families that fetch content for AI assistants or model training. */
export const AI_FAMILIES = [
  'OpenAI GPTBot',
  'OpenAI SearchBot',
  'OpenAI ChatGPT-User',
  'Anthropic',
  'Perplexity',
  'Apple',
  'Common Crawl',
  'ByteDance',
  'Meta',
  'Amazon',
]
/** robots.txt tokens that govern each AI family. */
export const ROBOTS_TOKENS: Record<string, string[]> = {
  'OpenAI GPTBot': ['GPTBot'],
  'OpenAI SearchBot': ['OAI-SearchBot'],
  'OpenAI ChatGPT-User': ['ChatGPT-User'],
  Anthropic: ['ClaudeBot', 'Claude-SearchBot', 'Claude-User'],
  Perplexity: ['PerplexityBot', 'Perplexity-User'],
  Apple: ['Applebot'],
  'Common Crawl': ['CCBot'],
  ByteDance: ['Bytespider'],
  Meta: ['meta-externalagent'],
  Amazon: ['Amazonbot'],
}
const LINE =
  /^(\S+) \S+ \S+ \[([^\]]+)\] "(?:(\S+) (\S+)[^"]*|[^"]*)" (\d{3}) (\S+)(?: "[^"]*" "([^"]*)")?/
const MONTHS: Record<string, string> = {
  Jan: '01',
  Feb: '02',
  Mar: '03',
  Apr: '04',
  May: '05',
  Jun: '06',
  Jul: '07',
  Aug: '08',
  Sep: '09',
  Oct: '10',
  Nov: '11',
  Dec: '12',
}

export type LogEntry = {
  /** Absent when the log did not supply a request method. */
  method?: string
  host?: string
  ip: string
  day: string
  path: string
  /** Query string without the leading ?, if any (first 300 characters). */
  query: string
  truncated: boolean
  status: string
  agent: string
  family: string | undefined
}

function logMethod(value: unknown) {
  return typeof value === 'string' &&
    /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value)
    ? value
    : undefined
}

// Decode only the user agent. Decoding the request path can conflate distinct URLs.
function edgeRecord(
  ip: unknown,
  day: unknown,
  target: unknown,
  code: unknown,
  ua: unknown,
  method: unknown,
  host?: unknown,
): LogEntry | undefined {
  if (
    typeof ip !== 'string' ||
    !isIP(ip) ||
    typeof day !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(Date.parse(day)) ||
    new Date(day).toISOString().slice(0, 10) !== day ||
    typeof target !== 'string' ||
    !target.startsWith('/') ||
    typeof ua !== 'string' ||
    !/^[1-5]\d{2}$/.test(String(code))
  )
    return
  const [path = '', ...rest] = target.split('?')
  const query = rest.join('?')
  return {
    ip,
    day,
    method: logMethod(method),
    host:
      typeof host === 'string' && host !== '-' ? host.toLowerCase() : undefined,
    path: path.slice(0, 300),
    query: query.slice(0, 300),
    truncated: path.length > 300 || query.length > 300,
    status: String(code),
    agent: ua.slice(0, 4096),
    family: FAMILIES.find(([re]) => re.test(ua))?.[1],
  }
}
function edgeLine(line: string, fields: string[]) {
  try {
    if (line.startsWith('{')) {
      const obj = JSON.parse(line)
      const v = obj.EdgeStartTimestamp
      const day =
        typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v)
          ? new Date(v).toISOString().slice(0, 10)
          : /^[0-9]{19}$/.test(String(v))
            ? new Date(Number(String(v).slice(0, 13)))
                .toISOString()
                .slice(0, 10)
            : undefined
      return edgeRecord(
        obj.ClientIP,
        day,
        obj.ClientRequestURI ?? obj.ClientRequestPath,
        obj.EdgeResponseStatus,
        obj.ClientRequestUserAgent,
        obj.ClientRequestMethod,
        obj.ClientRequestHost,
      )
    }
    if (!fields.length) return
    const columns = line.split('\t')
    if (columns.length !== fields.length) return
    const get = (key: string) => columns[fields.indexOf(key)]
    const uri = get('cs-uri-stem')
    if (!uri) return
    const query = get('cs-uri-query')
    return edgeRecord(
      get('c-ip'),
      get('date'),
      uri + (query && query !== '-' ? `?${query}` : ''),
      get('sc-status'),
      decodeURIComponent(get('cs(User-Agent)') ?? ''),
      get('cs-method'),
      get('x-host-header'),
    )
  } catch {
    return
  }
}

async function* boundedLines(
  stream: import('node:fs').ReadStream,
  clipped: boolean,
) {
  stream.setEncoding('utf8')
  let pending = '',
    oversized = false
  for await (const part of stream) {
    const pieces = String(part).split('\n')
    for (const [i, str] of pieces.entries()) {
      if (pending.length + str.length > 65536) oversized = true
      if (!oversized) pending += str
      if (i === pieces.length - 1) break
      yield oversized ? '' : pending.replace(/\r$/, '')
      oversized = false
      pending = ''
    }
  }
  if (oversized || pending) yield oversized || clipped ? '' : pending
}

/** Bounded local common/combined, CloudFront standard TSV and Cloudflare HTTP NDJSON streams. */
export async function readLog(
  file: string,
  maxBytes: number | undefined,
  ctx: RunContext,
  onEntry: (entry: LogEntry) => void,
  readFrom: 'start' | 'end' = 'start',
) {
  if (ctx.allowFiles !== true)
    throw new GwgError(
      'FILES_NOT_ALLOWED',
      'Reading local files is disabled for this caller. Use the CLI, or start the MCP server with --allow-files.',
    )
  const cap = maxBytes ?? 100_000_000
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    throw new GwgError(
      'FILE_READ',
      'Cannot open the log file (missing, unreadable, or a symbolic link).',
    )
  }
  const reasons: string[] = []
  let lines = 0,
    missingAgent = 0,
    clipped = false,
    parsed = 0
  const emit = (entry: LogEntry) => {
    if (!entry.agent.trim() || entry.agent.trim() === '-') missingAgent++
    onEntry(entry)
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile())
      throw new GwgError('FILE_READ', 'Provide a regular log file.')
    clipped = stat.size > cap
    const tail = clipped && readFrom === 'end'
    const start = tail ? stat.size - cap : 0
    if (clipped)
      reasons.push(
        `Read the ${tail ? 'last ' : 'first '}${cap} of ${stat.size} bytes. Partial boundary records are excluded.`,
      )
    let skipFirst = false
    if (tail) {
      const boundary = Buffer.alloc(1)
      await handle.read(boundary, 0, 1, start - 1)
      skipFirst = boundary[0] !== 10
    }
    const stream = handle.createReadStream({
      start,
      end: Math.max(0, Math.min(stat.size, start + cap) - 1),
      autoClose: false,
    })
    let fields: string[] = []
    for await (const line of boundedLines(stream, clipped && !tail)) {
      if (skipFirst) {
        skipFirst = false
        continue
      }
      if (line.startsWith('#Fields:')) {
        fields = line.slice(8).trim().split(/\s+/)
        continue
      }
      if (line.startsWith('#Version:')) continue
      lines++
      if (line.startsWith('{') || line.includes('\t')) {
        const e = edgeLine(line, fields)
        if (e) {
          parsed++
          emit(e)
        }
        continue
      }
      const m = LINE.exec(line)
      if (!m || !/^[1-5]\d{2}$/.test(m[5] ?? '')) continue
      const agent = m[7] ?? ''
      const [path = '-', ...rest] = (m[4] ?? '-').split('?')
      const query = rest.join('?')
      const d = /^(\d{2})\/(\w{3})\/(\d{4})/.exec(m[2] ?? '')
      const day = d ? `${d[3]}-${MONTHS[d[2] ?? ''] ?? '00'}-${d[1]}` : ''
      if (
        !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0, 10) !== day
      )
        continue
      parsed++
      emit({
        ip: (m[1] ?? '').slice(0, 64),
        method: logMethod(m[3]),
        day,
        path: path.slice(0, 300),
        query: query.slice(0, 300),
        truncated: path.length > 300 || query.length > 300,
        status: m[5] ?? '000',
        agent,
        family: FAMILIES.find(([re]) => re.test(agent))?.[1],
      })
    }
  } finally {
    await handle.close()
  }
  if (lines && parsed < lines)
    reasons.push(
      `${lines - parsed} of ${lines} lines were incomplete, oversized or outside supported common/combined, CloudFront TSV and Cloudflare NDJSON formats. Skipped these lines.`,
    )
  if (missingAgent)
    reasons.push(
      `${String(missingAgent)} parsed requests had no user agent. Crawler coverage is unknown for those requests.`,
    )
  if (clipped && readFrom === 'end')
    reasons.push(
      'The end of a file is only the latest period when sorted chronologically. Include the Fields header when exporting CloudFront TSV.',
    )
  return { lines, parsed, reasons, missingAgent, clipped, readFrom }
}

/** Collect unique IPs per family (bounded) for verification. */
export class ClaimTracker {
  readonly claims = new Map<string, Set<string>>()
  capped = false
  add(family: string, ip: string) {
    const set = this.claims.get(family) ?? new Set<string>()
    if (set.size >= 20000 && !set.has(ip)) {
      this.capped = true
      return
    }
    set.add(ip)
    this.claims.set(family, set)
  }
}

export async function serverLogs(
  input: {
    file: string
    maxBytes?: number
    verify?: boolean
    readFrom?: 'start' | 'end'
  },
  ctx: RunContext,
) {
  const families = new Map<
    string,
    {
      hits: number
      statuses: Map<string, number>
      paths: Map<string, number>
      days: Map<string, number>
      ips: Map<string, number>
    }
  >()
  const tracker = new ClaimTracker()
  let total = 0,
    limitedPaths = false
  const read = await readLog(
    input.file,
    input.maxBytes,
    ctx,
    (e) => {
      total++
      if (!e.family) return
      const f = families.get(e.family) ?? {
        hits: 0,
        statuses: new Map(),
        paths: new Map(),
        days: new Map(),
        ips: new Map(),
      }
      f.hits++
      f.statuses.set(e.status, (f.statuses.get(e.status) ?? 0) + 1)
      if (f.paths.size < 50_000 || f.paths.has(e.path))
        f.paths.set(e.path, (f.paths.get(e.path) ?? 0) + 1)
      else limitedPaths = true
      if (e.day) f.days.set(e.day, (f.days.get(e.day) ?? 0) + 1)
      if (input.verify) {
        tracker.add(e.family, e.ip)
        if (f.ips.size < 20000 || f.ips.has(e.ip))
          f.ips.set(e.ip, (f.ips.get(e.ip) ?? 0) + 1)
      }
      families.set(e.family, f)
    },
    input.readFrom,
  )
  const reasons = [
    input.verify
      ? 'User agents were checked against vendors’ published IP ranges and documented reverse-DNS domains where available; families without either remain unverifiable.'
      : 'User-agent strings are self-declared. Run with verify: true to check published IP ranges and reverse DNS before acting.',
    ...read.reasons,
    ...(limitedPaths
      ? [
          'Only the first 50,000 unique paths per family contributed to the path table.',
        ]
      : []),
  ]
  let verification: Awaited<ReturnType<typeof verifyCrawlers>> | undefined
  if (input.verify) {
    verification = await verifyCrawlers(tracker.claims, { fetch: ctx.fetch })
    reasons.push(...verification.reasons)
    if (tracker.capped)
      reasons.push('Unique IP tracking was capped at 20000 per family.')
  }
  const top = (m: Map<string, number>, n: number) =>
    [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n)
  const rows = [...families]
    .map(([family, f]) => {
      const days = [...f.days].sort((a, b) => a[0].localeCompare(b[0]))
      let verified: Record<string, unknown> | undefined
      if (verification) {
        const v =
          verification.verdicts.get(family) ?? new Map<string, Verdict>()
        const hits = { verified: 0, spoofed: 0, unverifiable: 0 }
        const spoofedIps: [string, number][] = []
        for (const [ip, n] of f.ips) {
          const verdict = v.get(ip) ?? 'unverifiable'
          hits[verdict] += n
          if (verdict === 'spoofed') spoofedIps.push([ip, n])
        }
        hits.unverifiable +=
          f.hits - hits.verified - hits.spoofed - hits.unverifiable
        verified = {
          method: verification.methods[family] ?? 'none',
          hits,
          spoofedIps: spoofedIps
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .slice(0, 20)
            .map(([ip, n]) => ({ ip, hits: n })),
        }
      }
      return {
        family,
        hits: f.hits,
        statuses: Object.fromEntries(top(f.statuses, 20)),
        errors: [...f.statuses]
          .filter(([s]) => s >= '400')
          .reduce((n, [, v]) => n + v, 0),
        errorShare:
          Math.round(
            ([...f.statuses]
              .filter(([s]) => s >= '400')
              .reduce((a, [, n]) => a + n, 0) /
              f.hits) *
              1000,
          ) / 1000,
        topPaths: top(f.paths, 20).map(([path, hits]) => ({ path, hits })),
        days: days.length,
        hitsPerDay: days.length
          ? Math.round((f.hits / days.length) * 10) / 10
          : f.hits,
        firstDay: days[0]?.[0] ?? '',
        lastDay: days.at(-1)?.[0] ?? '',
        ...(verified ? { verification: verified } : {}),
      }
    })
    .sort((a, b) => b.hits - a.hits || a.family.localeCompare(b.family))
  const findings: Finding[] = rows
    .filter((r) => r.hits >= 20 && r.errors * 5 >= r.hits)
    .map((r) => ({
      code: 'crawler-errors',
      severity: 'review' as const,
      url: input.file,
      observation: `${Math.round(r.errorShare * 100)}% of ${r.family} requests returned 4xx/5xx.`,
      verify:
        'List the failing paths for this crawler in the log and check whether they are linked or listed in sitemaps.',
    }))
  for (const r of rows) {
    const v = r.verification as
      | { hits: Record<Verdict, number>; spoofedIps: { ip: string }[] }
      | undefined
    if (v && v.hits.spoofed > 0)
      findings.push({
        code: 'spoofed-crawler',
        severity: 'review',
        url: input.file,
        observation: `${v.hits.spoofed} of ${r.hits} requests claiming to be ${r.family} came from IPs outside its published ranges and verified hostnames (e.g. ${v.spoofedIps
          .slice(0, 3)
          .map((s) => s.ip)
          .join(', ')}).`,
        verify:
          'Exclude these requests from crawl analysis; consider rate limiting or blocking the IPs at your CDN after confirming them.',
      })
  }
  const result = report(
    'site.access-logs',
    {
      lines: read.lines,
      parsed: read.parsed,
      requests: total,
      missingUserAgent: read.missingAgent,
      clipped: read.clipped,
      readFrom: read.readFrom,
      verified: input.verify === true,
      crawlers: rows,
    },
    reasons,
    findings,
  )
  if (!read.parsed || read.missingAgent === read.parsed)
    result.coverage.status = 'unavailable'
  return result
}
