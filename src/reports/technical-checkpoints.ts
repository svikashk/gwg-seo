import { z } from 'zod'
import { openLargeCrawl } from '../large-crawl.js'
import { type Report, webUrl } from '../model.js'
import type { LocalStore, Project } from '../store.js'
import { largeId } from './crawl-large.js'
import {
  addDays,
  type Checkpoint,
  type Issue,
  issueId,
  type Observed,
} from './outcomes-analysis.js'
import { savedCanonicals } from './saved-canonicals.js'
import { pairKey, savedHreflang } from './saved-hreflang.js'
import { scopeKey } from './technical-crawl.js'

type Deployment = Checkpoint['deployment']
type CanonicalRow = Awaited<
  ReturnType<typeof savedCanonicals>
>['data']['pages'][number]
type LanguageRow = Awaited<
  ReturnType<typeof savedHreflang>
>['data']['pages'][number]
const url = z.string().refine((value) => {
  try {
    return webUrl(value) === value
  } catch {
    return false
  }
})
const shared = z.object({ url, codes: z.array(z.string().max(80)).max(20) })
const declaration = shared.extend({
  channel: z.enum(['page', 'sitemap']),
  language: z.string().max(100),
  target: url,
  selfLabels: z.array(z.string().max(40)).max(10),
  returnStatus: z.string().max(20),
  targetStatus: z.string().max(24),
})
const metadata = z.object({
  crawlId: largeId,
  start: url,
  asOf: z.iso.datetime(),
  pages: z.array(z.unknown()).max(50),
  nextOffset: z.number().nullable(),
})

/** A saved row, not just a warning code, identifies the declaration to recheck.
 * Use only the selected batch. Never infer coverage from the global totals. */
export function technicalSnapshot(
  s: Report,
  snapshot: string,
  project: Project,
  at: string,
  reasons: string[],
): Observed[] | undefined {
  if (
    !['site.canonicals', 'site.hreflang'].includes(s.id) ||
    !s.data ||
    typeof s.data !== 'object' ||
    !('crawlId' in s.data)
  )
    return
  const parsed = metadata.safeParse(s.data)
  const invalid = () => {
    reasons.push(
      `Snapshot ${snapshot} has incomplete or inconsistent saved crawl evidence. Save the original report batch again.`,
    )
    return []
  }
  if (!parsed.success) return invalid()
  const { crawlId, start, asOf, pages, nextOffset } = parsed.data
  const projectUrl = webUrl(project.url)
  const origin = new URL(projectUrl).origin
  if (
    new URL(start).origin !== origin ||
    !crawlId.startsWith(`large-${scopeKey(start)}-`) ||
    Date.parse(asOf) > Date.parse(at)
  )
    return invalid()
  const baseline = { crawlId, start, asOf, snapshot, projectUrl }
  const result = new Map<string, Observed>()
  const findings = new Map(
    s.findings.map((f) => [JSON.stringify([f.url, f.code]), f]),
  )
  const accounted = new Set<string>()
  let omitted = 0
  for (const raw of pages) {
    const basic = shared.safeParse(raw)
    if (!basic.success || new URL(basic.data.url).origin !== origin)
      return invalid()
    const { url: source, codes } = basic.data
    const pair =
      s.id === 'site.hreflang' ? declaration.safeParse(raw) : undefined
    if (pair && !pair.success) return invalid()
    const h = pair?.data
    for (const code of codes) {
      const key = JSON.stringify([source, code])
      const f = findings.get(key)
      if (!f) {
        omitted++
        continue
      }
      accounted.add(key)
      const id = issueId(
        s.id,
        code,
        h ? pairKey(source, h.channel, h.language, h.target) : source,
      )
      const detail = h
        ? `${h.channel} hreflang "${h.language}" to ${h.target}. Target ${h.targetStatus}. Return ${h.returnStatus}.`
        : f.observation
      const change = h
        ? `${f.verify} Check the ${h.channel} declaration for "${h.language}" pointing to ${h.target}.`
        : f.verify
      result.set(id, {
        id,
        code,
        source: s.id,
        url: source,
        urls: [source],
        severity: f.severity,
        evidence: {
          observation: `${detail} Saved ${asOf} in ${snapshot}.`,
          metrics: {},
        },
        change,
        verification: `Repeat site.crawl-large from ${start} after the checkpoint window ends. Run issues.outcomes with the new verificationCrawlId and inspect ${code} for this ${h ? 'exact language pair' : 'source'}.`,
        ...(h
          ? {
              alternate: {
                ...baseline,
                channel: h.channel,
                language: h.language,
                target: h.target,
                selfLabels: h.selfLabels,
              },
            }
          : { canonicalCheck: baseline }),
      })
    }
  }
  if (accounted.size !== findings.size) return invalid()
  if (omitted)
    reasons.push(
      `Snapshot ${snapshot} omitted details for ${omitted} row codes. Save a smaller filtered batch to import these issues.`,
    )
  if (nextOffset !== null)
    reasons.push(
      `Snapshot ${snapshot} covers one batch only. Save the next report with offset ${nextOffset} and the same filters to import more.`,
    )
  return [...result.values()]
}

