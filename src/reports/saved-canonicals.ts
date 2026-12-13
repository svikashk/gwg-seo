import { existsSync, statSync } from 'node:fs'
import { LARGE_LIMITS, type LargePage, openLargeCrawl } from '../large-crawl.js'
import { urlsOf } from '../large-graph.js'
import { edgeBlocks, FpTable, jsonLines } from '../large-store.js'
import { type Finding, GwgError, report, webUrl } from '../model.js'
import { finding } from './deep-site-lib.js'
import type { RunContext } from './shared.js'
import { storeOf } from './technical-crawl.js'

export type SavedOptions = {
  url?: string
  crawlId?: string
  limit?: number
  offset?: number
  problemsOnly?: boolean
}

const html = (r: LargePage) =>
  r.status === 200 &&
  !r.error &&
  ['indexable', 'canonicalized', 'noindex'].includes(r.ix)
const bad = (): never => {
  throw new GwgError(
    'STORE_FORMAT',
    'Saved crawl records or edges are inconsistent. Restore the completed crawl or start a fresh one.',
  )
}
const valid = (s: string) => {
  try {
    return typeof s === 'string' && s === webUrl(s)
  } catch {
    return false
  }
}
const outcomes = [
  'ok',
  'multiple',
  'invalid',
  'blocked',
  'error',
  'external',
  'unseen',
  'failed',
  'non-html',
  'missing-location',
  'unsupported-status',
] as const
type Outcome = (typeof outcomes)[number]
function endReason(r: LargePage): Outcome {
  if (r.ix === 'blocked') return 'blocked'
  if (r.status >= 400) return 'error'
  if (r.error) return 'failed'
  if (r.ix === 'not-html') return 'non-html'
  if (r.ix === 'redirect') return r.location ? 'ok' : 'missing-location'
  if (!html(r)) return 'unsupported-status'
  if ((r.canonicalCount ?? 0) > 1) return 'multiple'
  return r.canonicalInvalid ? 'invalid' : 'ok'
}

// One outgoing preference per unambiguous page. Each path either stops,
// reaches an already solved path, or revisits a node on this stack.
function resolvePaths(
  next: Int32Array,
  redirect: Uint8Array,
  noindex: Uint8Array,
) {
  const n = next.length,
    stack = new Int32Array(n),
    position = new Int32Array(n).fill(-1)
  const terminal = new Int32Array(n).fill(-2),
    canon = new Uint32Array(n),
    redirects = new Uint32Array(n),
    cycle = new Uint32Array(n),
    member = new Uint8Array(n),
    targetNoindex = new Uint8Array(n)
  for (let start = 0; start < n; start++) {
    if (terminal[start] !== -2) continue
    let cur = start,
      size = 0
    while (terminal[cur] === -2 && (position[cur] as number) < 0) {
      position[cur] = size
      stack[size++] = cur
      const to = next[cur] as number
      if (to < 0) {
        terminal[cur] = cur
        // -2 records a declared hop beyond the saved graph.
        if (to === -2) {
          if (redirect[cur]) redirects[cur] = 1
          else canon[cur] = 1
        }
        size--
        break
      }
      cur = to
    }
    if (terminal[cur] === -2) {
      const first = position[cur] as number,
        length = size - first
      let redirs = 0,
        hasNoindex = 0
      for (let k = first; k < size; k++) {
        const node = stack[k] as number
        if (redirect[node]) redirs++
        if (noindex[node]) hasNoindex = 1
      }
      while (size > first) {
        const node = stack[--size] as number
        member[node] = 1
        terminal[node] = -1
        cycle[node] = length
        redirects[node] = redirs
        canon[node] = length - redirs
        targetNoindex[node] = hasNoindex
      }
    }
    while (size) {
      const node = stack[--size] as number,
        to = next[node] as number
      terminal[node] = terminal[to] as number
      cycle[node] = cycle[to] as number
      canon[node] = (canon[to] as number) + (redirect[node] ? 0 : 1)
      redirects[node] = (redirects[to] as number) + (redirect[node] ? 1 : 0)
      targetNoindex[node] = (noindex[to] || targetNoindex[to]) as number
    }
  }
  return { terminal, canon, redirects, cycle, member, targetNoindex }
}

