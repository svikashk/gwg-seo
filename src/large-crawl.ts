import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { CrawlSession, parseSitemap } from './crawl.js'
import { httpCanonicals } from './hreflang-links.js'
import { inspectHtml } from './html.js'
import { saveSitemapAlternates } from './large-alternates.js'
import {
  Buckets,
  csvCell,
  edgeBlock,
  edgeBlocks,
  FETCHED,
  FpTable,
  fingerprint,
  hash16,
  jsonLines,
  LineReader,
  readJson,
  repairEdges,
  repairLines,
  SEEN,
  SITEMAP,
  writeJson,
} from './large-store.js'
import { failure, GwgError, webUrl } from './model.js'
import { Network, type NetworkOptions } from './network.js'
import { scopeKey } from './reports/technical-crawl.js'
import { template } from './reports/technical-site.js'
import type { LocalStore } from './store.js'

export type LargeCrawlParams = {
  maxPages: number
  maxDepth: number
  concurrency: number
  requestsPerSecond: number
  seedSitemaps: boolean
  include: string[]
  exclude: string[]
  maxBytes: number
  checkpointEvery: number
}
export type LargeCrawlInput = Partial<LargeCrawlParams> & {
  url?: string
  crawlId?: string
  resume?: boolean
  /** Stop this run after this many new records; resume later. */
  runLimit?: number
}
export type LargeMeta = {
  kind: 'gwg-large-crawl'
  version: 1
  id: string
  start: string
  origin: string
  createdAt: string
  params: LargeCrawlParams
}
export type LargeState = {
  status: 'running' | 'paused' | 'stopped' | 'complete'
  frontierOffset: number
  records: number
  discovered: number
  requests: number
  bytes: number
  elapsedMs: number
  runs: number
  sitemapSeeded: boolean
  sitemapQueued: boolean
  sitemapUrls: number
  sitemapDocuments: string[]
  /** Absent on legacy crawls and when sitemap seeding is disabled. */
  sitemapAlternateRecords?: number
  frontierRemaining: boolean
  notes: string[]
  updatedAt: string
}
/** One compact page record (one JSON line in records.jsonl). */
export type LargePage = {
  i: number
  url: string
  status: number
  /** Link depth from the start URL; -1 = reached only through the sitemap. */
  depth: number
  title: string
  description: string
  h1: number
  canonical: string
  canonicalCount?: number
  canonicalHttp?: number
  canonicalInvalid?: boolean
  /** Omitted HTTP Link values or cut indexing directives prevent a clean recheck. */
  directivesIncomplete?: boolean
  /** An empty array is observed. Missing fields mean the evidence is unavailable. */
  hreflang?: { language: string; url: string; source?: 'http' }[]
  hreflangIncomplete?: boolean
  robots: string
  ix: Indexability
  words: number
  bytes: number
  hash: string
  outlinks: number
  location: string
  ms: number
  error: string
  sitemap: boolean
}
export type Indexability =
  | 'indexable'
  | 'noindex'
  | 'canonicalized'
  | 'redirect'
  | 'client-error'
  | 'server-error'
  | 'not-html'
  | 'blocked'
  | 'error'

export const LARGE_DEFAULTS: LargeCrawlParams = {
  maxPages: 5000,
  maxDepth: 50,
  concurrency: 4,
  requestsPerSecond: 5,
  seedSitemaps: true,
  include: [],
  exclude: [],
  maxBytes: 2_000_000_000,
  checkpointEvery: 500,
}
export const LARGE_LIMITS = {
  maxPages: 1_000_000,
  maxDepth: 1000,
  concurrency: 16,
  requestsPerSecond: 50,
  /** Only when allowPrivate is set and the start host is a loopback literal. */
  requestsPerSecondPrivate: 5000,
  maxBytes: 100_000_000_000,
}

export const largeFiles = (dir: string) => ({
  meta: join(dir, 'meta.json'),
  state: join(dir, 'state.json'),
  frontier: join(dir, 'frontier.jsonl'),
  records: join(dir, 'records.jsonl'),
  edges: join(dir, 'edges.bin'),
  sitemap: join(dir, 'sitemap.txt'),
  alternates: join(dir, 'sitemap-hreflang.jsonl'),
  summary: join(dir, 'summary.json'),
  summaryMd: join(dir, 'summary.md'),
  summaryCsv: join(dir, 'summary.csv'),
  pagesJsonl: join(dir, 'pages.jsonl'),
  pagesCsv: join(dir, 'pages.csv'),
  work: join(dir, 'work'),
})

// Match * as the only wildcard. Avoid cascading regular-expression backtracking.
function pathMatch(pattern: string) {
  const parts = pattern.split('*')
  if (parts.length === 1) return (path: string) => path === pattern
  const first = parts.shift() ?? ''
  const last = parts.pop() ?? ''
  return (path: string) => {
    if (!path.startsWith(first) || !path.endsWith(last)) return false
    let at = first.length
    for (const part of parts) {
      const i = path.indexOf(part, at)
      if (i < 0) return false
      at = i + part.length
    }
    return at <= path.length - last.length
  }
}
export function pathFilter(include: string[], exclude: string[]) {
  const inc = include.map(pathMatch),
    exc = exclude.map(pathMatch)
  return (url: string) => {
    const u = new URL(url),
      path = u.pathname + u.search
    if (exc.some((r) => r(path))) return false
    return !inc.length || inc.some((r) => r(path))
  }
}

function classify(p: {
  status: number
  error: string
  html: boolean
  noindex: boolean
  canonical: string
  url: string
}): Indexability {
  if (p.error === 'ROBOTS_DISALLOWED') return 'blocked'
  if (!p.status) return 'error'
  if (p.status >= 300 && p.status < 400) return 'redirect'
  if (p.status >= 500) return 'server-error'
  if (p.status >= 400) return 'client-error'
  if (!p.html) return 'not-html'
  if (p.noindex) return 'noindex'
  if (p.canonical && p.canonical !== p.url) return 'canonicalized'
  return p.status === 200 ? 'indexable' : 'error'
}