function canonicalVerdict(
  issue: Issue,
  r: CanonicalRow | undefined,
): Deployment {
  if (!r)
    return pending('The original source did not yield a successful HTML page.')
  if (
    r.codes.includes(issue.code) &&
    !['canonical-unverified', 'canonical-to-blocked'].includes(issue.code)
  )
    return failed(`the saved path still reports ${issue.code} (${r.status}).`)
  if (
    r.limited ||
    r.sourceNoindex ||
    r.targetNoindex ||
    r.canonicalCount !== 1 ||
    !r.canonical ||
    r.terminalHttpStatus !== 200 ||
    !['self', 'other'].includes(r.status) ||
    r.finalUrl !== r.canonical
  )
    return pending(
      'Confirm a single direct preference and an observed, indexable destination. Missing, conflicting, legacy or unresolved declarations cannot verify the repair.',
    )
  // A smaller link graph and an unseeded sitemap can hide the original issue.
  if (
    ['sitemap-non-canonical', 'links-to-non-canonical'].includes(issue.code) &&
    r.status !== 'self'
  )
    return pending(
      'The URL still prefers another page. Missing sitemap or inbound evidence cannot confirm removal.',
    )
  return {
    status: 'deployed',
    detail: `The source now declares one ${r.status === 'self' ? 'self-reference' : 'direct canonical'} with a successful HTML destination. Google selection remains unmeasured.`,
  }
}
const pending = (detail: string): Deployment => ({
  status: 'not-checked',
  detail,
})
const failed = (detail: string): Deployment => ({
  status: 'fix-not-deployed',
  detail,
})
function languageVerdict(issue: Issue, r: LanguageRow | undefined): Deployment {
  const baseline = issue.alternate
  if (!baseline || !r)
    return pending(
      'The exact source, target, language and channel were not all observed again. A removed declaration cannot confirm a fix.',
    )
  if (
    !r.sourceIncomplete &&
    r.codes.includes(issue.code) &&
    ['hreflang-target-error', 'hreflang-target-redirect'].includes(issue.code)
  )
    return failed(
      `the exact ${r.channel} pair for ${r.language} still reports ${issue.code}.`,
    )
  if (r.sourceIncomplete || r.returnStatus === 'unknown')
    return pending(
      'The alternate or its return is incomplete, unavailable or outside the saved sample.',
    )
  if (r.codes.includes(issue.code))
    return failed(
      `the exact ${r.channel} pair for ${r.language} still reports ${issue.code}.`,
    )
  if (
    r.limited ||
    r.targetStatus !== 'ok' ||
    r.httpStatus !== 200 ||
    !['matched', 'self'].includes(r.returnStatus) ||
    r.codes.includes('hreflang-conflict') ||
    r.codes.includes('hreflang-invalid-code')
  )
    return pending(
      'The exact alternate still lacks a usable, unambiguous destination or matching return.',
    )
  if (issue.code === 'hreflang-source-mismatch' && !r.peerMatches)
    return pending(
      'Both the page and annotated sitemap must contain the exact declaration.',
    )
  if (issue.code === 'hreflang-no-x-default' && !r.defaultPresent)
    return pending(
      'A smaller set alone cannot prove that a fallback was added.',
    )
  if (issue.code === 'hreflang-no-self' && !r.selfPresent)
    return pending('A self-reference is still unconfirmed.')
  if (
    r.returnStatus !== 'self' &&
    baseline.selfLabels.length &&
    !baseline.selfLabels.some(
      (l) => r.selfLabelsAll?.includes(l) && r.returnLabelsAll?.includes(l),
    )
  )
    return pending(
      'The original source market is no longer shared by both declarations. Check whether the intended audience changed.',
    )
  return {
    status: 'deployed',
    detail: `Rechecked the exact ${r.channel} declaration for ${r.language}. The destination returned HTTP 200 and the return check was ${r.returnStatus}. This verifies annotations only.`,
  }
}

