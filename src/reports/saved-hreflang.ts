import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { LARGE_LIMITS, type LargePage, openLargeCrawl } from '../large-crawl.js'
import { FpTable, LineReader } from '../large-store.js'
import { type Finding, GwgError, report, webUrl } from '../model.js'
import { hreflangProblem } from './deep-site-hreflang.js'
import { finding } from './deep-site-lib.js'
import type { SavedOptions } from './saved-canonicals.js'
import type { RunContext } from './shared.js'
import { storeOf } from './technical-crawl.js'
import { classify } from './technical-links.js'

export const returnStates = [
  'self',
  'matched',
  'missing',
  'mismatch',
  'unknown',
  'unlabeled',
] as const
type ReturnStatus = (typeof returnStates)[number]
type Channel = 'page' | 'sitemap'
type Filters = SavedOptions & {
  language?: string
  channel?: Channel
  returnStatus?: ReturnStatus
}
type Source = 'html' | 'http' | 'sitemap'
type Alternate = { language: string; url: string; source?: 'http' }
type RecordData = {
  url: string
  hreflang?: Alternate[]
  hreflangIncomplete?: boolean
} & Partial<LargePage>
const bad = (): never => {
  throw new GwgError(
    'STORE_FORMAT',
    'Incomplete or inconsistent saved language data. Restore the finished crawl or start a new one.',
  )
}
function validURL(url: string) {
  try {
    return typeof url === 'string' && url === webUrl(url)
  } catch {
    return false
  }
}
function parse(line: string): RecordData {
  try {
    return JSON.parse(line)
  } catch {
    return bad()
  }
}
function eligible(r: RecordData) {
  return (
    r.status === 200 &&
    !r.error &&
    ['indexable', 'canonicalized', 'noindex'].includes(r.ix ?? '')
  )
}
function validate(
  r: RecordData,
  channel: Channel,
  index: number,
  origin: string,
) {
  if (!r || !validURL(r.url) || new URL(r.url).origin !== origin) bad()
  if (channel === 'page') {
    if (
      r.i !== index ||
      typeof r.status !== 'number' ||
      !Number.isInteger(r.status) ||
      r.status < 0 ||
      r.status > 999 ||
      !r.ix ||
      typeof r.error !== 'string' ||
      typeof r.canonical !== 'string' ||
      (r.canonical && !validURL(r.canonical))
    )
      bad()
    if (r.hreflang === undefined && r.hreflangIncomplete === undefined) return
  }
  if (
    !Array.isArray(r.hreflang) ||
    r.hreflang.length > 100 ||
    typeof r.hreflangIncomplete !== 'boolean'
  )
    bad()
  for (const h of r.hreflang ?? []) {
    if (
      !h ||
      !validURL(h.url) ||
      typeof h.language !== 'string' ||
      h.language.length > 40 ||
      (h.source !== undefined && (h.source !== 'http' || channel === 'sitemap'))
    )
      bad()
  }
}

