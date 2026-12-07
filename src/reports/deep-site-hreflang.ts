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
import type { RunContext } from './shared.js'
import { Prober } from './technical-links.js'

const languageNames = new Intl.DisplayNames('en', {
  type: 'language',
  fallback: 'none',
})
const regionNames = new Intl.DisplayNames('en', {
  type: 'region',
  fallback: 'none',
})
const scriptNames = new Intl.DisplayNames('en', {
  type: 'script',
  fallback: 'none',
})

/**
 * Check an hreflang value: x-default, or an ISO 639-1 language with optional
 * ISO 15924 script and ISO 3166-1 alpha-2 region. Returns a problem or ''.
 */
export function hreflangProblem(value: string): string {
  const v = value.trim()
  if (v.toLowerCase() === 'x-default') return ''
  const m =
    /^([a-zA-Z]{2,3})(?:-([a-zA-Z]{4}))?(?:-([a-zA-Z]{2}|\d{3}))?$/.exec(v)
  if (!m) return `"${v}" is not language[-Script][-REGION]`
  const [, lang = '', script, region] = m
  if (lang.length !== 2 || !languageNames.of(lang.toLowerCase()))
    return `"${lang}" is not an ISO 639-1 language code`
  if (script && !scriptNames.of(script)) return `"${script}" is not a script`
  if (region) {
    if (/^\d{3}$/.test(region))
      return `"${region}" is a UN M.49 area; hreflang needs an ISO 3166-1 alpha-2 region`
    if (region.toUpperCase() === 'UK') return '"UK" should be "GB"'
    if (region.toUpperCase() === 'EU')
      return '"EU" is not a country; use specific regions'
    if (!regionNames.of(region.toUpperCase()))
      return `"${region}" is not an ISO 3166-1 region`
  }
  return ''
}

const norm = (v: string) => v.trim().toLowerCase()