async function findLatest(
  store: LocalStore,
  start: string,
  unfinished: boolean,
) {
  const ids = await store.crawlIds(`large-${scopeKey(start)}-`)
  const sorted = ids.sort(
    (a, b) =>
      Number(b.split('-')[2]) - Number(a.split('-')[2]) || b.localeCompare(a),
  )
  for (const id of sorted) {
    const dir = await store.crawlDir(id, false)
    const state = readJson<LargeState>(largeFiles(dir).state)
    if (
      state &&
      (unfinished
        ? state.status !== 'complete' || !existsSync(largeFiles(dir).summary)
        : state.status === 'complete' || state.status === 'stopped')
    )
      return id
  }
  return undefined
}
/** Load a saved large crawl (meta and state) by id. */
export async function openLargeCrawl(store: LocalStore, id: string) {
  const dir = await store.crawlDir(id, false)
  const files = largeFiles(dir)
  const meta = readJson<LargeMeta>(files.meta),
    state = readJson<LargeState>(files.state)
  if (
    meta?.kind !== 'gwg-large-crawl' ||
    meta.version !== 1 ||
    meta.id !== id ||
    !state
  )
    throw new GwgError(
      'SNAPSHOT_MISSING',
      'Large crawl was not found or has an unsupported format.',
    )
  return { dir, files, meta, state }
}
export async function latestLargeCrawl(store: LocalStore, url: string) {
  return findLatest(store, webUrl(url), false)
}

export type LargeRunResult = {
  id: string
  dir: string
  meta: LargeMeta
  state: LargeState
  resumed: boolean
  thisRun: { records: number; requests: number; ms: number; skipped: number }
  summary?: LargeSummary
}

/**
 * Disk-backed breadth-first crawl of one origin. Every page record, frontier
 * entry and edge block is appended with synchronous writes in a fixed order
 * (frontier, edges, record), so a killed process loses at most the requests in
 * flight and a resume never records a URL twice.
 */
export async function largeCrawl(
  input: LargeCrawlInput,
  store: LocalStore,
  network: NetworkOptions = {},
): Promise<LargeRunResult> {
  let id = input.crawlId,
    resumed = false
  if (input.resume) {
    if (!id) {
      if (!input.url)
        throw new GwgError('INVALID_INPUT', 'Provide crawlId or url to resume.')
      id = await findLatest(store, webUrl(input.url), true)
      if (!id)
        throw new GwgError(
          'SNAPSHOT_MISSING',
          'No unfinished large crawl exists for this URL.',
        )
    }
    resumed = true
  }
  if (
    input.runLimit !== undefined &&
    (!Number.isInteger(input.runLimit) ||
      input.runLimit < 1 ||
      input.runLimit > LARGE_LIMITS.maxPages)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Provide a positive integer runLimit within the crawl limit.',
    )
  let meta: LargeMeta, state: LargeState, dir: string
  let release: (() => void) | undefined
  try {
    const overrides: Partial<LargeCrawlParams> = {}
    for (const key of Object.keys(LARGE_DEFAULTS) as (keyof LargeCrawlParams)[])
      if (input[key] !== undefined)
        (overrides as Record<string, unknown>)[key] = input[key]
    if (resumed && id) {
      release = acquireWriter(await store.crawlDir(id, false))
      const opened = await openLargeCrawl(store, id)
      dir = opened.dir
      meta = opened.meta
      state = opened.state
      if (input.url && webUrl(input.url) !== meta.start)
        throw new GwgError(
          'SCOPE_MISMATCH',
          'The crawl ID belongs to another start URL.',
        )
      for (const key of [
        'seedSitemaps',
        'include',
        'exclude',
        'maxDepth',
      ] as const)
        if (
          overrides[key] !== undefined &&
          JSON.stringify(overrides[key]) !== JSON.stringify(meta.params[key])
        )
          throw new GwgError(
            'SCOPE_MISMATCH',
            'Start a new crawl to change depth, sitemap or path settings.',
          )
      if (state.status === 'complete') {
        const files = largeFiles(dir)
        // A process may have stopped after the last page but before export.
        const summary = readJson<LargeSummary>(files.summary)
        return {
          id,
          dir,
          meta,
          state,
          resumed,
          thisRun: { records: 0, requests: 0, ms: 0, skipped: 0 },
          summary:
            summary?.status === 'complete' &&
            summary.records === state.records &&
            [
              files.pagesCsv,
              files.pagesJsonl,
              files.summaryCsv,
              files.summaryMd,
            ].every((f) => existsSync(f))
              ? summary
              : summarizeLarge(dir, meta, state),
        }
      }
      meta.params = validate(
        { ...meta.params, ...overrides },
        network,
        meta.start,
      )
      writeJson(largeFiles(dir).meta, meta)
    } else {
      if (id)
        throw new GwgError('INVALID_INPUT', 'crawlId is only used with resume.')
      if (!input.url) throw new GwgError('INVALID_INPUT', 'Provide url.')
      const start = webUrl(input.url)
      id = `large-${scopeKey(start)}-${Date.now()}-${randomUUID().slice(0, 6)}`
      const params = validate(
        { ...LARGE_DEFAULTS, ...overrides },
        network,
        start,
      )
      dir = await store.crawlDir(id)
      release = acquireWriter(dir)
      meta = {
        kind: 'gwg-large-crawl',
        version: 1,
        id,
        start,
        origin: new URL(start).origin,
        createdAt: new Date().toISOString(),
        params,
      }
      state = {
        status: 'running',
        frontierOffset: 0,
        records: 0,
        discovered: 0,
        requests: 0,
        bytes: 0,
        elapsedMs: 0,
        runs: 0,
        sitemapSeeded: false,
        sitemapQueued: false,
        sitemapUrls: 0,
        sitemapDocuments: [],
        frontierRemaining: false,
        notes: [],
        updatedAt: new Date().toISOString(),
      }
      writeJson(largeFiles(dir).meta, meta)
      writeJson(largeFiles(dir).state, state)
    }
    const thisRun = await runCrawl(dir, meta, state, network, input.runLimit)
    let summary: LargeSummary | undefined
    if (state.status === 'complete' || state.status === 'stopped')
      summary = summarizeLarge(dir, meta, state)
    return { id, dir, meta, state, resumed, thisRun, summary }
  } finally {
    release?.()
  }
}

// Each local writer publishes its own marker before checking for competitors.
// A dead process leaves an inert marker. Never steal another process's lock.
function acquireWriter(dir: string) {
  const name = `writer-${process.pid}-${randomUUID()}`
  const path = join(dir, name)
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
  const release = () => unlinkSync(path)
  try {
    for (const file of readdirSync(dir)) {
      const m = /^writer-(\d+)-/.exec(file)
      if (!m || file === name) continue
      try {
        process.kill(Number(m[1]), 0)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue
      }
      throw new GwgError(
        'CRAWL_BUSY',
        'Another local process is writing this crawl. Wait for it to finish.',
      )
    }
    return release
  } catch (error) {
    release()
    throw error
  }
}