// Byte positions fit safely in doubles beyond the four GiB boundary. The
// index holds no page bodies or URL strings. A bounded cache avoids repeated
// reads for nearby translations and frequently referenced language selectors.
class SavedIndex {
  private readonly table: FpTable
  private readonly offsets: Float64Array
  private readonly lengths: Uint32Array
  private fd?: number
  private readonly cache = new Map<string, { r: RecordData; bytes: number }>()
  private cachedBytes = 0
  duplicates = 0
  constructor(
    private path: string,
    channel: Channel,
    expected: number,
    origin: string,
  ) {
    this.table = new FpTable(expected * 2)
    this.offsets = new Float64Array(this.table.capacity)
    this.lengths = new Uint32Array(this.table.capacity)
    if (!existsSync(path)) bad()
    let seen = 0
    for (const { r, offset, size } of this.scan()) {
      if (seen >= expected) bad()
      validate(r, channel, seen++, origin)
      const slot = this.table.insertUrl(r.url)
      if (this.lengths[slot]) {
        if (channel === 'page') bad()
        if (this.offsets[slot] !== -1) this.duplicates++
        this.offsets[slot] = -1
      } else {
        this.offsets[slot] = offset
        this.lengths[slot] = size
      }
    }
    if (seen !== expected) bad()
  }
  *scan() {
    const reader = new LineReader(this.path)
    try {
      for (let line = reader.next(); line; line = reader.next()) {
        const size = reader.position - line.offset
        if (size > 2_000_000) bad()
        yield { r: parse(line.text), offset: line.offset, size }
      }
      if (reader.position !== statSync(this.path).size) bad()
    } finally {
      reader.close()
    }
  }
  duplicate(url: string) {
    return this.duplicates > 0 && this.offsets[this.table.findUrl(url)] === -1
  }
  get(url: string) {
    const cached = this.cache.get(url)
    if (cached) return cached.r
    const slot = this.table.findUrl(url)
    if (slot < 0 || this.offsets[slot] === -1) return
    const bytes = this.lengths[slot] as number
    const buf = Buffer.allocUnsafe(bytes)
    this.fd ??= openSync(this.path, 'r')
    if (
      readSync(this.fd, buf, 0, bytes, this.offsets[slot] as number) !== bytes
    )
      bad()
    const r = parse(buf.toString('utf8'))
    if (r.url !== url) bad()
    while (this.cachedBytes + bytes > 4_000_000 || this.cache.size >= 2048) {
      const first = this.cache.keys().next().value as string
      this.cachedBytes -= this.cache.get(first)?.bytes ?? 0
      this.cache.delete(first)
    }
    this.cache.set(url, { r, bytes })
    this.cachedBytes += bytes
    return r
  }
  close() {
    if (this.fd !== undefined) closeSync(this.fd)
  }
}

function targetState(
  r: RecordData | undefined,
  target: string,
  origin: string,
) {
  if (!r) return new URL(target).origin === origin ? 'unseen' : 'external'
  if (r.ix === 'blocked' || (r.status && classify(r.status) === 'blocked'))
    return 'blocked'
  if (r.ix === 'not-html') return 'non-html'
  if (r.error || !r.status) return 'failed'
  if (r.status >= 400) return 'error'
  if (r.ix === 'redirect') return 'redirect'
  if (!eligible(r)) return 'unsupported'
  if (r.ix === 'noindex') return 'noindex'
  if (r.canonical && r.canonical !== r.url) return 'canonicalized'
  return 'ok'
}

function entries(r: RecordData, channel: Channel) {
  const pairs = new Map<
    string,
    { language: string; target: string; sources: Source[] }
  >()
  const labels = new Map<string, number>()
  for (const h of r.hreflang ?? []) {
    const language = h.language.trim().toLowerCase(),
      target = h.url
    const key = `${language}\0${target}`
    const prior = pairs.get(key)
    const source = channel === 'sitemap' ? 'sitemap' : (h.source ?? 'html')
    if (prior) {
      if (!prior.sources.includes(source)) prior.sources.push(source)
      continue
    }
    pairs.set(key, { language, target, sources: [source] })
    labels.set(language, (labels.get(language) ?? 0) + 1)
  }
  return { pairs, labels }
}

function labelsFor(r: RecordData, url: string) {
  return [
    ...new Set(
      (r.hreflang ?? [])
        .filter((h) => h.url === url)
        .map((h) => h.language.trim().toLowerCase()),
    ),
  ]
}
function verifyReturn(
  source: RecordData,
  target: string,
  own: string[],
  reverse: RecordData | undefined,
  channel: Channel,
  targetStatus: string,
): { status: ReturnStatus; reason: string; labels: string[] } {
  if (target === source.url)
    return { status: 'self', reason: 'self', labels: [] }
  if (channel === 'page' && (!reverse || !eligible(reverse)))
    return { status: 'unknown', reason: targetStatus, labels: [] }
  if (!reverse?.hreflang || (channel === 'sitemap' && !reverse.hreflang.length))
    return {
      status: 'unknown',
      reason: channel === 'page' ? 'legacy' : 'sitemap-unobserved',
      labels: [],
    }
  const labels = labelsFor(reverse, source.url)
  if (reverse.hreflangIncomplete)
    return { status: 'unknown', reason: 'target-incomplete', labels }
  if (!labels.length)
    return { status: 'missing', reason: 'no-return-url', labels }
  if (own.some((l) => labels.includes(l)))
    return { status: 'matched', reason: 'shared-label', labels }
  if (source.hreflangIncomplete)
    return { status: 'unknown', reason: 'source-incomplete', labels }
  if (!own.length)
    return { status: 'unlabeled', reason: 'no-valid-self-label', labels }
  return { status: 'mismatch', reason: 'different-labels', labels }
}

