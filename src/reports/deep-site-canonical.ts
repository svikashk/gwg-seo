import { type Finding, report } from '../model.js'
import {
  type AcquireInput,
  acquire,
  aliases,
  finding,
  isNoindex,
  readSitemaps,
  sortFindings,
} from './deep-site-lib.js'
import { type SavedOptions, savedCanonicals } from './saved-canonicals.js'
import type { RunContext } from './shared.js'
import { Prober } from './technical-links.js'

const slashless = (u: string) => {
  const x = new URL(u)
  x.pathname = x.pathname.replace(/\/+$/, '') || '/'
  return x.href
}

export async function canonicalReport(
  input: AcquireInput & SavedOptions & { maxTargets?: number },
  ctx: RunContext,
) {
  if (input.crawlId) return savedCanonicals(input.crawlId, input, ctx)
  const acquired = await acquire(input, ctx, {})
  const { pages, reasons } = acquired
  const byUrl = aliases(pages)
  const findings: Finding[] = []
  const canonicalOf = new Map<string, string>()
  for (const p of pages) {
    const c = p.canonicals[0]
    if (c && (p.canonicalElements ?? p.canonicals.length) === 1)
      canonicalOf.set(p.url, c)
  }
  // Probe canonical targets that were not crawled.
  const uncrawled = [...new Set(canonicalOf.values())]
    .filter((c) => !byUrl.has(c))
    .sort()
  const maxTargets = input.maxTargets ?? 100
  if (uncrawled.length > maxTargets)
    reasons.push(
      `Probed ${maxTargets} of ${uncrawled.length} uncrawled canonical targets.`,
    )
  const prober = new Prober(ctx.network ?? {})
  const probes = new Map(
    (await prober.all(uncrawled.slice(0, maxTargets))).map((p) => [
      p.target,
      p,
    ]),
  )
  const rows = []
  for (const p of pages) {
    const c = canonicalOf.get(p.url)
    if (!c) {
      const count = p.canonicalElements ?? p.canonicals.length
      if (count)
        findings.push(
          finding(
            count > 1 ? 'multiple-canonicals' : 'canonical-invalid',
            p.url,
            count > 1
              ? 'Several HTML canonical declarations.'
              : 'Could not resolve the HTML canonical.',
            'Check the HTML and publish one usable preferred URL.',
          ),
        )
      rows.push({
        url: p.url,
        canonical: '',
        status: count > 1 ? 'multiple' : count ? 'invalid' : 'none',
      })
      continue
    }
    let status = c === p.url ? 'self' : 'other'
    const page = new URL(p.url),
      target = new URL(c)
    if (page.protocol !== target.protocol && page.host === target.host)
      findings.push(
        finding(
          'canonical-protocol-mismatch',
          p.url,
          `Canonical uses ${target.protocol.slice(0, -1)} but the page is served over ${page.protocol.slice(0, -1)}.`,
          'Use the protocol the site actually serves (normally https).',
          'error',
        ),
      )
    else if (page.host !== target.host)
      findings.push(
        finding(
          'canonical-cross-host',
          p.url,
          `Canonical points to another host: ${target.host}.`,
          'Confirm cross-host consolidation is intended (www vs non-www mistakes are common).',
        ),
      )
    else if (c !== p.url && slashless(c) === slashless(p.url))
      findings.push(
        finding(
          'canonical-slash-mismatch',
          p.url,
          `Canonical differs only by a trailing slash: ${c}.`,
          'Pick one URL form, redirect the other, and link to the canonical form.',
        ),
      )
    const crawled = byUrl.get(c)
    if (crawled) {
      if (crawled.url !== c) {
        status = 'redirects'
        findings.push(
          finding(
            'canonical-to-redirect',
            p.url,
            `Canonical ${c} redirects to ${crawled.url}.`,
            'Point the canonical at the final URL.',
            'error',
          ),
        )
      }
      if (crawled.status >= 400) {
        status = 'error'
        findings.push(
          finding(
            'canonical-to-error',
            p.url,
            `Canonical target returned HTTP ${crawled.status}.`,
            'Point the canonical at a live, indexable URL.',
            'error',
          ),
        )
      }
      if (isNoindex(crawled))
        findings.push(
          finding(
            'canonical-to-noindex',
            p.url,
            `Canonical target ${crawled.url} is noindex.`,
            'Conflicting signals: make the target indexable or change the canonical.',
            'error',
          ),
        )
      const next = canonicalOf.get(crawled.url)
      if (crawled.url !== p.url && next && next !== crawled.url) {
        // Follow the chain to detect a loop.
        const seen = [p.url, crawled.url]
        const visited = new Set(seen)
        let cur: string | undefined = next
        let loop = false
        while (cur) {
          const at: string = byUrl.get(cur)?.url ?? cur
          if (visited.has(at)) {
            loop = true
            break
          }
          visited.add(at)
          if (seen.length < 10) seen.push(at)
          const n = canonicalOf.get(at)
          cur = n && n !== at ? n : undefined
        }
        status = loop ? 'loop' : 'chain'
        findings.push(
          finding(
            loop ? 'canonical-loop' : 'canonical-chain',
            p.url,
            `${loop ? 'Canonical loop' : 'Canonical chain'}: ${seen.join(' -> ')}${visited.size > seen.length ? ' (first 10 URLs shown)' : ''}.`,
            'Point every page directly at the final canonical URL.',
            'error',
          ),
        )
      }
    } else {
      const probe = probes.get(c)
      if (probe) {
        if (probe.outcome === 'redirect') {
          status = 'redirects'
          findings.push(
            finding(
              'canonical-to-redirect',
              p.url,
              `Canonical ${c} returned HTTP ${probe.status}${probe.location ? ` to ${probe.location}` : ''}.`,
              'Point the canonical at the final URL.',
              'error',
            ),
          )
        } else if (probe.outcome === 'broken' || probe.outcome === 'error') {
          status = 'error'
          findings.push(
            finding(
              'canonical-to-error',
              p.url,
              `Canonical target returned HTTP ${probe.status}.`,
              'Point the canonical at a live, indexable URL.',
              'error',
            ),
          )
        } else if (probe.reason === 'robots-disallowed') {
          status = 'blocked'
          findings.push(
            finding(
              'canonical-to-blocked',
              p.url,
              `Canonical target ${c} is disallowed for GWG-SEO by robots.txt.`,
              'Check rules for the intended search crawler separately. This probe cannot verify its access.',
              'review',
            ),
          )
        }
      }
    }
    rows.push({ url: p.url, canonical: c, status })
  }
  // Sitemap URLs should be canonical.
  if (input.url) {
    const sm = await readSitemaps(acquired.session, acquired.start, reasons)
    for (const e of sm.entries) {
      const p = byUrl.get(e.loc)
      if (!p) continue
      const c = canonicalOf.get(p.url)
      if (p.url !== e.loc)
        findings.push(
          finding(
            'sitemap-redirected-url',
            e.loc,
            `Sitemap lists a URL that redirects to ${p.url}.`,
            'List final URLs in the sitemap.',
          ),
        )
      else if (c && c !== p.url)
        findings.push(
          finding(
            'sitemap-non-canonical',
            e.loc,
            `Sitemap lists a URL whose canonical is ${c}.`,
            'List only canonical URLs in sitemaps.',
          ),
        )
    }
  }
  // Internal links that point at non-canonical URLs.
  const inbound = new Map<string, number>()
  for (const p of pages)
    for (const l of p.links) {
      const target = byUrl.get(l.url)
      if (!target) continue
      const c = canonicalOf.get(target.url)
      if (l.url !== target.url || (c && c !== target.url))
        inbound.set(l.url, (inbound.get(l.url) ?? 0) + 1)
    }
  for (const [url, count] of [...inbound]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 200)) {
    const target = byUrl.get(url)
    findings.push(
      finding(
        'links-to-non-canonical',
        url,
        `${count} internal links point here, but the preferred URL is ${canonicalOf.get(target?.url ?? '') ?? target?.url}.`,
        'Update internal links to the canonical URL.',
      ),
    )
  }
  reasons.push(
    'Canonical checks cover fetched pages; uncrawled targets were probed for status only.',
  )
  const counts: Record<string, number> = {}
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1
  const result = report(
    'site.canonicals',
    {
      start: acquired.start,
      pagesFetched: pages.length,
      counts,
      pages: rows.sort((a, b) => a.url.localeCompare(b.url)).slice(0, 500),
      failures: acquired.failures.slice(0, 100),
    },
    reasons,
    sortFindings(findings).slice(0, 1000),
  )
  if (!pages.length) result.coverage.status = 'unavailable'
  return result
}