function validate(
  p: LargeCrawlParams,
  network: NetworkOptions,
  start: string,
): LargeCrawlParams {
  const int = (v: number, min: number, max: number, name: string) => {
    if (!Number.isInteger(v) || v < min || v > max)
      throw new GwgError(
        'INVALID_INPUT',
        `${name} must be an integer from ${min} to ${max}.`,
      )
  }
  int(p.maxPages, 1, LARGE_LIMITS.maxPages, 'maxPages')
  int(p.maxDepth, 0, LARGE_LIMITS.maxDepth, 'maxDepth')
  int(p.concurrency, 1, LARGE_LIMITS.concurrency, 'concurrency')
  int(p.checkpointEvery, 1, 100_000, 'checkpointEvery')
  int(p.maxBytes, 1_000_000, LARGE_LIMITS.maxBytes, 'maxBytes')
  const rpsMax =
    network.allowPrivate &&
    ['127.0.0.1', '[::1]'].includes(new URL(start).hostname)
      ? LARGE_LIMITS.requestsPerSecondPrivate
      : LARGE_LIMITS.requestsPerSecond
  if (!(p.requestsPerSecond >= 1 / 60 && p.requestsPerSecond <= rpsMax))
    throw new GwgError(
      'INVALID_INPUT',
      `requestsPerSecond must be at least 1/60 and at most ${rpsMax}.`,
    )
  if (
    !Array.isArray(p.include) ||
    !Array.isArray(p.exclude) ||
    p.include.length > 20 ||
    p.exclude.length > 20
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Provide at most 20 path patterns per list.',
    )
  for (const g of [...p.include, ...p.exclude])
    if (!g.startsWith('/') || g.length > 300)
      throw new GwgError(
        'INVALID_INPUT',
        'Path patterns must start with / (use * as a wildcard).',
      )
  return p
}

