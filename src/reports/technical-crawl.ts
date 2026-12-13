import { createHash, randomUUID } from 'node:crypto'
import type { Page } from '../html.js'
import { type Finding, GwgError, type Report } from '../model.js'
import { googleNoindex } from '../robots-directives.js'
import { LocalStore } from '../store.js'
import type { RunContext } from './shared.js'

/** Compact, comparable record of one crawled page. */
export type CrawlPage = {
  url: string
  status: number
  title: string
  description: string
  canonical: string
  indexable: boolean
  h1: number
  words: number
  redirectedFrom: string
}
export type CrawlRecord = {
  kind: 'gwg-crawl'
  version: 1
  start: string
  generatedAt: string
  coverage: Report['coverage']
  pages: CrawlPage[]
  failures: { url: string; code: string }[]
  findings: {
    code: string
    severity: Finding['severity']
    url: string
    observation: string
  }[]
}

export function compactPage(p: Page): CrawlPage {
  return {
    url: p.url,
    status: p.status,
    title: p.title.slice(0, 300),
    description: p.description.slice(0, 300),
    canonical: p.canonicals[0] ?? '',
    indexable: !googleNoindex(p.robots),
    h1: p.headings.length,
    words: p.wordCount,
    redirectedFrom: p.redirects[0]?.url ?? '',
  }
}

type CrawlData = {
  start: string
  pages: Page[]
  failures: { url: string; code: string }[]
}
export function crawlRecord(crawl: Report): CrawlRecord {
  const data = crawl.data as CrawlData
  return {
    kind: 'gwg-crawl',
    version: 1,
    start: data.start,
    generatedAt: crawl.generatedAt,
    coverage: crawl.coverage,
    pages: data.pages
      .map(compactPage)
      .sort((a, b) => a.url.localeCompare(b.url)),
    failures: data.failures
      .map((f) => ({ url: f.url, code: f.code }))
      .sort((a, b) => a.url.localeCompare(b.url)),
    findings: crawl.findings
      .map((f) => ({
        code: f.code,
        severity: f.severity,
        url: f.url,
        observation: f.observation.slice(0, 200),
      }))
      .sort((a, b) => `${a.code} ${a.url}`.localeCompare(`${b.code} ${b.url}`)),
  }
}

export const scopeKey = (value: string) =>
  createHash('sha256').update(value).digest('hex').slice(0, 12)

export const storeOf = (ctx: RunContext) => ctx.store ?? new LocalStore()

/** Saved records are named <prefix>-<scope hash>-<epoch ms>-<random>. */
export async function saveRecord(
  ctx: RunContext,
  prefix: 'crawl' | 'index',
  scope: string,
  value: unknown,
  previousId?: string,
) {
  // Two local runs can finish in one millisecond. Keep the new observation
  // ahead of the snapshot used for that run regardless of the UUID suffix.
  const time = previousId
    ? Math.max(Date.now(), stamp(previousId) + 1)
    : Date.now()
  const id = `${prefix}-${scopeKey(scope)}-${time}-${randomUUID().slice(0, 6)}`
  await storeOf(ctx).write(id, value)
  return id
}
/** Saved ids for a scope, newest first. */
export async function recordIds(
  ctx: RunContext,
  prefix: 'crawl' | 'index',
  scope: string,
) {
  const ids = await storeOf(ctx).ids(`${prefix}-${scopeKey(scope)}-`)
  return ids.sort((a, b) => stamp(b) - stamp(a) || b.localeCompare(a))
}
const stamp = (id: string) => Number(id.split('-')[2] ?? 0)

export async function loadCrawl(ctx: RunContext, id: string) {
  if (!/^crawl-[a-f0-9]{12}-\d+-[a-z0-9]+$/.test(id))
    throw new GwgError(
      'SNAPSHOT_ID',
      'Provide a saved crawl ID from site.crawl-list.',
    )
  const value = await storeOf(ctx).read<CrawlRecord>(id)
  if (value?.kind !== 'gwg-crawl' || !Array.isArray(value.pages))
    throw new GwgError(
      'SNAPSHOT_MISSING',
      'Saved crawl was not found or has an unsupported format.',
    )
  return value
}

export function diffCrawls(before: CrawlRecord, after: CrawlRecord) {
  const old = new Map(before.pages.map((p) => [p.url, p])),
    next = new Map(after.pages.map((p) => [p.url, p]))
  const added = after.pages.filter((p) => !old.has(p.url)).map((p) => p.url)
  const removed = before.pages.filter((p) => !next.has(p.url)).map((p) => p.url)
  const failedAfter = new Map(after.failures.map((f) => [f.url, f.code]))
  const failedBefore = new Map(before.failures.map((f) => [f.url, f.code]))
  const absent = removed.map((url) => ({
    url,
    reason: failedAfter.has(url) ? 'fetch-failed' : 'not-in-sample',
    code: failedAfter.get(url) ?? null,
  }))
  const recovered = added
    .filter((u) => failedBefore.has(u))
    .map((url) => ({ url, previousFailure: failedBefore.get(url) }))
  const changes: {
    url: string
    field: 'status' | 'title' | 'canonical' | 'indexable' | 'description'
    before: string | number | boolean
    after: string | number | boolean
  }[] = []
  for (const p of after.pages) {
    const q = old.get(p.url)
    if (!q) continue
    for (const field of [
      'status',
      'indexable',
      'canonical',
      'title',
      'description',
    ] as const)
      if (q[field] !== p[field])
        changes.push({ url: p.url, field, before: q[field], after: p[field] })
  }
  const key = (f: CrawlRecord['findings'][number]) => `${f.code}\u0000${f.url}`
  const oldF = new Set(before.findings.map(key)),
    newF = new Set(after.findings.map(key))
  return {
    before: { generatedAt: before.generatedAt, pages: before.pages.length },
    after: { generatedAt: after.generatedAt, pages: after.pages.length },
    addedPages: added,
    removedPages: removed,
    absent,
    recovered,
    changes,
    newFindings: after.findings.filter((f) => !oldF.has(key(f))),
    absentFindings: before.findings.filter((f) => !newF.has(key(f))),
    note: 'A removed page or absent finding can mean the crawl did not reach it. Compare coverage before concluding anything was fixed or deleted.',
  }
}

export function diffFindings(
  diff: Pick<ReturnType<typeof diffCrawls>, 'changes'>,
): Finding[] {
  const out: Finding[] = []
  for (const c of diff.changes) {
    if (c.field === 'status' && Number(c.after) >= 400)
      out.push({
        code: 'status-regressed',
        severity: 'error',
        url: c.url,
        observation: `HTTP status changed from ${c.before} to ${c.after}.`,
        verify:
          'Request the URL directly and check deploy, CDN, and server logs.',
      })
    if (c.field === 'indexable' && c.after === false)
      out.push({
        code: 'noindex-added',
        severity: 'error',
        url: c.url,
        observation: 'Page became noindex since the previous crawl.',
        verify:
          'Confirm the directive is intended; check templates and X-Robots-Tag headers.',
      })
    if (c.field === 'canonical')
      out.push({
        code: 'canonical-changed',
        severity: 'review',
        url: c.url,
        observation: `Canonical changed from "${c.before}" to "${c.after}".`,
        verify: 'Confirm the new canonical target is intended and returns 200.',
      })
  }
  return out
}