export async function hreflangReport(
  input: AcquireInput & { sitemap?: string; maxTargets?: number },
  ctx: RunContext,
) {
  const acquired = await acquire(input, ctx, {})
  const { pages, reasons } = acquired
  const byUrl = aliases(pages)
  const findings: Finding[] = []
  const sitemapAlternates = new Map<string, Map<string, string>>()
  if (input.url) {
    const sm = await readSitemaps(
      acquired.session,
      acquired.start || input.url,
      reasons,
      input.sitemap,
    )
    for (const e of sm.entries)
      if (e.alternates.length)
        sitemapAlternates.set(
          e.loc,
          new Map(e.alternates.map((a) => [norm(a.hreflang), a.href])),
        )
  }
  const annotated = pages.filter((p) => p.hreflang.length)
  const targets = new Set<string>()
  for (const p of annotated) for (const h of p.hreflang) targets.add(h.url)
  for (const alts of sitemapAlternates.values())
    for (const href of alts.values()) targets.add(href)
  const external = [...targets].filter((t) => !byUrl.has(t)).sort()
  const maxTargets = input.maxTargets ?? 100
  if (external.length > maxTargets)
    reasons.push(
      `Probed ${maxTargets} of ${external.length} uncrawled hreflang targets.`,
    )
  const prober = new Prober(ctx.network ?? {})
  const probes = new Map(
    (await prober.all(external.slice(0, maxTargets))).map((p) => [p.target, p]),
  )
  const pageRows = []
  for (const p of annotated) {
    const set = new Map<string, string>()
    for (const h of p.hreflang) {
      const code = norm(h.language)
      const problem = hreflangProblem(h.language)
      if (problem)
        findings.push(
          finding(
            'hreflang-invalid-code',
            p.url,
            `hreflang ${problem}.`,
            'Use ISO 639-1 language and optional ISO 3166-1 alpha-2 region codes.',
            'error',
          ),
        )
      const prior = set.get(code)
      if (prior && prior !== h.url)
        findings.push(
          finding(
            'hreflang-conflict',
            p.url,
            `hreflang "${h.language}" points to both ${prior} and ${h.url}.`,
            'Keep exactly one URL per language-region value.',
            'error',
          ),
        )
      set.set(code, h.url)
    }
    const values = [...set.values()]
    if (!values.some((u) => u === p.url || byUrl.get(u) === p))
      findings.push(
        finding(
          'hreflang-no-self',
          p.url,
          'The hreflang set does not include this page itself.',
          'Add a self-referencing hreflang entry for the page language.',
        ),
      )
    if (set.size >= 2 && !set.has('x-default'))
      findings.push(
        finding(
          'hreflang-no-x-default',
          p.url,
          `${set.size} alternates declared without x-default.`,
          'Decide whether a fallback page (x-default) should serve unmatched languages.',
        ),
      )
    for (const [code, target] of set) {
      if (target === p.url) continue
      const crawled = byUrl.get(target)
      if (crawled) {
        if (crawled.url !== target)
          findings.push(
            finding(
              'hreflang-target-redirect',
              p.url,
              `hreflang ${code} target ${target} redirects to ${crawled.url}.`,
              'Point hreflang at the final URL.',
              'error',
            ),
          )
        if (isNoindex(crawled))
          findings.push(
            finding(
              'hreflang-target-noindex',
              p.url,
              `hreflang ${code} target ${target} is noindex.`,
              'Alternates must be indexable; fix the directive or the annotation.',
              'error',
            ),
          )
        const canonical = crawled.canonicals[0]
        if (canonical && canonical !== crawled.url)
          findings.push(
            finding(
              'hreflang-target-canonicalized',
              p.url,
              `hreflang ${code} target ${target} declares canonical ${canonical}.`,
              'Annotate the canonical URL, or make the target self-canonical.',
              'error',
            ),
          )
        const back = crawled.hreflang.some(
          (h) => h.url === p.url || byUrl.get(h.url) === p,
        )
        if (!back)
          findings.push(
            finding(
              'hreflang-no-return',
              p.url,
              `${target} (${code}) does not link back with hreflang.`,
              'Every alternate must list every other alternate, including this page.',
              'error',
            ),
          )
      } else {
        const probe = probes.get(target)
        if (!probe) continue
        if (probe.outcome === 'redirect')
          findings.push(
            finding(
              'hreflang-target-redirect',
              p.url,
              `hreflang ${code} target ${target} returned HTTP ${probe.status}.`,
              'Point hreflang at the final URL.',
              'error',
            ),
          )
        else if (probe.outcome === 'broken' || probe.outcome === 'error')
          findings.push(
            finding(
              'hreflang-target-error',
              p.url,
              `hreflang ${code} target ${target} returned HTTP ${probe.status}.`,
              'Fix or remove the alternate.',
              'error',
            ),
          )
      }
    }
    const fromSitemap = sitemapAlternates.get(p.url)
    if (fromSitemap) {
      const a = [...set].map(([k, v]) => `${k}=${v}`).sort()
      const b = [...fromSitemap].map(([k, v]) => `${k}=${v}`).sort()
      if (a.join('|') !== b.join('|'))
        findings.push(
          finding(
            'hreflang-source-mismatch',
            p.url,
            'hreflang in the HTML and in the sitemap differ.',
            'Declare alternates in one place, or keep both sources identical.',
          ),
        )
    }
    pageRows.push({
      url: p.url,
      alternates: [...set]
        .map(([language, url]) => ({ language, url }))
        .sort((x, y) => x.language.localeCompare(y.language)),
    })
  }
  for (const [loc, alts] of sitemapAlternates)
    for (const [code] of alts) {
      const problem = hreflangProblem(code)
      if (problem)
        findings.push(
          finding(
            'hreflang-invalid-code',
            loc,
            `Sitemap hreflang ${problem}.`,
            'Use ISO 639-1 language and optional ISO 3166-1 alpha-2 region codes.',
            'error',
          ),
        )
    }
  if (!annotated.length && !sitemapAlternates.size)
    reasons.push(
      'No hreflang annotations were found on fetched pages or sitemaps.',
    )
  reasons.push(
    'Return links are only checked between fetched pages; probed external targets are checked for status only.',
  )
  const unique = [
    ...new Map(
      findings.map((f) => [`${f.code}|${f.url}|${f.observation}`, f]),
    ).values(),
  ]
  const result = report(
    'site.hreflang',
    {
      start: acquired.start,
      pagesFetched: pages.length,
      pagesAnnotated: annotated.length,
      sitemapUrlsAnnotated: sitemapAlternates.size,
      targetsProbed: probes.size,
      pages: pageRows.slice(0, 300),
      failures: acquired.failures.slice(0, 100),
    },
    reasons,
    sortFindings(unique).slice(0, 1000),
  )
  if (!pages.length) result.coverage.status = 'unavailable'
  return result
}