async function runCrawl(
  dir: string,
  meta: LargeMeta,
  state: LargeState,
  networkOptions: NetworkOptions,
  runLimit?: number,
) {
  const files = largeFiles(dir)
  const params = meta.params
  const runStarted = Date.now()
  state.runs++
  state.status = 'running'
  // Repair and rebuild in-memory state from disk.
  const records = repairLines(files.records)
  repairEdges(files.edges, records)
  repairLines(files.frontier)
  if (existsSync(files.sitemap)) repairLines(files.sitemap)
  const interrupted = records > state.records
  const priorRecords = state.records
  state.records = records
  const table = new FpTable(Math.min(1 << 22, Math.max(1 << 14, records * 2)))
  let discovered = 0
  for (const e of jsonLines<{ u: string }>(files.frontier)) {
    const s = table.insertUrl(e.u)
    if (!((table.flags[s] as number) & SEEN)) discovered++
    table.flags[s] = (table.flags[s] as number) | SEEN
  }
  for (const r of jsonLines<LargePage>(files.records)) {
    if (r.i >= priorRecords) {
      state.bytes += r.bytes
      if (r.ix !== 'blocked') state.requests++
    }
    const s = table.insertUrl(r.url)
    table.flags[s] = (table.flags[s] as number) | FETCHED
  }
  if (state.sitemapSeeded && existsSync(files.sitemap)) {
    const reader = new LineReader(files.sitemap)
    for (let l = reader.next(); l; l = reader.next())
      if (l.text) {
        const s = table.insertUrl(l.text)
        table.flags[s] = (table.flags[s] as number) | SITEMAP
      }
    reader.close()
  }
  const remainingBytes = params.maxBytes - state.bytes
  const network = new Network(
    {
      ...networkOptions,
      maxBytes: Math.min(
        networkOptions.maxBytes ?? Infinity,
        Math.max(1, remainingBytes),
      ),
      maxRequests: Math.min(
        networkOptions.maxRequests ?? Infinity,
        Math.max(1, params.maxPages - records + 500),
      ),
    },
    {
      requestCeiling: LARGE_LIMITS.maxPages + 1000,
      byteCeiling: LARGE_LIMITS.maxBytes,
      keepAliveSockets: params.concurrency,
    },
  )
  const session = new CrawlSession(networkOptions, network)
  const fdFrontier = openSync(files.frontier, 'a', 0o600)
  const fdRecords = openSync(files.records, 'a', 0o600)
  const fdEdges = openSync(files.edges, 'a', 0o600)
  const allowed = pathFilter(params.include, params.exclude)
  const maxDiscovered = Math.min(
    4_000_000,
    Math.max(10_000, params.maxPages * 5),
  )
  const notes = new Set(
    state.notes.filter(
      (v) =>
        ![
          'The request or byte budget was reached.',
          'The page limit left discovered URLs unvisited.',
        ].includes(v),
    ),
  )
  if (interrupted)
    notes.add(
      'Recovered records after an interruption. Request and byte counters are approximate for in-flight transfers.',
    )
  let newRecords = 0,
    skipped = 0,
    stopReason = ''
  const checkpoint = (offset: number) => {
    state.frontierOffset = offset
    state.discovered = discovered
    state.requests += network.requests - countedRequests
    state.bytes += network.bytes - countedBytes
    countedRequests = network.requests
    countedBytes = network.bytes
    state.elapsedMs += Date.now() - lastClock
    lastClock = Date.now()
    state.notes = [...notes]
    state.updatedAt = new Date().toISOString()
    writeJson(files.state, { ...state, records: records + newRecords })
  }
  const inflight = new Set<Promise<void>>()
  let writeFailure: unknown
  let openReader: LineReader | undefined
  let countedRequests = 0,
    countedBytes = 0,
    lastClock = runStarted
  try {
    if (remainingBytes <= 0)
      throw new GwgError('ACQUISITION_LIMIT', 'Byte budget already spent.')
    const policy = await session.policy(meta.start)
    for (const note of session.policyNotes) notes.add(note)
    const declaredDelay = policy.getCrawlDelay('GWG-SEO') ?? 0
    const delayMs = declaredDelay * 1000
    if (!Number.isFinite(delayMs) || delayMs > 60000)
      throw new GwgError(
        'CRAWL_DELAY',
        'The declared crawl delay exceeds this session’s 60-second waiting limit.',
      )
    const interval = Math.max(1000 / params.requestsPerSecond, delayMs)
    if (delayMs > 1000 / params.requestsPerSecond)
      notes.add(
        `robots.txt crawl-delay of ${declaredDelay}s set the request pace.`,
      )
    let nextStart = Date.now() + delayMs
    const pace = async () => {
      const now = Date.now()
      if (nextStart > now + (interval < 1 ? 1 : 0)) await pause(nextStart - now)
      nextStart =
        interval < 1
          ? Math.max(nextStart, Date.now() - interval) + interval
          : Date.now() + interval
    }
    // Writes a frontier entry for a new URL.
    const enqueue = (url: string, depth: number, lines: string[]) => {
      const [h, l] = fingerprint(url)
      let s = table.find(h, l)
      if (s >= 0 && (table.flags[s] as number) & SEEN) return
      if (discovered >= maxDiscovered) {
        notes.add(`Discovery stopped at ${maxDiscovered} URLs.`)
        return
      }
      if (s < 0) s = table.insert(h, l)
      table.flags[s] = (table.flags[s] as number) | SEEN
      discovered++
      lines.push(`${JSON.stringify({ u: url, d: depth })}\n`)
    }
    if (!state.sitemapSeeded) {
      if (params.seedSitemaps) {
        const lines: string[] = []
        // No seed data is committed until the checkpoint below. A crash
        // during seeding starts both sitemap files over on the next run.
        const fdAlternates = openSync(files.alternates, 'w', 0o600)
        try {
          const seeded = await seedSitemaps(
            session,
            policy.getSitemaps(),
            meta.origin,
            allowed,
            Math.min(2_000_000, params.maxPages * 2),
            notes,
            pace,
            fdAlternates,
          )
          for (const u of seeded.urls) {
            const s = table.insertUrl(u)
            if ((table.flags[s] as number) & SITEMAP) continue
            table.flags[s] = (table.flags[s] as number) | SITEMAP
            lines.push(`${u}\n`)
          }
          writeFileSync(files.sitemap, lines.join(''), { mode: 0o600 })
          state.sitemapDocuments = seeded.documents
          state.sitemapUrls = lines.length
          state.sitemapAlternateRecords = seeded.alternateRecords
        } finally {
          closeSync(fdAlternates)
        }
      }
      state.sitemapSeeded = true
    }
    if (discovered === 0) {
      const lines: string[] = []
      enqueue(meta.start, 0, lines)
      writeSync(fdFrontier, lines.join(''))
    }
    checkpoint(state.frontierOffset)
    const reader = new LineReader(files.frontier, state.frontierOffset)
    openReader = reader
    // Dispatched items in frontier order; the checkpoint offset is the first
    // one not yet finished.
    const order: { offset: number; done: boolean }[] = []
    let head = 0
    const safeOffset = () => {
      while (head < order.length && order[head]?.done) head++
      if (head > 4096) {
        order.splice(0, head)
        head = 0
      }
      return head < order.length
        ? (order[head] as { offset: number }).offset
        : reader.position
    }

    let layer = 0
    const write = (
      item: { url: string; depth: number },
      rec: Omit<LargePage, 'i' | 'url' | 'depth' | 'sitemap'>,
      links: string[],
      newLines: string[],
    ) => {
      if (newLines.length) writeSync(fdFrontier, newLines.join(''))
      const [h, l] = fingerprint(item.url)
      const slot = table.insert(h, l)
      const targets: [number, number][] = []
      const unique = new Set<string>()
      for (const link of links) {
        if (unique.has(link) || link === item.url) continue
        unique.add(link)
        targets.push(fingerprint(link))
      }
      const seq = state.records + newRecords
      if (targets.length) writeSync(fdEdges, edgeBlock(seq, targets))
      const page: LargePage = {
        i: seq,
        url: item.url,
        depth: item.depth,
        sitemap: ((table.flags[slot] as number) & SITEMAP) !== 0,
        ...rec,
        outlinks: targets.length,
      }
      writeSync(fdRecords, `${JSON.stringify(page)}\n`)
      table.flags[slot] = (table.flags[slot] as number) | FETCHED
      newRecords++
    }
    const empty = {
      status: 0,
      title: '',
      description: '',
      h1: 0,
      canonical: '',
      robots: '',
      words: 0,
      bytes: 0,
      hash: '',
      outlinks: 0,
      location: '',
      ms: 0,
      error: '',
    }
    const fetchOne = async (
      item: { url: string; depth: number },
      entry: { done: boolean },
    ) => {
      const t0 = performance.now()
      try {
        let response: Awaited<ReturnType<Network['single']>>
        try {
          response = await network.single(item.url, 2_000_000)
          if (writeFailure) return
        } catch (error) {
          const f = failure(error)
          if (
            f.code === 'ACQUISITION_LIMIT' ||
            (f.code === 'BODY_LIMIT' && network.bytes >= network.byteLimit)
          ) {
            stopReason = 'The request or byte budget was reached.'
            return // not recorded, so a resume retries it
          }
          write(
            item,
            {
              ...empty,
              ix: 'error',
              error: f.code,
              ms: Math.round(performance.now() - t0),
            },
            [],
            [],
          )
          entry.done = true
          return
        }
        const ms = Math.round(performance.now() - t0)
        const status = response.status
        const childDepth = item.depth < 0 ? -1 : item.depth + 1
        const newLines: string[] = []
        if (status >= 300 && status < 400 && response.headers.location) {
          let location = ''
          try {
            location = webUrl(response.headers.location, item.url)
          } catch {}
          const links: string[] = []
          if (
            location &&
            new URL(location).origin === meta.origin &&
            allowed(location)
          ) {
            links.push(location)
            // A redirect target sits at the same depth as its source.
            enqueue(location, item.depth, newLines)
          }
          write(
            item,
            {
              ...empty,
              status,
              ix: 'redirect',
              location,
              bytes: response.bytes,
              ms,
            },
            links,
            newLines,
          )
          entry.done = true
          return
        }
        const html = /^(text\/html|application\/xhtml\+xml)(;|$)/i.test(
          response.headers['content-type'] ?? '',
        )
        if (!html) {
          write(
            item,
            {
              ...empty,
              status,
              ix: classify({
                status,
                error: '',
                html: false,
                noindex: false,
                canonical: '',
                url: item.url,
              }),
              bytes: response.bytes,
              ms,
              error: status < 300 ? 'NOT_HTML' : '',
            },
            [],
            [],
          )
          entry.done = true
          return
        }
        const page = inspectHtml(
          { ...response, redirects: [] },
          { keepText: true },
        )
        const robots = page.robots.join(', ').slice(0, 200)
        const http = httpCanonicals(response.headers.link ?? '', item.url)
        if (http.omitted)
          notes.add(
            'Malformed or anchored HTTP Link values were omitted from canonical checks.',
          )
        const elements = page.canonicalElements ?? page.canonicals.length
        const canonicalCount = elements + http.count
        const canonicalInvalid =
          http.invalid || elements !== page.canonicals.length
        const canonical =
          canonicalCount === 1 && !canonicalInvalid
            ? (page.canonicals[0] ?? http.first)
            : ''
        const links: string[] = []
        for (const link of page.links) {
          if (link.nofollow || new URL(link.url).origin !== meta.origin)
            continue
          if (!allowed(link.url)) continue
          links.push(link.url)
          if (childDepth >= 0 && childDepth > params.maxDepth) {
            notes.add('The depth limit excluded links.')
            continue
          }
          enqueue(link.url, childDepth, newLines)
        }
        if (page.truncated.length)
          notes.add(
            'Some pages had more links or text than the per-page limits; extra items were skipped.',
          )
        write(
          item,
          {
            status,
            title: page.title,
            description: page.description,
            h1: page.headings.length,
            canonical,
            canonicalCount,
            canonicalInvalid,
            directivesIncomplete:
              http.omitted ||
              page.truncated.some((t) => /robots|googlebot/i.test(t)),
            canonicalHttp: http.count,
            ...(status === 200
              ? {
                  hreflang: page.hreflang,
                  hreflangIncomplete: page.truncated.some((t) =>
                    t.includes('hreflang'),
                  ),
                }
              : {}),
            robots,
            ix: classify({
              status,
              error: '',
              html: true,
              noindex: page.findings.some(
                (f) => f.code === 'indexing-directive',
              ),
              canonical,
              url: item.url,
            }),
            words: page.wordCount,
            bytes: response.bytes,
            hash:
              status === 200 &&
              page.text &&
              !page.truncated.some((t) => t.startsWith('Body text'))
                ? hash16(page.text)
                : '',
            outlinks: 0,
            location: '',
            ms,
            error: '',
          },
          links,
          newLines,
        )
        entry.done = true
      } catch (error) {
        // A failed disk append must not be reclassified as a page failure.
        if ((error as NodeJS.ErrnoException).syscall) throw error
        write(
          item,
          {
            ...empty,
            ix: 'error',
            error: failure(error).code,
            ms: Math.round(performance.now() - t0),
          },
          [],
          [],
        )
        entry.done = true
      } finally {
        if (
          (state.records + newRecords) % params.checkpointEvery === 0 &&
          entry.done
        )
          checkpoint(safeOffset())
      }
    }
    for (;;) {
      if (stopReason) break
      if (runLimit !== undefined && newRecords + inflight.size >= runLimit) {
        if (!inflight.size) {
          state.status = 'paused'
          break
        }
        await Promise.race(inflight)
        continue
      }
      if (state.records + newRecords + inflight.size >= params.maxPages) {
        if (!inflight.size) break
        await Promise.race(inflight)
        continue
      }
      const line = reader.next()
      if (!line) {
        if (inflight.size) {
          await Promise.race(inflight)
          continue
        }
        if (!state.sitemapQueued) {
          state.sitemapQueued = true
          if (existsSync(files.sitemap)) {
            const newLines: string[] = []
            const sm = new LineReader(files.sitemap)
            for (let l = sm.next(); l; l = sm.next()) {
              if (!l.text || !allowed(l.text)) continue
              enqueue(l.text, -1, newLines)
              if (newLines.length >= 1000)
                writeSync(fdFrontier, newLines.splice(0).join(''))
            }
            sm.close()
            if (newLines.length) writeSync(fdFrontier, newLines.join(''))
          }
          continue
        }
        break
      }
      let item: { url: string; depth: number }
      try {
        const e = JSON.parse(line.text) as { u: string; d: number }
        item = { url: e.u, depth: e.d }
      } catch {
        throw new GwgError('STORE_FORMAT', 'The saved frontier is damaged.')
      }
      if (
        new URL(item.url).origin !== meta.origin ||
        (item.url !== meta.start && !allowed(item.url))
      )
        throw new GwgError(
          'SCOPE_MISMATCH',
          'A saved URL is outside this crawl’s scope.',
        )
      const entry = { offset: line.offset, done: false }
      order.push(entry)
      // Finish all outstanding requests at the current depth before
      // discovering children through a deeper (but faster) path.
      if (item.depth > layer) {
        await Promise.all(inflight)
        layer = item.depth
      }
      const slot = table.findUrl(item.url)
      if (slot >= 0 && (table.flags[slot] as number) & FETCHED) {
        entry.done = true
        skipped++
        continue
      }
      if (policy.isAllowed(item.url, 'GWG-SEO') === false) {
        write(
          item,
          { ...empty, ix: 'blocked', error: 'ROBOTS_DISALLOWED' },
          [],
          [],
        )
        entry.done = true
        if ((records + newRecords) % params.checkpointEvery === 0)
          checkpoint(safeOffset())
        continue
      }
      while (inflight.size >= params.concurrency) await Promise.race(inflight)
      if (stopReason) break
      await pace()
      if (stopReason) break
      const p: Promise<void> = fetchOne(item, entry)
        .catch((error) => {
          writeFailure = error
          stopReason = 'Unable to append the crawl to disk.'
        })
        .finally(() => inflight.delete(p))
      inflight.add(p)
    }
    await Promise.all(inflight)
    if (writeFailure) throw writeFailure
    const atEnd = reader.position
    const finalOffset = safeOffset()
    state.frontierRemaining =
      finalOffset < atEnd ||
      reader.next() !== undefined ||
      (!state.sitemapQueued && state.sitemapUrls > 0)
    if (stopReason) {
      state.status = 'stopped'
      notes.add(stopReason)
    } else if (state.status !== 'paused') {
      state.status = state.frontierRemaining ? 'stopped' : 'complete'
      if (state.frontierRemaining)
        notes.add('The page limit left discovered URLs unvisited.')
    }
    state.records += newRecords
    checkpoint(finalOffset)
  } catch (error) {
    await Promise.allSettled(inflight)
    state.records = records + newRecords
    state.status = 'stopped'
    notes.add(`Crawl stopped: ${failure(error).message}`)
    checkpoint(state.frontierOffset)
    throw error
  } finally {
    openReader?.close()
    closeSync(fdFrontier)
    closeSync(fdRecords)
    closeSync(fdEdges)
    network.close()
  }
  return {
    records: newRecords,
    requests: network.requests,
    ms: Date.now() - runStarted,
    skipped,
  }
}

