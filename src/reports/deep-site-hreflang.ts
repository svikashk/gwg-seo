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

// Intl.DisplayNames also accepts aliases, pseudo-locales and retired regions.
// Share the browser generator's explicit ISO 639-1 and ISO 3166-1 lists.
const languageCodes = new Set(
  'aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu'.split(
    ' ',
  ),
)
const regionCodes = new Set(
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(
    ' ',
  ),
)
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
  if (lang.length !== 2 || !languageCodes.has(lang.toLowerCase()))
    return `"${lang}" is not an ISO 639-1 language code`
  if (script && !scriptNames.of(script)) return `"${script}" is not a script`
  if (region) {
    if (/^\d{3}$/.test(region))
      return `"${region}" is a UN M.49 area; hreflang needs an ISO 3166-1 alpha-2 region`
    if (region.toUpperCase() === 'UK') return '"UK" should be "GB"'
    if (region.toUpperCase() === 'EU')
      return '"EU" is not a country; use specific regions'
    if (!regionCodes.has(region.toUpperCase()))
      return `"${region}" is not an ISO 3166-1 region`
  }
  return ''
}

const norm = (v: string) => v.trim().toLowerCase()

// Conflicting destinations still need separate response and return checks.
class LocaleMap {
  private readonly groups = new Map<string, Set<string>>()
  add(code: string, url: string) {
    const group = this.groups.get(code) ?? new Set<string>()
    const prior = group.has(url) ? undefined : group.values().next().value
    group.add(url)
    this.groups.set(code, group)
    return prior
  }
  get size() {
    return this.groups.size
  }
  has(code: string) {
    return this.groups.has(code)
  }
  *values() {
    for (const group of this.groups.values()) yield* group
  }
  *[Symbol.iterator](): Generator<[string, string]> {
    for (const [code, group] of this.groups)
      for (const url of group) yield [code, url]
  }
}