function mismatch(source: string, canonical: string) {
  const a = new URL(source),
    b = new URL(canonical)
  if (a.host !== b.host) return 'canonical-cross-host'
  if (a.protocol !== b.protocol) return 'canonical-protocol-mismatch'
  a.pathname = a.pathname.replace(/\/+$/, '') || '/'
  b.pathname = b.pathname.replace(/\/+$/, '') || '/'
  return a.href === b.href ? 'canonical-slash-mismatch' : null
}

const advice: Record<string, [string, string]> = {
  'canonical-loop': [
    'The preferred path revisits a URL.',
    'Break the loop at the intended indexable URL and point each source there.',
  ],
  'canonical-chain': [
    'The path contains multiple canonical hops.',
    'Confirm the intended destination before shortening the chain.',
  ],
  'canonical-to-redirect': [
    'The path reaches a redirect.',
    'Check the Location and link directly to a verified destination.',
  ],
  'canonical-to-noindex': [
    'A preferred URL carried a noindex directive.',
    'Check directives on each target before consolidating.',
  ],
  'canonical-to-error': [
    'The path ends at an HTTP error.',
    'Check the response and select a working destination.',
  ],
  'canonical-to-blocked': [
    'Robots rules blocked GWG on this path.',
    'Check access for the intended search crawler separately.',
  ],
  'canonical-unverified': [
    'The destination could not be verified from this crawl.',
    'Inspect the target separately before changing the canonical.',
  ],
  'canonical-invalid': [
    'The canonical could not be resolved.',
    'Check the base and supply a valid HTTP or HTTPS URL.',
  ],
  'multiple-canonicals': [
    'More than one canonical was declared.',
    'Compare HTML and response headers. Publish one preferred URL.',
  ],
  'canonical-cross-host': [
    'The preferred host differs.',
    'Confirm cross-host consolidation is intentional.',
  ],
  'canonical-protocol-mismatch': [
    'The preferred protocol differs.',
    'Verify which protocol the site serves.',
  ],
  'canonical-slash-mismatch': [
    'The trailing slash differs.',
    'Check both URL variants and use the preferred form.',
  ],
  'sitemap-non-canonical': [
    'A sitemap URL declares a different preferred URL.',
    'Check which version belongs in the sitemap.',
  ],
  'links-to-non-canonical': [
    'Internal links lead to a URL preferring another URL.',
    'Verify the preferred URL before updating internal links.',
  ],
}