/** Read sitemaps (and up to two levels of indexes) into a URL list. */
async function seedSitemaps(
  session: CrawlSession,
  declared: string[],
  origin: string,
  allowed: (url: string) => boolean,
  cap: number,
  notes: Set<string>,
  pace: () => Promise<void>,
  fdAlternates: number,
) {
  const queue = (declared.length ? declared : [`${origin}/sitemap.xml`])
    .slice(0, 50)
    .map((u) => ({ url: u, level: 0 }))
  const documents: string[] = [],
    urls: string[] = [],
    seen = new Set<string>()
  let urlBytes = 0,
    alternateRecords = 0
  const maxUrlBytes = 32_000_000
  if (declared.length > 50)
    notes.add('Only the first 50 declared sitemaps were considered.')
  while (
    queue.length &&
    seen.size < 200 &&
    urls.length < cap &&
    urlBytes < maxUrlBytes
  ) {
    const item = queue.shift() as { url: string; level: number }
    let target: string
    try {
      target = webUrl(item.url)
    } catch {
      notes.add('A declared sitemap URL was invalid.')
      continue
    }
    if (seen.has(target)) continue
    seen.add(target)
    try {
      const permitted = async (url: string) => {
        if (new URL(url).origin !== origin || !(await session.allowed(url)))
          return false
        await pace()
        return true
      }
      if (!(await permitted(target))) {
        notes.add('Skipped a cross-origin or robots-disallowed sitemap.')
        continue
      }
      const response = await session.network.get(target, 50_000_000, permitted)
      documents.push(target)
      if (response.status !== 200) {
        notes.add(`Sitemap ${target} returned HTTP ${response.status}.`)
        continue
      }
      const parsed = parseSitemap(response.body, 50_000)
      for (const reason of parsed.reasons) notes.add(reason)
      const admitted =
        parsed.root === 'urlset' && /hreflang/i.test(response.body)
          ? new Map<string, number>()
          : undefined
      for (const entry of parsed.entries) {
        if (entry.kind === 'sitemap') {
          if (item.level < 2) {
            if (queue.length < 200)
              queue.push({ url: entry.url, level: item.level + 1 })
            else notes.add('Sitemap index queue limited to 200 entries.')
          } else
            notes.add(
              'Sitemap indexes nested deeper than two levels were skipped.',
            )
        } else if (
          new URL(entry.url).origin === origin &&
          allowed(entry.url) &&
          urls.length < cap &&
          urlBytes < maxUrlBytes
        ) {
          urls.push(entry.url)
          if (admitted)
            admitted.set(entry.url, (admitted.get(entry.url) ?? 0) + 1)
          urlBytes += Buffer.byteLength(entry.url)
        }
      }
      if (admitted)
        alternateRecords += saveSitemapAlternates(
          response.body,
          admitted,
          fdAlternates,
          notes,
        )
      if (parsed.total > 50_000)
        notes.add(
          `Sitemap ${target} listed more than 50000 entries; extra entries were skipped.`,
        )
    } catch (error) {
      if (error instanceof GwgError && error.code === 'CRAWL_IO') throw error
      notes.add(`Sitemap ${target} could not be read (${failure(error).code}).`)
    }
  }
  if (queue.length && seen.size >= 200)
    notes.add('Sitemap seeding stopped at 200 documents.')
  if (urlBytes >= maxUrlBytes) notes.add('Sitemap URL list limited to 32 MB.')
  if (urls.length >= cap) notes.add(`Sitemap seeding stopped at ${cap} URLs.`)
  return { documents, urls, alternateRecords }
}

