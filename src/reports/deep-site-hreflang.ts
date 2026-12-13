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
import { classify, Prober } from './technical-links.js'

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
  if (input.url || input.sitemap) {
    const sm = await readSitemaps(
      acquired.session,
      acquired.start,
      reasons,
      input.sitemap,
    )
    for (const e of sm.entries) {
      if (!e.alternates.length) continue
      const alts = sitemapAlternates.get(e.loc) ?? new Map<string, string>()
      for (const item of e.alternates) {
        const code = norm(item.hreflang)
        const prior = alts.get(code)
        if (prior && prior !== item.href)
          findings.push(
            finding(
              'hreflang-conflict',
              e.loc,
              `Sitemap hreflang "${code}" points to both ${prior} and ${item.href}.`,
              'Keep one target per language-region value.',
              'error',
            ),
          )
        alts.set(code, item.href)
      }
      sitemapAlternates.set(e.loc, alts)
    }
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
  const unverified = new Set<string>()
  const checkTarget = (source: string, code: string, target: string) => {
    const crawled = byUrl.get(target)
    const probe = probes.get(target)
    const outcome = crawled ? classify(crawled.status) : probe?.outcome
    const status = crawled?.status ?? probe?.status
    if (crawled && crawled.url !== target)
      findings.push(
        finding(
          'hreflang-target-redirect',
          source,
          `hreflang ${code} target ${target} redirects to ${crawled.url}.`,
          'Point hreflang at the final URL.',
          'error',
        ),
      )
    if (!outcome || outcome === 'blocked' || outcome === 'unverified') {
      unverified.add(target)
      return
    }
    if (outcome === 'redirect')
      findings.push(
        finding(
          'hreflang-target-redirect',
          source,
          `hreflang ${code} target ${target} returned HTTP ${status}.`,
          'Point hreflang at the final URL.',
          'error',
        ),
      )
    else if (outcome === 'broken' || outcome === 'error')
      findings.push(
        finding(
          'hreflang-target-error',
          source,
          `hreflang ${code} target ${target} returned HTTP ${status}.`,
          'Confirm the status, then fix or remove the alternate.',
          'error',
        ),
      )
    if (!crawled || outcome !== 'ok') return
    if (isNoindex(crawled))
      findings.push(
        finding(
          'hreflang-target-noindex',
          source,
          `hreflang ${code} target ${target} is noindex.`,
          'Alternates must be indexable. Fix the directive or the annotation.',
          'error',
        ),
      )
    const canonical = crawled.canonicals[0]
    if (canonical && canonical !== crawled.url)
      findings.push(
        finding(
          'hreflang-target-canonicalized',
          source,
          `hreflang ${code} target ${target} declares canonical ${canonical}.`,
          'Annotate the canonical URL, or make the target self-canonical.',
          'error',
        ),
      )
    return crawled
  }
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
      const crawled = checkTarget(p.url, code, target)
      if (!crawled || target === p.url) continue
      const back = crawled.hreflang.some(
        (h) => h.url === p.url || byUrl.get(h.url) === p,
      )
      if (!back)
        findings.push(
          finding(
            'hreflang-no-return',
            p.url,
            `${target} (${code}) does not link back with hreflang.`,
            'Check the return annotation on the fetched alternate.',
            'error',
          ),
        )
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
  for (const [loc, alts] of sitemapAlternates) {
    if (![...alts.values()].includes(loc))
      findings.push(
        finding(
          'hreflang-no-self',
          loc,
          'The sitemap alternate set omits its own URL.',
          'Add the URL and its language to the same sitemap entry.',
        ),
      )
    for (const [code, target] of alts) {
      checkTarget(loc, code, target)
      const reciprocal = sitemapAlternates.get(target)
      if (
        loc !== target &&
        reciprocal &&
        ![...reciprocal.values()].includes(loc)
      )
        findings.push(
          finding(
            'hreflang-no-return',
            loc,
            `The sitemap entry for ${target} (${code}) omits the return link to ${loc}.`,
            'Compare both sitemap entries and include the reciprocal alternate.',
            'error',
          ),
        )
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
  }
  if (unverified.size)
    reasons.push(
      `${unverified.size} alternate targets were blocked, outside the probe budget or otherwise unverified. Their status and return annotations remain unknown.`,
    )
  if (!annotated.length && !sitemapAlternates.size)
    reasons.push(
      'No hreflang annotations were found on fetched pages or sitemaps.',
    )
  reasons.push(
    'HTML return links require a successful target fetch. Sitemap return links require both annotated entries. Additional probes check status only.',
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
      targetsUnverified: unverified.size,
      unverifiedSample: [...unverified].slice(0, 100),
      pages: pageRows.slice(0, 300),
      failures: acquired.failures.slice(0, 100),
    },
    reasons,
    sortFindings(unique).slice(0, 1000),
  )
  if (unique.length > 1000)
    result.coverage.reasons.push(`Showing 1000 of ${unique.length} findings.`)
  if (!pages.length && !sitemapAlternates.size)
    result.coverage.status = 'unavailable'
  return result
}
