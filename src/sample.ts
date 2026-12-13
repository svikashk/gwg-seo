import { createHash } from 'node:crypto'
import type { Report } from './model.js'
export type AuditData = {
  url: string
  score: number
  checks: {
    id: string
    status: string
    evidence: string
    max?: number
    affectedUrls?: string[]
  }[]
  pages: {
    url: string
    status: number
    truncated?: string[]
    images?: number
    schemaBlocks?: number
    indexable?: boolean | null
    titleLength?: number
  }[]
  failures?: { url: string; code: string }[]
  sample?: {
    attempted: number
    returned: number
    usable: number
    failures: number
    truncated: number
  }
}

// Keep a local digest of which URLs and weighted checks contributed to
// the score. Neither matching sample sizes nor equal denominators suffice.
export function auditSampleKey(a: AuditData) {
  if (
    !a.sample ||
    a.sample.failures ||
    a.sample.truncated ||
    !Array.isArray(a.pages) ||
    !a.pages.length ||
    !Array.isArray(a.checks) ||
    !a.checks.length ||
    a.pages.some((p) => !p?.url || p.status !== 200 || p.truncated?.length) ||
    a.failures?.length ||
    a.sample.attempted !== a.pages.length ||
    !a.checks.some((c) => c?.status && c.status !== 'skip') ||
    a.sample.returned !== a.pages.length ||
    a.sample.usable !== a.pages.length ||
    a.checks.some(
      (c) =>
        !c?.id ||
        !['pass', 'warn', 'fail', 'skip'].includes(c.status) ||
        !Number.isFinite(c.max),
    )
  )
    return undefined
  return createHash('sha256')
    .update(
      JSON.stringify([
        a.pages.map((p) => p.url).sort(),
        a.checks
          .filter((c) => c.status !== 'skip')
          .map((c) => [c.id, c.max])
          .sort(),
      ]),
    )
    .digest('hex')
}

type ScopeRecord = Record<string, unknown>
const asObject = (v: unknown): ScopeRecord =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as ScopeRecord) : {}
export function targetScope(r: Report) {
  const d = asObject(r.data)
  const targets = [
    'start',
    'url',
    'site',
    'property',
    'project',
    'host',
    'domain',
  ].map((k) => {
    const v = k === 'project' ? (asObject(d[k]).name ?? d[k]) : d[k]
    return typeof v === 'string' && v.trim() ? v : null
  })
  const filter = asObject(d.audienceFilter)
  if (!targets.some(Boolean)) return undefined
  return JSON.stringify([
    ...targets,
    d.eventName ?? null,
    d.searchType ?? null,
    filter.mode
      ? [filter.mode, filter.basis ?? 'legacy-with-clicks']
      : (d.audience ?? null),
    r.id === 'search.branded-split' ? (d.method ?? null) : null,
    r.id === 'search.agent-queries'
      ? [
          asObject(d.thresholds).agentThreshold ?? null,
          asObject(d.thresholds).humanThreshold ?? null,
        ]
      : null,
  ])
}
function sampleKey(r: Report) {
  const d = asObject(r.data)
  if (r.id === 'site.seo-audit') return auditSampleKey(d as AuditData)
  const inspection = r.id === 'index.inspect'
  const entries = inspection ? d.results : d.pages
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    !Array.isArray(d.failures) ||
    d.failures.length
  )
    return undefined
  const urls: string[] = []
  for (const item of entries) {
    const row = asObject(item)
    if (typeof row.url !== 'string' || !row.url) return undefined
    if (inspection) {
      if (!['PASS', 'FAIL', 'NEUTRAL'].includes(String(row.verdict)))
        return undefined
    } else if (Array.isArray(row.truncated) && row.truncated.length)
      return undefined
    urls.push(row.url)
  }
  return JSON.stringify([
    urls.sort(),
    asObject(d.limits).maxPages,
    asObject(d.limits).maxDepth,
  ])
}
export function compareSample(before: Report, after: Report) {
  if (!['site.crawl', 'site.seo-audit', 'index.inspect'].includes(before.id))
    return { status: 'not-checked' as const }
  const first = sampleKey(before),
    last = sampleKey(after)
  if (!first || !last)
    return {
      status: 'unknown' as const,
      reason:
        'Missing URL or check evidence, failed reads or incomplete pages. Inspect both snapshots before claiming a regression or a fix.',
    }
  if (first !== last)
    return {
      status: 'changed' as const,
      reason:
        'The inspected URLs, crawl settings or weighted checks changed. Rerun on a matched sample.',
    }
  return { status: 'matched' as const }
}