export type LargeSummary = {
  crawlId: string
  start: string
  generatedAt: string
  status: LargeState['status']
  records: number
  statusCodes: Record<string, number>
  indexability: Record<string, number>
  depth: { depth: string; pages: number }[]
  duplicates: Record<
    'title' | 'description' | 'content',
    {
      groups: number
      pages: number
      examples: { value: string; count: number; urls: string[] }[]
    }
  >
  orphans: { count: number; sitemapUrls: number; examples: string[] }
  redirects: {
    count: number
    chains: number
    loops: number
    toErrors: number
    examples: {
      url: string
      hops: number
      final: string
      finalStatus: number
      loop: boolean
    }[]
  }
  slowest: { url: string; ms: number; status: number }[]
  templates: {
    template: string
    pages: number
    indexable: number
    avgWords: number
  }[]
  templatesTotal: number
  errors: Record<string, number>
  timing: { avgMs: number; p50Ms: number; p95Ms: number }
}

const top = <T>(list: T[], item: T, n: number, key: (x: T) => number) => {
  if (list.length < n) {
    list.push(item)
    list.sort((a, b) => key(b) - key(a))
  } else if (key(item) > key(list[n - 1] as T)) {
    list[n - 1] = item
    list.sort((a, b) => key(b) - key(a))
  }
}

/**
 * Streaming summaries and exports. Reads records.jsonl twice and edges.bin
 * once; duplicate detection groups hash buckets on disk one at a time.
 */