export async function hreflangReport(
  input: AcquireInput & { sitemap?: string; maxTargets?: number },
  ctx: RunContext,
) {
  const acquired = await acquire(input, ctx, {})
  const { pages, notes } = acquired
  const reasons = acquired.reasons.filter((reason) => !notes.includes(reason))
  const byUrl = aliases(pages)
  const findings: Finding[] = []
  const sitemapAlternates = new Map<string, LocaleMap>()
  const incompleteSitemaps = new Set<string>()
  if (input.url || input.sitemap) {
    const sm = await readSitemaps(
      acquired.session,
      acquired.start,
      reasons,
      input.sitemap,
    )
    for (const e of sm.entries) {
      if (e.alternatesIncomplete) incompleteSitemaps.add(e.loc)
      if (!e.alternates.length) continue
      const alts = sitemapAlternates.get(e.loc) ?? new LocaleMap()
      for (const item of e.alternates) {
        const code = norm(item.hreflang)
        const prior = alts.add(code, item.href)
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
      }
      sitemapAlternates.set(e.loc, alts)
    }
  }
  const annotated = pages.filter((p) => p.status === 200 && p.hreflang.length)
  const incompleteAnnotations = (p: (typeof pages)[number]) =>
    p.truncated?.some((r) => r.includes('hreflang')) ?? false
  const missingReturns = new Set<string>()
  const missingSitemapReturns = new Set<string>()
  if (pages.some(incompleteAnnotations))
    reasons.push(
      'Some page annotations were truncated. Inspect complete HTML and HTTP Link headers before ruling out a return link.',
    )
  if (pages.some((p) => p.status !== 200))
    reasons.push('Only HTTP 200 responses supplied page annotations.')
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
    if (
      !crawled ||
      outcome !== 'ok' ||
      crawled.status !== 200 ||
      crawled.url !== target
    )
      return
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
    const canonical =
      (crawled.canonicalElements ?? crawled.canonicals.length) === 1
        ? crawled.canonicals[0]
        : undefined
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
  // A page may explicitly serve several markets. Require evidence of a
  // discrepancy, without inferring language from the path or x-default.
  const checkLabels = (
    source: string,
    target: string,
    declared: string[],
    returned: string[],
    channel: 'HTML' | 'Sitemap' | 'HTTP Link' | 'HTML and HTTP Link',
  ) => {
    if (!declared.length || !returned.length) return
    if (returned.some((label) => declared.includes(label))) return
    findings.push(
      finding(
        'hreflang-return-mismatch',
        source,
        `${channel} return link from ${target} uses ${returned.join(', ')}. This URL labels itself ${declared.join(', ')}.`,
        'Confirm the intended markets and compare both sets of language and region labels before editing either URL.',
      ),
    )
  }
  const selfLabels = (entries: LocaleMap, own: (href: string) => boolean) =>
    [...entries]
      .filter(
        ([label, href]) =>
          own(href) && label !== 'x-default' && !hreflangProblem(label),
      )
      .map(([label]) => label)
  const pageRows = []
  for (const p of annotated) {
    const set = new LocaleMap()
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
      const prior = set.add(code, h.url)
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
    }
    const values = [...set.values()]
    if (
      !incompleteAnnotations(p) &&
      !values.some((u) => u === p.url || byUrl.get(u) === p)
    )
      findings.push(
        finding(
          'hreflang-no-self',
          p.url,
          'The hreflang set does not include this page itself.',
          'Add a self-referencing hreflang entry for the page language.',
        ),
      )
    if (!incompleteAnnotations(p) && set.size >= 2 && !set.has('x-default'))
      findings.push(
        finding(
          'hreflang-no-x-default',
          p.url,
          `${set.size} alternates declared without x-default.`,
          'Decide whether a fallback page (x-default) should serve unmatched languages.',
        ),
      )
    const own = (href: string) => href === p.url || byUrl.get(href) === p
    const declared = incompleteAnnotations(p) ? [] : selfLabels(set, own)
    const unobserved = new Set<string>()
    const inspected = new Set<string>()
    for (const [code, target] of set) {
      const crawled = checkTarget(p.url, code, target)
      if (own(target)) continue
      if (!crawled || incompleteAnnotations(crawled)) {
        unobserved.add(target)
        missingReturns.add(target)
        continue
      }
      inspected.add(target)
      const back = crawled.hreflang
        .filter((h) => own(h.url))
        .map((h) => norm(h.language))
      const sources = new Set(
        crawled.hreflang
          .filter((h) => own(h.url))
          .map((h) => h.source ?? 'html'),
      )
      checkLabels(
        p.url,
        target,
        declared,
        back,
        sources.size > 1
          ? 'HTML and HTTP Link'
          : sources.has('http')
            ? 'HTTP Link'
            : 'HTML',
      )
      if (!back.length)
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
    if (
      fromSitemap &&
      !incompleteSitemaps.has(p.url) &&
      !incompleteAnnotations(p)
    ) {
      const a = [...set].map(([k, v]) => `${k}=${v}`).sort()
      const b = [...fromSitemap].map(([k, v]) => `${k}=${v}`).sort()
      if (a.join('|') !== b.join('|'))
        findings.push(
          finding(
            'hreflang-source-mismatch',
            p.url,
            'Page hreflang declarations and the sitemap differ.',
            'Declare alternates in one place, or keep both sources identical.',
          ),
        )
    }
    pageRows.push({
      url: p.url,
      annotationsIncomplete: incompleteAnnotations(p),
      returnTargetsInspected: inspected.size,
      returnTargetsUnobserved: unobserved.size,
      httpAlternates: p.hreflang
        .filter((h) => h.source === 'http')
        .map(({ url, language }) => ({ url, language })),
      alternates: [...set]
        .map(([language, url]) => ({ language, url }))
        .sort((x, y) => x.language.localeCompare(y.language)),
    })
  }
  for (const [loc, alts] of sitemapAlternates) {
    if (!incompleteSitemaps.has(loc) && ![...alts.values()].includes(loc))
      findings.push(
        finding(
          'hreflang-no-self',
          loc,
          'The sitemap alternate set omits its own URL.',
          'Add the URL and its language to the same sitemap entry.',
        ),
      )
    const declared = incompleteSitemaps.has(loc)
      ? []
      : selfLabels(alts, (href) => href === loc)
    for (const [code, target] of alts) {
      checkTarget(loc, code, target)
      const reciprocal = incompleteSitemaps.has(target)
        ? undefined
        : sitemapAlternates.get(target)
      if (!reciprocal && loc !== target) missingSitemapReturns.add(target)
      const back =
        reciprocal && loc !== target
          ? [...reciprocal]
              .filter(([, url]) => url === loc)
              .map(([label]) => label)
          : undefined
      if (back) checkLabels(loc, target, declared, back, 'Sitemap')
      if (back && !back.length)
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
  reasons.push(...acquired.session.policyNotes)
  if (missingSitemapReturns.size)
    reasons.push(
      `No annotated sitemap entry was available to verify a return link for ${missingSitemapReturns.size} targets.`,
    )
  if (missingReturns.size)
    reasons.push(
      `Return annotations were not observed on ${missingReturns.size} alternate targets. Include the exact target URLs in the page list to inspect both HTML and HTTP Link headers.`,
    )
  if (unverified.size)
    reasons.push(
      `${unverified.size} alternate targets were blocked, outside the probe budget or otherwise unverified. Their status and return annotations remain unknown.`,
    )
  if (!annotated.length && !sitemapAlternates.size)
    reasons.push(
      'No hreflang annotations were found on fetched pages or sitemaps.',
    )

  const unique = [
    ...new Map(
      findings.map((f) => [`${f.code}|${f.url}|${f.observation}`, f]),
    ).values(),
  ]
  if (unique.length > 1000)
    reasons.push(`Showing 1000 of ${unique.length} findings.`)
  if (pageRows.length > 300)
    reasons.push(`Showing 300 of ${pageRows.length} annotated pages.`)
  const result = report(
    'site.hreflang',
    {
      start: acquired.start,
      pagesFetched: pages.length,
      pagesAnnotated: annotated.length,
      pagesWithHttpAlternates: annotated.filter((p) =>
        p.hreflang.some((h) => h.source === 'http'),
      ).length,
      returnTargetsUnobserved: missingReturns.size,
      sitemapReturnTargetsUnobserved: missingSitemapReturns.size,
      returnTargetsSample: [...missingReturns].slice(0, 100),
      sitemapReturnTargetsSample: [...missingSitemapReturns].slice(0, 100),
      sitemapUrlsAnnotated: sitemapAlternates.size,
      targetsProbed: probes.size,
      targetsUnverified: unverified.size,
      unverifiedSample: [...unverified].slice(0, 100),
      pages: pageRows.slice(0, 300),
      failures: acquired.failures.slice(0, 100),
    },
    reasons,
    sortFindings(unique).slice(0, 1000),
    [
      ...notes,
      'Page return links require a fetched HTTP 200. HTML alternates and HTTP Link headers contribute to one page set. Sitemap return links require both annotated entries. Additional probes check status only.',
    ],
  )
  if (!pages.length && !sitemapAlternates.size)
    result.coverage.status = 'unavailable'
  return result
}