const advice: Record<string, string> = {
  'hreflang-target-error':
    'Check the recorded response and restore or replace the alternate.',
  'hreflang-target-redirect':
    'Inspect the final URL and refer to the equivalent page directly.',
  'hreflang-target-noindex':
    'Check the target directive and whether this version belongs in search.',
  'hreflang-target-canonicalized':
    'Confirm whether the alternate should point to the preferred version.',
  'hreflang-conflict':
    'Compare all URLs for this label and publish the intended version.',
  'hreflang-no-return':
    'Check the target declarations and add the reciprocal link for the source locale.',
  'hreflang-target-unverified':
    'Check the destination response separately. A sitemap mapping does not establish page access.',
  'hreflang-return-unverified':
    'Inspect the exact destination or both annotated sitemap entries before diagnosing an omission.',
  'hreflang-return-mismatch':
    'Compare the source self labels with the labels pointing back before changing either page.',
  'hreflang-invalid-code':
    'Check the language, script and region against the intended market.',
  'hreflang-no-self': 'Check the locale and add a self-reference.',
  'hreflang-no-x-default':
    'Decide whether unmatched visitors need a fallback. This is optional.',
  'hreflang-source-mismatch':
    'Compare the page and sitemap mappings for the same source and label.',
}

export const pairKey = (
  url: string,
  channel: Channel,
  language: string,
  target: string,
) => JSON.stringify([url, channel, language, target])
export async function savedHreflang(
  crawlId: string,
  input: Filters,
  ctx: RunContext,
  // Internal exact selection. It never derives a verdict from missing rows.
  only?: { urls: ReadonlySet<string>; pairs: ReadonlySet<string> },
) {
  const { files, meta, state } = await openLargeCrawl(storeOf(ctx), crawlId)
  if (input.url && webUrl(input.url) !== meta.start)
    throw new GwgError(
      'SCOPE_MISMATCH',
      'Use the exact start URL of the saved crawl or omit url.',
    )
  if (state.status !== 'complete' || state.frontierRemaining)
    throw new GwgError(
      'CRAWL_UNFINISHED',
      'Resume site.crawl-large to completion before checking saved hreflang.',
    )
  const records = state.records,
    count = state.sitemapAlternateRecords
  if (
    !Number.isSafeInteger(records) ||
    records < 0 ||
    records > LARGE_LIMITS.maxPages ||
    (count !== undefined &&
      (!Number.isSafeInteger(count) || count < 0 || count > 2_000_000))
  )
    bad()
  const pageIndex = new SavedIndex(files.records, 'page', records, meta.origin)
  const sitemap =
    count === undefined
      ? undefined
      : new SavedIndex(files.alternates, 'sitemap', count, meta.origin)
  const offset = input.offset ?? 0,
    limit = input.limit ?? 25,
    languageFilter = input.language?.toLowerCase()
  const reasons = state.notes.slice(0, 50).map((n) => n.slice(0, 500))
  if (state.notes.length > 50)
    reasons.push('Additional crawl notes are available in the saved crawl.')
  const pages = [],
    findings: Finding[] = []
  const returnCounts: Record<string, number> = {},
    findingCounts: Record<string, number> = {},
    targetCounts: Record<string, number> = {}
  let matched = 0,
    pagesFetched = 0,
    pagesAnnotated = 0,
    pagesWithHttpAlternates = 0,
    legacyPages = 0,
    incompletePages = 0,
    sitemapUrlsAnnotated = 0,
    incompleteSitemapEntries = 0,
    declarations = 0,
    omitted = 0,
    findingBytes = 0
  try {
    for (const channel of ['page', 'sitemap'] as const) {
      const index = channel === 'page' ? pageIndex : sitemap
      if (!index) continue
      for (const { r } of index.scan()) {
        if (channel === 'page') {
          if (!eligible(r)) continue
          pagesFetched++
          if (!r.hreflang) {
            legacyPages++
            continue
          }
          if (r.hreflangIncomplete) incompletePages++
          if (!r.hreflang.length) continue
          pagesAnnotated++
          if (r.hreflang.some((h) => h.source === 'http'))
            pagesWithHttpAlternates++
        } else {
          if (index.duplicate(r.url)) continue
          if (r.hreflangIncomplete) incompleteSitemapEntries++
          if (!r.hreflang?.length) continue
          sitemapUrlsAnnotated++
        }
        if (only && !only.urls.has(r.url)) continue
        const { pairs, labels } = entries(r, channel)
        const own = labelsFor(r, r.url).filter(
          (l) => l !== 'x-default' && !hreflangProblem(l),
        )
        const self = [...pairs.values()].some((h) => h.target === r.url)
        const peer =
          channel === 'page' ? sitemap?.get(r.url) : pageIndex.get(r.url)
        const other =
          peer?.hreflang?.length &&
          !peer.hreflangIncomplete &&
          !r.hreflangIncomplete &&
          (channel === 'page' || eligible(peer))
            ? entries(peer, channel === 'page' ? 'sitemap' : 'page').pairs
            : undefined
        for (const [key, { language, target, sources }] of pairs) {
          if (
            only &&
            !only.pairs.has(pairKey(r.url, channel, language, target))
          )
            continue
          declarations++
          const dest =
            channel === 'page' && target === r.url ? r : pageIndex.get(target)
          const targetStatus = targetState(dest, target, meta.origin)
          const reverse =
            channel === 'page' ? dest : target === r.url ? r : index.get(target)
          const check = verifyReturn(
            r,
            target,
            own,
            reverse,
            channel,
            targetStatus,
          )
          const returnStatus = check.status
          const codes: string[] = []
          if (hreflangProblem(language)) codes.push('hreflang-invalid-code')
          if ((labels.get(language) ?? 0) > 1) codes.push('hreflang-conflict')
          if (!r.hreflangIncomplete) {
            if (!self) codes.push('hreflang-no-self')
            if (labels.size >= 2 && !labels.has('x-default'))
              codes.push('hreflang-no-x-default')
          }
          if (other && !other.has(key)) codes.push('hreflang-source-mismatch')
          if (
            ['noindex', 'canonicalized', 'redirect', 'error'].includes(
              targetStatus,
            )
          )
            codes.push(`hreflang-target-${targetStatus}`)
          if (
            targetStatus === 'noindex' &&
            dest?.canonical &&
            dest.canonical !== target
          )
            codes.push('hreflang-target-canonicalized')
          if (
            channel === 'sitemap' &&
            !['ok', 'error', 'redirect', 'noindex', 'canonicalized'].includes(
              targetStatus,
            )
          )
            codes.push('hreflang-target-unverified')
          if (returnStatus === 'missing') codes.push('hreflang-no-return')
          if (returnStatus === 'mismatch')
            codes.push('hreflang-return-mismatch')
          if (returnStatus === 'unknown')
            codes.push('hreflang-return-unverified')
          targetCounts[targetStatus] = (targetCounts[targetStatus] ?? 0) + 1
          returnCounts[returnStatus] = (returnCounts[returnStatus] ?? 0) + 1
          for (const code of codes)
            findingCounts[code] = (findingCounts[code] ?? 0) + 1
          if (
            (input.channel && input.channel !== channel) ||
            (input.returnStatus && input.returnStatus !== returnStatus) ||
            (languageFilter && languageFilter !== language) ||
            (input.problemsOnly && !codes.length)
          )
            continue
          if (matched++ < offset || pages.length >= limit) continue
          pages.push({
            url: r.url,
            target,
            channel,
            language,
            sources,
            targetStatus,
            httpStatus: dest?.status || null,
            returnStatus,
            reason: check.reason,
            selfLabels: own.slice(0, 10),
            selfLabelCount: own.length,
            returnLabels: check.labels.slice(0, 10),
            returnLabelCount: check.labels.length,
            matchingLabel:
              own.find((label) => check.labels.includes(label)) ?? null,
            sourceIncomplete: r.hreflangIncomplete,
            ...(only
              ? {
                  peerMatches: other?.has(key) === true,
                  selfPresent: self,
                  defaultPresent: labels.has('x-default'),
                  limited:
                    dest?.directivesIncomplete !== false ||
                    dest?.canonicalCount === undefined ||
                    !!dest?.canonicalInvalid ||
                    dest.canonicalCount > 1 ||
                    !!reverse?.hreflangIncomplete,
                  selfLabelsAll: own,
                  returnLabelsAll: check.labels,
                }
              : {}),
            codes,
          })
          for (const code of codes) {
            const f = finding(
              code,
              r.url,
              `${channel} hreflang "${language}" to ${target}. Target ${targetStatus}. Return ${returnStatus} (${check.reason}).`,
              advice[code] as string,
              [
                'hreflang-no-return',
                'hreflang-target-error',
                'hreflang-conflict',
                'hreflang-invalid-code',
                'hreflang-target-redirect',
                'hreflang-target-noindex',
                'hreflang-target-canonicalized',
              ].includes(code)
                ? 'error'
                : 'review',
            )
            findingBytes += Buffer.byteLength(JSON.stringify(f)) + 100
            if (findingBytes <= 500000) findings.push(f)
            else omitted++
          }
        }
      }
    }
  } finally {
    pageIndex.close()
    sitemap?.close()
  }
  if (legacyPages)
    reasons.push(
      `${legacyPages} legacy pages have no saved language evidence. Recrawl to include them.`,
    )
  if (count === undefined && meta.params.seedSitemaps)
    reasons.push('This older crawl did not retain sitemap alternates.')
  if (incompletePages || incompleteSitemapEntries)
    reasons.push(
      `Incomplete declarations on ${incompletePages} pages and ${incompleteSitemapEntries} sitemap entries. No missing return is inferred from an incomplete destination.`,
    )
  if (sitemap?.duplicates)
    reasons.push(
      `${sitemap.duplicates} repeated sitemap sources were excluded because the stored entries are ambiguous.`,
    )
  if (findingCounts['hreflang-target-unverified'])
    reasons.push(
      'Some sitemap destinations lacked a usable page response. Sitemap return evidence is independent.',
    )
  if (returnCounts.unknown)
    reasons.push(
      `${returnCounts.unknown} declarations lack conclusive return evidence. Read reason before assigning a fix.`,
    )
  if (returnCounts.unlabeled)
    reasons.push(
      'Some return URLs were observed without usable source self labels. Their market agreement remains unknown.',
    )
  if (!declarations)
    reasons.push(
      'No retained alternate declarations were available. Check crawl scope and collection limits.',
    )
  if (omitted)
    reasons.push(
      `${omitted} detailed findings omitted for size. All row codes are retained.`,
    )
  const result = report(
    'site.hreflang',
    {
      crawlId,
      start: meta.start,
      asOf: state.updatedAt,
      records,
      pagesFetched,
      pagesAnnotated,
      pagesWithHttpAlternates,
      legacyPages,
      incompletePages,
      sitemapUrlsAnnotated,
      incompleteSitemapEntries,
      duplicateSitemapUrls: sitemap?.duplicates ?? 0,
      sitemapCaptured: count !== undefined,
      targetsProbed: 0,
      declarations,
      returnCounts,
      targetCounts,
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
      'Offline crawl. A row is a distinct source URL, channel, normalized language and target. Counts include all declarations before filtering. Findings cover this batch only. Page-level warnings can affect multiple rows.',
      'Page sets combine up to 50 HTML and 50 HTTP Link alternates on HTTP 200 HTML. Sitemap returns require separate annotated entries. Only exact URLs count. Label lists show the first ten values. Matching uses every saved label. A matching label cannot confirm equivalent content, indexing or search performance.',
      ...(meta.params.seedSitemaps
        ? []
        : [
            'Sitemap seeding was disabled. This check covers page declarations only.',
          ]),
    ],
  )
  if (pagesFetched === legacyPages && !sitemapUrlsAnnotated)
    result.coverage.status = 'unavailable'
  return result
}