export function summarizeLarge(
  dir: string,
  meta: LargeMeta,
  state: LargeState,
): LargeSummary {
  const files = largeFiles(dir)
  const table = new FpTable(Math.max(1 << 14, state.records * 2)).columns()
  const statusCodes: Record<string, number> = {},
    indexability: Record<string, number> = {},
    depth = new Map<number, number>(),
    errors: Record<string, number> = {}
  const redirects = new Map<string, string>()
  let redirectCapped = false
  const slowest: { url: string; ms: number; status: number }[] = []
  const templates = new Map<
    string,
    { pages: number; indexable: number; words: number }
  >()
  let templatesOverflow = 0
  const msHistogram = new Uint32Array(6001)
  let msTotal = 0,
    timed = 0
  const work = files.work
  const buckets = {
    title: new Buckets(work, 'title'),
    description: new Buckets(work, 'description'),
    content: new Buckets(work, 'content'),
  }
  for (const r of jsonLines<LargePage>(files.records)) {
    const s = table.insertUrl(r.url)
    table.status[s] = r.status
    table.node[s] = r.i
    if (r.sitemap) table.flags[s] = (table.flags[s] as number) | SITEMAP
    statusCodes[String(r.status)] = (statusCodes[String(r.status)] ?? 0) + 1
    indexability[r.ix] = (indexability[r.ix] ?? 0) + 1
    depth.set(r.depth, (depth.get(r.depth) ?? 0) + 1)
    if (r.error) errors[r.error] = (errors[r.error] ?? 0) + 1
    if (r.ix === 'redirect' && r.location) {
      if (redirects.size < 500_000) redirects.set(r.url, r.location)
      else redirectCapped = true
    }
    if (r.status) {
      top(slowest, { url: r.url, ms: r.ms, status: r.status }, 20, (x) => x.ms)
      const bin = Math.min(6000, Math.floor(r.ms / 10))
      msHistogram[bin] = (msHistogram[bin] as number) + 1
      msTotal += r.ms
      timed++
    }
    if (r.status === 200 && r.ix !== 'not-html') {
      const t = template(r.url)
      const g = templates.get(t)
      if (g) {
        g.pages++
        g.words += r.words
        if (r.ix === 'indexable') g.indexable++
      } else if (templates.size < 20_000)
        templates.set(t, {
          pages: 1,
          indexable: r.ix === 'indexable' ? 1 : 0,
          words: r.words,
        })
      else templatesOverflow++
      if (r.title)
        buckets.title.add(hash16(r.title), JSON.stringify([r.url, r.title]))
      if (r.description)
        buckets.description.add(
          hash16(r.description),
          JSON.stringify([r.url, r.description]),
        )
      if (r.hash) buckets.content.add(r.hash, JSON.stringify([r.url, '']))
    }
  }
  // Inlinks from the edge list.
  for (const block of edgeBlocks(files.edges))
    for (let k = 0; k < block.targets.length; k += 2) {
      const s = table.find(
        block.targets[k] as number,
        block.targets[k + 1] as number,
      )
      if (s >= 0) table.inlinks[s] = (table.inlinks[s] as number) + 1
    }
  const duplicates = {} as LargeSummary['duplicates']
  for (const [name, b] of Object.entries(buckets) as [
    keyof typeof buckets,
    Buckets,
  ][]) {
    let groups = 0,
      pages = 0
    const examples: { value: string; count: number; urls: string[] }[] = []
    for (const { count, examples: values } of b.groups()) {
      if (count < 2) continue
      groups++
      pages += count
      const parsed = values.map((v) => JSON.parse(v) as [string, string])
      top(
        examples,
        {
          value: name === 'content' ? '' : (parsed[0]?.[1] ?? ''),
          count,
          urls: parsed
            .map((p) => p[0])
            .sort()
            .slice(0, 5),
        },
        20,
        (x) => x.count,
      )
    }
    b.cleanup()
    duplicates[name] = { groups, pages, examples }
  }
  // Redirect chains.
  const chainOf = (url: string) => {
    let hops = 0,
      current = url,
      loop = false
    const visited = new Set<string>()
    for (;;) {
      const next = redirects.get(current)
      if (next === undefined) break
      if (visited.has(current)) {
        loop = true
        break
      }
      if (hops >= 20) {
        if (
          !state.notes.includes(
            'Redirect chains were traced for at most 20 hops.',
          )
        )
          state.notes.push('Redirect chains were traced for at most 20 hops.')
        break
      }
      visited.add(current)
      hops++
      current = next
    }
    const s = table.findUrl(current)
    return {
      hops,
      final: current,
      finalStatus: s >= 0 ? (table.status[s] as number) : 0,
      loop,
    }
  }
  let chains = 0,
    loops = 0,
    toErrors = 0
  const chainExamples: LargeSummary['redirects']['examples'] = []
  for (const url of redirects.keys()) {
    const c = chainOf(url)
    if (c.loop) loops++
    else if (c.hops >= 2) chains++
    if (!c.loop && c.finalStatus >= 400) toErrors++
    if (c.loop || c.hops >= 2 || c.finalStatus >= 400)
      top(chainExamples, { url, ...c }, 20, (x) => x.hops + (x.loop ? 100 : 0))
  }
  // Second pass: exports with inlinks and chains; orphan candidates.
  const csvHeader = [
    'url',
    'status',
    'depth',
    'indexability',
    'title',
    'description',
    'h1',
    'canonical',
    'robots',
    'words',
    'bytes',
    'content_hash',
    'outlinks',
    'inlinks',
    'in_sitemap',
    'redirect_location',
    'redirect_hops',
    'redirect_final',
    'ms',
    'error',
  ]
  const fdJson = openSync(`${files.pagesJsonl}.tmp`, 'w', 0o600)
  const fdCsv = openSync(`${files.pagesCsv}.tmp`, 'w', 0o600)
  writeSync(fdCsv, `${csvHeader.join(',')}\n`)
  let orphanCount = 0
  const orphanExamples: string[] = []
  let jsonBuf: string[] = [],
    csvBuf: string[] = []
  // Multilingual pages can carry up to 100 long URLs. Bound the export
  // buffers by size as well as count before joining them into strings.
  let jsonChars = 0
  const flush = () => {
    jsonChars = 0
    if (jsonBuf.length) writeSync(fdJson, jsonBuf.join(''))
    if (csvBuf.length) writeSync(fdCsv, csvBuf.join(''))
    jsonBuf = []
    csvBuf = []
  }
  for (const r of jsonLines<LargePage>(files.records)) {
    const s = table.findUrl(r.url)
    const inlinks = s >= 0 ? (table.inlinks[s] as number) : 0
    const chain = r.ix === 'redirect' && r.location ? chainOf(r.url) : undefined
    if (
      r.sitemap &&
      inlinks === 0 &&
      r.url !== meta.start &&
      r.ix === 'indexable'
    ) {
      orphanCount++
      if (orphanExamples.length < 100) orphanExamples.push(r.url)
    }
    const out = {
      ...r,
      inlinks,
      ...(chain
        ? {
            redirectHops: chain.hops,
            redirectFinal: chain.final,
            redirectLoop: chain.loop,
          }
        : {}),
    }
    const recordLine = `${JSON.stringify(out)}\n`
    jsonBuf.push(recordLine)
    jsonChars += recordLine.length
    csvBuf.push(
      `${[
        r.url,
        r.status,
        r.depth,
        r.ix,
        r.title,
        r.description,
        r.h1,
        r.canonical,
        r.robots,
        r.words,
        r.bytes,
        r.hash,
        r.outlinks,
        inlinks,
        r.sitemap,
        r.location,
        chain?.hops ?? '',
        chain?.final ?? '',
        r.ms,
        r.error,
      ]
        .map(csvCell)
        .join(',')}\n`,
    )
    if (jsonBuf.length >= 2000 || jsonChars >= 2_000_000) flush()
  }
  flush()
  closeSync(fdJson)
  closeSync(fdCsv)
  renameIfExists(`${files.pagesJsonl}.tmp`, files.pagesJsonl)
  renameIfExists(`${files.pagesCsv}.tmp`, files.pagesCsv)
  const percentile = (p: number) => {
    let seen = 0
    const target = Math.ceil(timed * p)
    for (let i = 0; i < msHistogram.length; i++) {
      seen += msHistogram[i] as number
      if (seen >= target) return i * 10
    }
    return 60000
  }
  const notes = [...state.notes]
  if (redirectCapped)
    notes.push('Redirect chain analysis was limited to 500000 redirects.')
  if (templatesOverflow)
    notes.push('Template grouping stopped at 20000 templates.')
  const summary: LargeSummary = {
    crawlId: meta.id,
    start: meta.start,
    generatedAt: new Date().toISOString(),
    status: state.status,
    records: state.records,
    statusCodes,
    indexability,
    depth: [...depth]
      .sort((a, b) => (a[0] < 0 ? 1e9 : a[0]) - (b[0] < 0 ? 1e9 : b[0]))
      .map(([d, pages]) => ({
        depth: d < 0 ? 'sitemap-only' : String(d),
        pages,
      })),
    duplicates,
    orphans: {
      count: orphanCount,
      sitemapUrls: state.sitemapUrls,
      examples: orphanExamples,
    },
    redirects: {
      count: redirects.size,
      chains,
      loops,
      toErrors,
      examples: chainExamples,
    },
    slowest,
    templates: [...templates]
      .sort((a, b) => b[1].pages - a[1].pages || a[0].localeCompare(b[0]))
      .slice(0, 50)
      .map(([t, g]) => ({
        template: t,
        pages: g.pages,
        indexable: g.indexable,
        avgWords: Math.round(g.words / g.pages),
      })),
    templatesTotal: templates.size,
    errors,
    timing: {
      avgMs: timed ? Math.round(msTotal / timed) : 0,
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
    },
  }
  writeFileSync(files.summaryMd, renderLargeSummary(summary, 'markdown'), {
    mode: 0o600,
  })
  writeFileSync(files.summaryCsv, renderLargeSummary(summary, 'csv'), {
    mode: 0o600,
  })
  state.notes = notes
  writeJson(files.summary, summary)
  writeJson(files.state, state)
  return summary
}
function renameIfExists(from: string, to: string) {
  if (existsSync(from)) renameSync(from, to)
}