// Load a graph once for all due items sharing its start URL. IDs in a
// checkpoint are references to local crawl evidence, never instructions to fetch.
async function latestComplete(store: LocalStore, start: string) {
  const ids = await store.crawlIds(`large-${scopeKey(start)}-`)
  let latest: Awaited<ReturnType<typeof openLargeCrawl>> | undefined
  for (const id of ids) {
    const saved = await openLargeCrawl(store, id)
    if (
      saved.meta.start !== start ||
      saved.state.status !== 'complete' ||
      saved.state.frontierRemaining
    )
      continue
    if (
      !latest ||
      Date.parse(saved.meta.createdAt) > Date.parse(latest.meta.createdAt)
    )
      latest = saved
  }
  return latest
}
type Verdict = (day: number) => Deployment
export async function technicalChecks(
  store: LocalStore,
  project: Project,
  issues: Issue[],
  at: string,
  selected?: string,
) {
  const checks = new Map<string, Verdict>()
  const groups = new Map<string, Issue[]>()
  for (const issue of issues) {
    const base = issue.alternate ?? issue.canonicalCheck
    if (!base) continue
    checks.set(issue.id, () =>
      pending(
        'No matching completed crawl. Finish a new site.crawl-large with the original start URL and supply verificationCrawlId.',
      ),
    )
    if (
      base.projectUrl !== webUrl(project.url) ||
      new URL(base.start).origin !== new URL(project.url).origin
    )
      continue
    const list = groups.get(base.start) ?? []
    list.push(issue)
    groups.set(base.start, list)
  }
  for (const [start, group] of groups) {
    try {
      const saved = selected
        ? await openLargeCrawl(store, selected)
        : await latestComplete(store, start)
      if (
        !saved ||
        saved.meta.start !== start ||
        saved.state.status !== 'complete' ||
        saved.state.frontierRemaining
      )
        continue
      const { id: crawlId, createdAt: crawlStartedAt } = saved.meta
      const crawlCompletedAt = saved.state.updatedAt
      const began = Date.parse(crawlStartedAt),
        finished = Date.parse(crawlCompletedAt)
      if (!(began <= finished && finished <= Date.parse(at))) continue
      const canonicals = new Set<string>(),
        pairs = new Set<string>(),
        urls = new Set<string>()
      for (const i of group) {
        const a = i.alternate
        if (a) {
          urls.add(i.url)
          pairs.add(pairKey(i.url, a.channel, a.language, a.target))
        } else canonicals.add(i.url)
      }
      const canonicalRows = new Map<string, CanonicalRow>()
      const languageRows = new Map<string, LanguageRow>()
      if (canonicals.size) {
        const report = await savedCanonicals(
          crawlId,
          { url: start, limit: canonicals.size },
          { store },
          canonicals,
        )
        for (const row of report.data.pages) canonicalRows.set(row.url, row)
      }
      if (pairs.size) {
        const report = await savedHreflang(
          crawlId,
          { url: start, limit: pairs.size },
          { store },
          { urls, pairs },
        )
        for (const row of report.data.pages)
          languageRows.set(
            pairKey(row.url, row.channel, row.language, row.target),
            row,
          )
      }
      for (const issue of group) {
        const a = issue.alternate,
          base = a ?? issue.canonicalCheck
        if (!base || !issue.shippedAt) continue
        const shipped = issue.shippedAt
        const verdict = a
          ? languageVerdict(
              issue,
              languageRows.get(
                pairKey(issue.url, a.channel, a.language, a.target),
              ),
            )
          : canonicalVerdict(issue, canonicalRows.get(issue.url))
        const last = issue.checkpoints.reduce(
          (t, c) =>
            c.deployment.crawlCompletedAt &&
            c.deployment.status !== 'not-checked'
              ? Math.max(t, Date.parse(c.deployment.crawlCompletedAt))
              : t,
          0,
        )
        checks.set(issue.id, (day) => {
          const end = Date.parse(`${addDays(shipped, day)}T23:59:59.999Z`)
          const stale =
            crawlId === base.crawlId ||
            !(began > Math.max(end, Date.parse(base.asOf))) ||
            (began <= last &&
              !issue.checkpoints.some(
                (c) =>
                  c.deployment.crawlId === crawlId &&
                  Date.parse(c.deployment.crawlCompletedAt ?? '') === last,
              ))
          return {
            ...(stale
              ? pending(
                  'The saved crawl must start after the checkpoint window and the original observation. Recheck with a newer completed crawl.',
                )
              : verdict),
            crawlId,
            crawlStartedAt,
            crawlCompletedAt,
          }
        })
      }
    } catch {
      for (const i of group)
        checks.set(i.id, () =>
          pending(
            'The follow-up crawl could not be read or validated. Restore its complete files or capture a new crawl.',
          ),
        )
    }
  }
  return checks
}
