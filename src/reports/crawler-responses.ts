// Shared with the browser. This module cannot make HTTP requests or establish identity.
import parser from 'robots-parser'

export function crawlerPolicy(endpoint: string, body: string) {
  const parse = parser as unknown as typeof import('robots-parser').default
  return parse(endpoint, body)
}

export const CRAWLERS = [
  ['Googlebot', 'search'],
  ['Bingbot', 'search'],
  ['Applebot', 'search'],
  ['GPTBot', 'ai-training'],
  ['OAI-SearchBot', 'ai-search'],
  ['ChatGPT-User', 'ai-user'],
  ['ClaudeBot', 'ai-training'],
  ['Claude-SearchBot', 'ai-search'],
  ['Claude-User', 'ai-user'],
  ['PerplexityBot', 'ai-search'],
  ['Perplexity-User', 'ai-user'],
  ['Google-Extended', 'ai-training'],
  ['Applebot-Extended', 'ai-training'],
  ['CCBot', 'ai-training'],
  ['Bytespider', 'ai-training'],
  ['meta-externalagent', 'ai-training'],
  ['Amazonbot', 'ai-search'],
] as const

export type CrawlerPolicyRow = {
  agent: string
  url: string
  allowed: boolean | null
}
export type ResponseSample = {
  source: 'fixture' | 'log' | 'probe'
  rows: { agent: string; url: string; observedAt: string; status: number }[]
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const agents = new Map(CRAWLERS.map(([agent]) => [agent.toLowerCase(), agent]))
function token(input: unknown) {
  const agent =
    typeof input === 'string' ? agents.get(input.toLowerCase()) : undefined
  check(
    agent,
    'Supply one supported crawler token per response. Do not paste a raw user agent.',
  )
  return agent
}

// Reject ambiguous spellings before URL parsing can change the path or origin.
export function responseUrl(input: unknown) {
  const msg =
    'Supply an absolute HTTP(S) URL of up to 2048 characters without credentials, fragments or dot segments.'
  check(
    typeof input === 'string' &&
      input.length <= 2048 &&
      /^https?:\/\/[^\s/@\\?#]+(?:[/?]|$)/i.test(input) &&
      !/[\s\p{Cc}\p{Cs}\\#]/u.test(input) &&
      !/%(?![\da-f]{2})/i.test(input) &&
      !/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(input.split('?')[0] ?? ''),
    msg,
  )
  let parsed: URL
  try {
    parsed = new URL(input)
  } catch {
    throw Error(msg)
  }
  check(!parsed.username && !parsed.password && parsed.href.length <= 2048, msg)
  return parsed
}
export function responseOutcome(status: number) {
  if ([401, 403, 451].includes(status)) return 'denied'
  if (status === 429) return 'rateLimited'
  if (status >= 200 && status < 300) return 'success'
  if ([301, 302, 303, 307, 308].includes(status)) return 'redirect'
  return 'other'
}
function date(value: unknown, now: number) {
  const message =
    'Each response needs a real UTC timestamp ending in Z, with seconds and no future observations.'
  check(
    typeof value === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value),
    message,
  )
  const timestamp = Date.parse(value)
  check(
    Number.isFinite(timestamp) &&
      timestamp <= now &&
      new Date(timestamp).toISOString().slice(0, 19) === value.slice(0, 19),
    message,
  )
  return timestamp
}

/** Reconcile supplied GET responses with a single policy snapshot. Repeated
 * responses stay visible. A pair is one token and one complete URL. No IPs,
 * headers, identity flags or caller-computed verdicts are accepted. */
export function analyzeCrawlerResponses(
  policyRows: readonly CrawlerPolicyRow[],
  sample: ResponseSample,
  now = new Date(),
) {
  const time = now.getTime()
  check(Number.isFinite(time), 'Use a valid comparison time.')
  check(
    Array.isArray(policyRows) &&
      policyRows.length > 0 &&
      policyRows.length <= 850,
    'Provide 1 to 850 crawler and URL decisions.',
  )
  const urls = new Set<string>()
  let origin: string | undefined
  const rules = new Map<string, boolean | null>()
  for (const row of policyRows) {
    check(
      object(row) && (row.allowed === null || typeof row.allowed === 'boolean'),
      'Each policy result needs an allowed flag or null for unknown.',
    )
    const url = responseUrl(row.url)
    origin ??= url.origin
    check(
      url.origin === origin,
      'Compare one origin at a time, including scheme and port.',
    )
    urls.add(url.href)
    const key = `${token(row.agent)} ${url.href}`
    check(
      !rules.has(key),
      'Duplicate policy row. Supply each agent and URL once.',
    )
    rules.set(key, row.allowed)
  }
  check(urls.size <= 50, 'Compare up to 50 distinct URLs at a time.')
  check(
    object(sample) &&
      Object.keys(sample).every((k) => k === 'rows' || k === 'source') &&
      ['fixture', 'log', 'probe'].includes(sample.source),
    'Set source to fixture, log or probe. Include only source and rows.',
  )
  check(
    Array.isArray(sample.rows) &&
      sample.rows.length > 0 &&
      sample.rows.length <= 500,
    'Supply 1 to 500 dated GET responses.',
  )
  const summary = {
    observations: sample.rows.length,
    pairs: 0,
    denied: 0,
    allowedButDenied: 0,
    allowedButDeniedPairs: 0,
    mixedPairs: 0,
    unknownPolicy: 0,
    success: 0,
    redirect: 0,
    rateLimited: 0,
    other: 0,
  }
  const seen = new Set<string>()
  const pairs = new Map<
    string,
    { denied: boolean; success: boolean; conflict: boolean }
  >()
  const rows = Array.from(sample.rows, (row, index) => {
    check(
      object(row) &&
        Object.keys(row).every((k) =>
          ['agent', 'url', 'status', 'observedAt'].includes(k),
        ),
      'Keep only agent, url, status and observedAt. Remove addresses, headers, identifiers and verification claims.',
    )
    const agent = token(row.agent)
    check(
      !agent.endsWith('-Extended'),
      'An Extended policy token cannot establish an HTTP request. Use the crawler token actually recorded.',
    )
    const url = responseUrl(row.url).href
    const key = `${agent} ${url}`
    const allowed = rules.get(key)
    check(
      allowed !== undefined,
      'A response is outside the selected agent or URL list. Match the origin, path, slash and query exactly.',
    )
    const { status, observedAt } = row
    check(
      Number.isInteger(status) && status >= 200 && status <= 599,
      'Each supplied GET needs a numeric final HTTP status from 200 to 599.',
    )
    const id = `${key} ${date(observedAt, time)}`
    check(
      !seen.has(id),
      'Duplicate agent, URL and timestamp. Remove duplicate responses or use the original timestamps with millisecond precision.',
    )
    seen.add(id)
    const outcome = responseOutcome(status)
    summary[outcome]++
    if (allowed === null) summary.unknownPolicy++
    const allowedButDenied =
      allowed === null ? null : allowed && outcome === 'denied'
    if (allowedButDenied) summary.allowedButDenied++
    const pair = pairs.get(key) ?? {
      denied: false,
      success: false,
      conflict: false,
    }
    pair.denied ||= outcome === 'denied'
    pair.success ||= outcome === 'success'
    pair.conflict ||= allowedButDenied === true
    pairs.set(key, pair)
    return {
      index,
      agent,
      url,
      status,
      observedAt,
      allowed,
      allowedButDenied,
      outcome,
    }
  })
  summary.pairs = pairs.size
  for (const p of pairs.values()) {
    if (p.denied && p.success) summary.mixedPairs++
    if (p.conflict) summary.allowedButDeniedPairs++
  }
  // All-unknown is not evidence of zero disagreements.
  if (summary.unknownPolicy === summary.observations)
    return {
      source: sample.source,
      summary: {
        ...summary,
        allowedButDenied: null,
        allowedButDeniedPairs: null,
      },
      rows,
    }
  return { source: sample.source, summary, rows }
}