export async function savedCanonicals(
  crawlId: string,
  input: SavedOptions,
  ctx: RunContext,
  // Internal, exact selection for a single pass over all due ledger rows.
  only?: ReadonlySet<string>,
) {
  const { files, dir, meta, state } = await openLargeCrawl(
    storeOf(ctx),
    crawlId,
  )
  if (input.url && webUrl(input.url) !== meta.start)
    throw new GwgError(
      'SCOPE_MISMATCH',
      'Use the exact start URL of the saved crawl or omit url.',
    )
  if (state.status !== 'complete' || state.frontierRemaining)
    throw new GwgError(
      'CRAWL_UNFINISHED',
      'Resume site.crawl-large to completion before checking canonical paths.',
    )
  const n = state.records
  if (!Number.isSafeInteger(n) || n < 0 || n > LARGE_LIMITS.maxPages) bad()
  const table = new FpTable(n * 2).columns()
  const limited = new Uint8Array(n),
    eligible = new Uint8Array(n),
    outlinks = new Uint32Array(n),
    inlinks = new Uint32Array(n),
    statusCode = new Uint16Array(n)
  const redirect = new Uint8Array(n),
    noindex = new Uint8Array(n),
    end = new Uint8Array(n),
    next = new Int32Array(n).fill(-1)
  let records = 0,
    pagesFetched = 0,
    legacyPages = 0,
    edgeCount = 0
  for (const r of jsonLines<LargePage>(files.records)) {
    if (
      !r ||
      r.i !== records++ ||
      r.i >= n ||
      !valid(r.url) ||
      new URL(r.url).origin !== meta.origin ||
      !Number.isInteger(r.outlinks) ||
      r.outlinks < 0 ||
      r.outlinks > 400 ||
      !Number.isInteger(r.status) ||
      r.status < 0 ||
      r.status > 999
    )
      bad()
    const i = r.i,
      slot = table.insertUrl(r.url)
    if (table.node[slot] !== -1) bad()
    table.node[slot] = i
    outlinks[i] = r.outlinks
    edgeCount += r.outlinks
    statusCode[i] = r.status
    if (html(r)) {
      if (
        typeof r.canonical !== 'string' ||
        (r.canonical && !valid(r.canonical))
      )
        bad()
      if (r.canonicalCount === undefined) legacyPages++
      else if (
        !Number.isSafeInteger(r.canonicalCount) ||
        r.canonicalCount < 0 ||
        typeof r.canonicalInvalid !== 'boolean' ||
        (r.canonicalCount === 1 && !r.canonicalInvalid) !== !!r.canonical
      )
        bad()
      if (r.canonicalCount === undefined || r.directivesIncomplete !== false)
        limited[i] = 1
      eligible[i] = 1
      pagesFetched++
      if (r.ix === 'noindex') noindex[i] = 1
    }
    if (r.ix === 'redirect') {
      if (r.location && !valid(r.location)) bad()
      redirect[i] = 1
    }
    end[i] = outcomes.indexOf(endReason(r))
  }
  if (records !== n) bad()
  let prev = -1,
    bytes = 0
  for (const { seq, targets, end: offset } of edgeBlocks(files.edges)) {
    if (seq <= prev || outlinks[seq] !== targets.length / 2) bad()
    prev = seq
    bytes = offset
    edgeCount -= targets.length / 2
    if (!eligible[seq]) continue
    for (let j = 0; j < targets.length; j += 2) {
      const slot = table.find(targets[j] as number, targets[j + 1] as number)
      if (slot >= 0) {
        const node = table.node[slot] as number
        inlinks[node] = (inlinks[node] as number) + 1
      }
    }
  }
  if (
    edgeCount ||
    !existsSync(files.edges) ||
    bytes !== statSync(files.edges).size
  )
    bad()
  for (const r of jsonLines<LargePage>(files.records)) {
    const i = r.i
    const to = redirect[i] ? r.location : eligible[i] ? r.canonical : ''
    if (!to || (!redirect[i] && to === r.url)) continue
    const slot = table.findUrl(to)
    if (slot >= 0) next[i] = table.node[slot] as number
    else {
      next[i] = -2
      end[i] = outcomes.indexOf(
        new URL(to).origin === meta.origin ? 'unseen' : 'external',
      )
    }
  }
  const graph = resolvePaths(next, redirect, noindex)
  const counts: Record<string, number> = {},
    findingCounts: Record<string, number> = {}
  const findings: Finding[] = [],
    reasons = [...state.notes]
  const limit = input.limit ?? 25,
    offset = input.offset ?? 0,
    selected = []
  let matched = 0,
    findingBytes = 0,
    omitted = 0
  for (const r of jsonLines<LargePage>(files.records)) {
    const i = r.i
    if (!eligible[i] || (only && !only.has(r.url))) continue
    const terminal = graph.terminal[i] as number
    const reason = terminal < 0 ? 'cycle' : outcomes[end[terminal] as number]
    const canonicalHops = graph.canon[i] as number,
      redirectHops = graph.redirects[i] as number
    const self = r.canonical === r.url
    const conflict = reason === 'multiple' || reason === 'invalid'
    const targetNoindex = !!graph.targetNoindex[i] || (self && !!noindex[i])
    const status =
      reason === 'cycle'
        ? 'loop'
        : conflict && terminal === i
          ? reason
          : reason === 'blocked' || reason === 'error'
            ? reason
            : reason !== 'ok'
              ? 'unknown'
              : self
                ? 'self'
                : !r.canonical
                  ? 'none'
                  : targetNoindex
                    ? 'noindex'
                    : redirectHops
                      ? 'redirects'
                      : canonicalHops > 1
                        ? 'chain'
                        : 'other'
    counts[status] = (counts[status] ?? 0) + 1
    const codes: string[] = []
    if (status === 'multiple') codes.push('multiple-canonicals')
    if (status === 'invalid') codes.push('canonical-invalid')
    if (status === 'loop') codes.push('canonical-loop')
    else if (canonicalHops > 1) codes.push('canonical-chain')
    if (redirectHops || (terminal >= 0 && redirect[terminal]))
      codes.push('canonical-to-redirect')
    if (targetNoindex) codes.push('canonical-to-noindex')
    if (status === 'blocked' || status === 'error')
      codes.push(`canonical-to-${status}`)
    if (status === 'unknown') codes.push('canonical-unverified')
    if (r.canonical && !self) {
      const diff = mismatch(r.url, r.canonical)
      if (diff) codes.push(diff)
      if (r.sitemap) codes.push('sitemap-non-canonical')
      if (inlinks[i]) codes.push('links-to-non-canonical')
    }
    for (const code of codes)
      findingCounts[code] = (findingCounts[code] ?? 0) + 1
    if (input.problemsOnly && !codes.length) continue
    if (matched++ < offset || selected.length >= limit) continue
    for (const code of codes) {
      const message = advice[code]
      if (!message) continue
      const f = finding(
        code,
        r.url,
        message[0],
        message[1],
        [
          'canonical-loop',
          'canonical-to-error',
          'canonical-to-noindex',
          'canonical-chain',
        ].includes(code)
          ? 'error'
          : 'review',
      )
      findingBytes += Buffer.byteLength(JSON.stringify(f)) + 100
      if (findingBytes <= 800000) findings.push(f)
      else omitted++
    }
    const resolved =
      reason === 'ok' || reason === 'blocked' || reason === 'error'
    selected.push({
      node: resolved && status !== 'none' ? terminal : -1,
      url: r.url,
      canonical: r.canonical,
      status,
      reason,
      canonicalHops,
      redirectHops,
      inCycle: !!graph.member[i],
      cycleLength: graph.cycle[i],
      sourceNoindex: !!noindex[i],
      targetNoindex,
      inlinks: inlinks[i],
      ...(only
        ? { limited: !!limited[i] || terminal < 0 || !!limited[terminal] }
        : {}),
      canonicalCount: r.canonicalCount ?? null,
      canonicalHttp:
        r.canonicalCount === undefined ? null : (r.canonicalHttp ?? null),
      canonicalInvalid: r.canonicalInvalid ?? null,
      terminalHttpStatus:
        resolved && status !== 'none' ? statusCode[terminal] || null : null,
      codes,
    })
  }
  const urls = urlsOf(
    dir,
    selected.map((r) => r.node).filter((i) => i >= 0),
  )
  const pages = selected.map(({ node, ...row }) => ({
    ...row,
    finalUrl: urls.get(node) ?? null,
  }))
  if (legacyPages)
    reasons.push(
      `${legacyPages} legacy pages retained only the first usable HTML link. Multiple, invalid and HTTP canonical declarations cannot be ruled out.`,
    )
  if (counts.unknown)
    reasons.push(
      `${counts.unknown} pages have unresolved destinations. Inspect reason before acting.`,
    )
  if (counts.blocked)
    reasons.push(
      'Robots rules blocked some targets for GWG. Other crawlers may differ.',
    )
  if (omitted)
    reasons.push(
      `${omitted} detailed findings exceeded the response budget. All row codes remain available.`,
    )
  if (!pagesFetched) reasons.push('No HTTP 200 HTML pages were recorded.')
  const result = report(
    'site.canonicals',
    {
      crawlId,
      start: meta.start,
      asOf: state.updatedAt,
      records,
      pagesFetched,
      legacyPages,
      counts,
      findingCounts,
      matched,
      offset,
      limit,
      nextOffset:
        offset + pages.length < matched ? offset + pages.length : null,
      pages,
    },
    reasons,
    findings,
    [
      'Offline snapshot. Counts cover all HTTP 200 HTML sources. Findings describe returned rows only. Follow nextOffset until null.',
      'Hops end at the terminal or first repeat. Self declarations add no hop. HTML counts cap at ten plus eligible HTTP Link values. A declared preference does not establish Google selection.',
      'Inlinks count distinct followed internal sources among stored successful HTML pages. URL joins use 64-bit fingerprints with a small collision risk. Sitemap checks require recorded sitemap membership.',
    ],
  )
  if (!pagesFetched) result.coverage.status = 'unavailable'
  return result
}