/** Render a large-crawl summary as JSON, Markdown or CSV (section,key,value). */
export function renderLargeSummary(
  s: LargeSummary,
  format: 'json' | 'markdown' | 'csv',
) {
  if (format === 'json') return `${JSON.stringify(s, null, 2)}\n`
  const rows: [string, string, string | number][] = [
    ['crawl', 'id', s.crawlId],
    ['crawl', 'start', s.start],
    ['crawl', 'status', s.status],
    ['crawl', 'records', s.records],
  ]
  for (const [k, v] of Object.entries(s.statusCodes))
    rows.push(['status', k, v])
  for (const [k, v] of Object.entries(s.indexability))
    rows.push(['indexability', k, v])
  for (const d of s.depth) rows.push(['depth', d.depth, d.pages])
  for (const [k, v] of Object.entries(s.duplicates)) {
    rows.push([`duplicate-${k}`, 'groups', v.groups])
    rows.push([`duplicate-${k}`, 'pages', v.pages])
  }
  rows.push(['orphans', 'count', s.orphans.count])
  rows.push(['redirects', 'count', s.redirects.count])
  rows.push(['redirects', 'chains', s.redirects.chains])
  rows.push(['redirects', 'loops', s.redirects.loops])
  rows.push(['redirects', 'to-errors', s.redirects.toErrors])
  for (const t of s.templates) rows.push(['template', t.template, t.pages])
  for (const p of s.slowest) rows.push(['slowest-ms', p.url, p.ms])
  for (const [k, v] of Object.entries(s.errors)) rows.push(['error', k, v])
  rows.push(['timing', 'avg-ms', s.timing.avgMs])
  rows.push(['timing', 'p50-ms', s.timing.p50Ms])
  rows.push(['timing', 'p95-ms', s.timing.p95Ms])
  if (format === 'csv')
    return `section,key,value\n${rows.map((r) => r.map(csvCell).join(',')).join('\n')}\n`
  const md = (v: string | number) =>
    String(v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/\|/g, '\\|')
      .replace(/[\n\r]/g, ' ')
  const table = (head: string[], body: (string | number)[][]) =>
    `| ${head.join(' | ')} |\n| ${head.map(() => '---').join(' | ')} |\n${body.map((r) => `| ${r.map(md).join(' | ')} |`).join('\n')}\n`
  return [
    `# Large crawl ${s.crawlId}`,
    '',
    `Start: ${s.start}  `,
    `Status: ${s.status}, ${s.records} records, generated ${s.generatedAt}`,
    '',
    '## Status codes',
    table(['Status', 'Pages'], Object.entries(s.statusCodes)),
    '## Indexability',
    table(['Class', 'Pages'], Object.entries(s.indexability)),
    '## Pages by depth',
    table(
      ['Depth', 'Pages'],
      s.depth.map((d) => [d.depth, d.pages]),
    ),
    '## Duplicates (200 HTML pages)',
    table(
      ['Field', 'Groups', 'Pages'],
      Object.entries(s.duplicates).map(([k, v]) => [k, v.groups, v.pages]),
    ),
    '## Orphan candidates and redirects',
    table(
      ['Measure', 'Count'],
      [
        ['Indexable in sitemap, 0 internal links', s.orphans.count],
        ['Redirects', s.redirects.count],
        ['Chains (2+ hops)', s.redirects.chains],
        ['Loops', s.redirects.loops],
        ['Ending in 4xx/5xx', s.redirects.toErrors],
      ],
    ),
    '## Templates',
    table(
      ['Template', 'Pages', 'Indexable', 'Avg words'],
      s.templates.map((t) => [t.template, t.pages, t.indexable, t.avgWords]),
    ),
    '## Slowest pages',
    table(
      ['URL', 'ms', 'Status'],
      s.slowest.map((p) => [p.url, p.ms, p.status]),
    ),
  ].join('\n')
}
