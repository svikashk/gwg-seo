import { createHash } from 'node:crypto'
import { z } from 'zod'
import { CrawlSession, parseSitemap } from '../crawl.js'
import {
  googleErrorStatus,
  googleSites,
  inspectUrl,
  type UrlInspection,
} from '../google.js'
import { type Finding, failure, GwgError, report, webUrl } from '../model.js'
import { localSetup, type SetupCheck } from './setup-local.js'
import type { RunContext } from './shared.js'
import { recordIds, saveRecord, storeOf } from './technical-crawl.js'

type IndexInput = {
  site: string
  urls?: string[]
  sitemap?: string
  maxUrls?: number
  cursor?: string
}
const QUOTA =
  'The URL Inspection API allows about 2,000 inspections per day and 600 per minute per property; results reflect Google’s last crawl, not a live test.'

async function targets(input: IndexInput, ctx: RunContext, reasons: string[]) {
  const max = input.maxUrls ?? 25
  const list = (input.urls ?? []).map((u) => webUrl(u))
  const fromSitemap = new Set<string>()
  if (input.sitemap) {
    const session = new CrawlSession({ ...ctx.network, maxRequests: 5 })
    try {
      const r = await session.network.get(webUrl(input.sitemap), 8_000_000)
      if (r.status !== 200)
        throw new GwgError('SITEMAP_HTTP', `Sitemap returned HTTP ${r.status}.`)
      const parsed = parseSitemap(r.body, 10000)
      reasons.push(...parsed.reasons)
      if (parsed.total > 10000)
        reasons.push(
          'Sitemap input exceeded 10,000 locations. Supply smaller child sitemaps for complete coverage.',
        )
      if (parsed.root === 'sitemapindex')
        reasons.push(
          'The sitemap is an index. Supply a child sitemap to inspect its pages.',
        )
      for (const e of parsed.entries)
        if (e.kind === 'page') {
          fromSitemap.add(e.url)
          list.push(e.url)
        }
    } catch (error) {
      if (!list.length || input.cursor) throw error
      reasons.push(
        `Sitemap unavailable (${failure(error).code}). Only explicit URLs were considered. Sitemap membership is unknown.`,
      )
    } finally {
      session.network.close()
    }
  }
  const sitemapComplete = !!input.sitemap && reasons.length === 0
  const unique = [...new Set(list)]
  if (!unique.length && input.sitemap)
    throw new GwgError(
      'INVALID_INPUT',
      reasons[0] ??
        'The sitemap had no usable URLs. Supply a child urlset or an explicit list.',
    )
  if (!unique.length)
    throw new GwgError(
      'INVALID_INPUT',
      'Provide urls or a sitemap with page URLs.',
    )
  const digest = createHash('sha256')
    .update(JSON.stringify([input.site, input.sitemap ?? null, unique]))
    .digest('hex')
  const offset = input.cursor ? Number(input.cursor.split('-')[1]) : 0
  if (
    input.cursor &&
    (input.cursor !== `${digest}-${offset}` || offset >= unique.length)
  )
    throw new GwgError(
      'CURSOR_MISMATCH',
      'The ordered URL list or property changed. Restart without cursor and review the new list.',
    )
  const urls = unique.slice(offset, offset + max)
  return {
    urls,
    fromSitemap,
    listed: unique.length,
    offset,
    digest,
    sitemapComplete,
  }
}

export async function inspectAll(input: IndexInput, ctx: RunContext) {
  const reasons: string[] = []
  const { urls, fromSitemap, listed, offset, digest, sitemapComplete } =
    await targets(input, ctx, reasons)
  const results: (UrlInspection & {
      inSitemap: boolean
      sitemapMembership: string
    })[] = [],
    failures: { url: string; code: string; message: string }[] = []
  for (const url of urls) {
    try {
      results.push({
        ...(await inspectUrl(input.site, url, ctx.google)),
        inSitemap: fromSitemap.has(url),
        sitemapMembership: fromSitemap.has(url)
          ? 'listed'
          : sitemapComplete
            ? 'not-in-supplied-file'
            : 'unknown',
      })
    } catch (error) {
      const f = failure(error)
      failures.push({ url, ...f })
      const status = googleErrorStatus(error)
      if (
        f.code === 'GOOGLE_AUTH' ||
        status === 401 ||
        status === 403 ||
        status === 429 ||
        (status !== undefined && status >= 500)
      ) {
        if (results.length + failures.length < urls.length)
          reasons.push(
            'Inspection stopped after an access, quota or provider failure. Remaining URLs were not checked.',
          )
        break
      }
    }
  }
  if (failures.length)
    reasons.push('Some URLs could not be inspected; see failures.')
  const usable = results.filter((r) =>
    ['PASS', 'NEUTRAL', 'FAIL'].includes(r.verdict),
  )
  if (usable.length < results.length)
    reasons.push(
      'Some URLs have no usable index verdict. Check the inspection response and retry before inferring a change.',
    )
  const attempted = results.length + failures.length
  const next = offset + attempted
  const selection = {
    retryCount: attempted - usable.length,
    listed,
    offset,
    selected: urls.length,
    attempted,
    unattempted: urls.length - attempted,
    nextCursor: next < listed ? `${digest}-${next}` : null,
    retryUrls: [
      ...failures.map((f) => f.url),
      ...results.filter((r) => !usable.includes(r)).map((r) => r.url),
    ],
  }
  if (offset || next < listed)
    reasons.push(
      `Inspected ${results.length} of ${listed} listed URLs in this batch, starting at offset ${offset}. ${selection.nextCursor ? 'Pass selection.nextCursor as cursor with the unchanged list to continue.' : 'This was the final batch.'}`,
    )
  return { results, usable, failures, reasons, selection }
}

export async function indexInspect(input: IndexInput, ctx: RunContext) {
  const { results, usable, failures, reasons, selection } = await inspectAll(
    input,
    ctx,
  )
  const findings: Finding[] = usable
    .filter((r) => r.verdict !== 'PASS')
    .map((r) => ({
      code: 'not-indexed',
      severity: 'review' as const,
      url: r.url,
      observation: `${r.verdict || 'UNKNOWN'}: ${r.coverageState || 'no coverage state'}.`,
      verify:
        'Open URL Inspection in Search Console and run a live test before changing the page.',
    }))
  const result = report(
    'index.inspect',
    { site: input.site, results, usable: usable.length, failures, selection },
    reasons,
    findings,
    [QUOTA],
  )
  if (!usable.length) result.coverage.status = 'unavailable'
  return result
}

const BUCKETS: {
  id: string
  test: (r: UrlInspection & { inSitemap: boolean }) => boolean
  action: string
  severity: Finding['severity']
}[] = [
  {
    id: 'blocked-by-robots',
    test: (r) =>
      r.robotsTxtState === 'DISALLOWED' || /robots\.txt/i.test(r.coverageState),
    action:
      'Allow the URL in robots.txt if it should be indexed, or drop it from sitemaps if not.',
    severity: 'error',
  },
  {
    id: 'noindex',
    test: (r) =>
      /noindex/i.test(r.coverageState) ||
      r.indexingState.startsWith('BLOCKED_BY_META') ||
      r.indexingState.startsWith('BLOCKED_BY_HTTP'),
    action:
      'Remove the noindex directive if the page should rank; otherwise remove it from sitemaps.',
    severity: 'error',
  },
  {
    id: 'fetch-failed',
    test: (r) =>
      !!r.pageFetchState &&
      !['SUCCESSFUL', 'PAGE_FETCH_STATE_UNSPECIFIED'].includes(
        r.pageFetchState,
      ),
    action:
      'Fix the server response (404, soft 404, 5xx, redirect) and request reindexing.',
    severity: 'error',
  },
  {
    id: 'canonical-mismatch',
    test: (r) =>
      !!r.googleCanonical &&
      !!r.userCanonical &&
      r.googleCanonical !== r.userCanonical,
    action:
      'Google chose a different canonical. Consolidate duplicate content or strengthen signals (internal links, sitemaps) to the preferred URL.',
    severity: 'review',
  },
  {
    id: 'crawled-not-indexed',
    test: (r) => /crawled.*not indexed/i.test(r.coverageState),
    action:
      'Improve the page’s unique value and internal links, then request indexing.',
    severity: 'review',
  },
  {
    id: 'discovered-not-crawled',
    test: (r) => /discovered.*not indexed/i.test(r.coverageState),
    action:
      'Add internal links from crawled pages and check server capacity; Google has not fetched it yet.',
    severity: 'review',
  },
  {
    id: 'unknown-to-google',
    test: (r) => /unknown to google/i.test(r.coverageState),
    action:
      'Add the URL to a submitted sitemap and link to it from indexed pages.',
    severity: 'review',
  },
  {
    id: 'duplicate-or-alternate',
    test: (r) => /duplicate|alternate/i.test(r.coverageState),
    action: 'Confirm the canonical target is the version you want indexed.',
    severity: 'review',
  },
  {
    id: 'redirect',
    test: (r) => /redirect/i.test(r.coverageState),
    action:
      'Replace this URL with its destination in sitemaps and internal links.',
    severity: 'review',
  },
  {
    id: 'indexed',
    test: (r) => r.verdict === 'PASS',
    action: 'No action.',
    severity: 'review',
  },
]

export async function coveragePlan(input: IndexInput, ctx: RunContext) {
  const { results, usable, failures, reasons, selection } = await inspectAll(
    input,
    ctx,
  )
  const buckets = new Map<string, string[]>()
  const findings: Finding[] = []
  for (const r of usable) {
    const b = BUCKETS.find((x) => x.test(r)) ?? {
      id: 'other',
      action: 'Inspect manually in Search Console.',
      severity: 'review' as const,
    }
    buckets.set(b.id, [...(buckets.get(b.id) ?? []), r.url])
    if (b.id !== 'indexed')
      findings.push({
        code: `index-${b.id}`,
        severity:
          r.inSitemap &&
          b.id !== 'redirect' &&
          !(r.verdict === 'PASS' && b.id === 'canonical-mismatch')
            ? 'error'
            : b.severity,
        url: r.url,
        observation: `${r.coverageState || r.verdict}${r.inSitemap ? ' (listed in the sitemap)' : ''}.`,
        verify: b.action,
      })
  }
  const plan = [...BUCKETS.map((b) => b.id), 'other']
    .filter((id) => buckets.has(id))
    .map((id) => ({
      bucket: id,
      action:
        BUCKETS.find((b) => b.id === id)?.action ??
        'Inspect manually in Search Console.',
      count: buckets.get(id)?.length ?? 0,
      urls: (buckets.get(id) ?? []).sort().slice(0, 100),
    }))
  const result = report(
    'index.action-plan',
    {
      site: input.site,
      inspected: results.length,
      usable: usable.length,
      plan,
      failures,
      selection,
    },
    reasons,
    findings,
    [QUOTA],
  )
  if (!usable.length) result.coverage.status = 'unavailable'
  return result
}

type IndexRecord = {
  kind: 'gwg-index'
  site: string
  generatedAt: string
  results: Pick<
    UrlInspection,
    'url' | 'verdict' | 'coverageState' | 'googleCanonical' | 'lastCrawlTime'
  >[]
}
export async function indexWatch(input: IndexInput, ctx: RunContext) {
  const { results, usable, failures, reasons, selection } = await inspectAll(
    input,
    ctx,
  )
  const store = storeOf(ctx)
  const ids = await recordIds(ctx, 'index', input.site)
  const previousId = ids[0]
  const record: IndexRecord = {
    kind: 'gwg-index',
    site: input.site,
    generatedAt: (ctx.now ?? new Date()).toISOString(),
    results: usable
      .map((r) => ({
        url: r.url,
        verdict: r.verdict,
        coverageState: r.coverageState,
        googleCanonical: r.googleCanonical,
        lastCrawlTime: r.lastCrawlTime,
      }))
      .sort((a, b) => a.url.localeCompare(b.url)),
  }
  const findings: Finding[] = []
  const changes: {
    url: string
    field: string
    before: string
    after: string
  }[] = []
  // Snapshots contain observations from that run only. For a rotating or
  // partially failed sample, compare each URL to its own last known verdict.
  type Observation = IndexRecord['results'][number]
  const prior = new Map<
    string,
    { row: Observation; snapshot: string; observedAt: string }
  >()
  const wanted = new Set(record.results.map((r) => r.url))
  const instant = z.iso.datetime({ offset: true })
  const valid = (s: string) => instant.safeParse(s).success
  let examined = 0
  const notes = [
    QUOTA,
    'The previous field identifies the latest property snapshot. Each comparison cites the last usable observation for that exact URL within the most recent 100 runs. Missing pages do not establish a loss.',
  ]
  for (const snapshot of ids.slice(0, 100)) {
    if (!wanted.size) break
    examined++
    let saved: IndexRecord | undefined
    try {
      saved = await store.read<IndexRecord>(snapshot)
    } catch {
      saved = undefined
    }
    if (
      saved?.kind !== 'gwg-index' ||
      saved.site !== input.site ||
      !Array.isArray(saved.results) ||
      !valid(saved.generatedAt)
    ) {
      reasons.push(
        'An unreadable or mismatched index snapshot interrupted the history lookup. Earlier records were not used.',
      )
      break
    }
    for (const row of saved.results) {
      if (
        !wanted.has(row?.url) ||
        !['PASS', 'NEUTRAL', 'FAIL'].includes(row.verdict)
      )
        continue
      if (row.lastCrawlTime && !valid(row.lastCrawlTime)) continue
      prior.set(row.url, { row, snapshot, observedAt: saved.generatedAt })
      wanted.delete(row.url)
    }
  }
  if (!previousId)
    reasons.push(
      'No previous index snapshot for this property. This run is the baseline.',
    )
  else if (wanted.size)
    reasons.push(
      examined === 100 && ids.length > examined
        ? 'Some URLs had no matching verdict in the last 100 runs. They start new baselines.'
        : 'Some URLs lack a comparable earlier verdict. They start new baselines.',
    )
  const comparisons: {
    url: string
    snapshot: string
    observedAt: string
    lastCrawlTime: string
  }[] = []
  const staleUrls: string[] = []
  let missingTime = false
  for (const r of record.results) {
    const match = prior.get(r.url)
    const priorTime = match?.row.lastCrawlTime
    if (
      (r.lastCrawlTime && !valid(r.lastCrawlTime)) ||
      (priorTime && !(Date.parse(r.lastCrawlTime) >= Date.parse(priorTime)))
    ) {
      staleUrls.push(r.url)
      continue
    }
    if (!match) continue
    const o = match.row
    if (!o.lastCrawlTime || !r.lastCrawlTime) missingTime = true
    comparisons.push({
      url: r.url,
      snapshot: match.snapshot,
      observedAt: match.observedAt,
      lastCrawlTime: o.lastCrawlTime,
    })
    for (const field of [
      'verdict',
      'coverageState',
      'googleCanonical',
    ] as const) {
      if (!o[field] || !r[field] || o[field] === r[field]) continue
      changes.push({ url: r.url, field, before: o[field], after: r[field] })
      if (field === 'verdict' && o.verdict === 'PASS')
        findings.push({
          code: 'index-dropped',
          severity: 'error',
          url: r.url,
          observation: `Verdict changed from PASS to ${r.verdict} (${r.coverageState}).`,
          verify:
            'Run a live URL Inspection test and compare with recent deploys.',
        })
    }
  }
  if (missingTime)
    notes.push(
      'Some comparisons lack a prior crawl timestamp. They describe changes in reported verdicts only. Recrawl timing is unknown.',
    )
  if (staleUrls.length) {
    reasons.push(
      'An inspection had an invalid date, lacked a previously available crawl date or predated the prior crawl. No change was inferred or saved for it.',
    )
    record.results = record.results.filter((r) => !staleUrls.includes(r.url))
    selection.retryUrls.push(...staleUrls)
    selection.retryCount = selection.retryUrls.length
  }
  if (comparisons.some((c) => c.snapshot !== previousId))
    notes.push(
      'Some URLs used an earlier snapshot because they lacked usable observations in the latest property run. Check comparisons for the exact dates.',
    )
  const id = record.results.length
    ? await saveRecord(ctx, 'index', input.site, record, previousId)
    : null
  const result = report(
    'index.changes',
    {
      site: input.site,
      savedAs: id,
      previous: previousId ?? null,
      inspected: results.length,
      usable: record.results.length,
      changes,
      comparisons,
      selection,
      examined,
      staleUrls,
      results: record.results,
      failures,
    },
    reasons,
    findings,
    notes,
  )
  if (!record.results.length) result.coverage.status = 'unavailable'
  return result
}

const ENV = [
  'GWG_GOOGLE_ACCESS_TOKEN',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'PAGESPEED_API_KEY',
  'GOOGLE_API_KEY',
  'BING_WEBMASTER_API_KEY',
  'DATAFORSEO_LOGIN',
  'DATAFORSEO_PASSWORD',
  'AHREFS_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'PERPLEXITY_API_KEY',
  'GEMINI_API_KEY',
  'HUBSPOT_ACCESS_TOKEN',
  'SALESFORCE_ACCESS_TOKEN',
  'SALESFORCE_INSTANCE_URL',
]
export async function setupCheck(
  input: {
    project?: string
    url?: string
    site?: string
    checkGoogle?: boolean
    localOnly?: boolean
  },
  ctx: RunContext,
) {
  if (input.localOnly && input.checkGoogle)
    throw new GwgError(
      'INVALID_INPUT',
      'An offline check cannot use Google. Omit checkGoogle or set it to false.',
    )
  const env = ctx.env ?? process.env
  const credentials = Object.fromEntries(ENV.map((k) => [k, !!env[k]]))
  if (input.localOnly) return localSetup(input.project, credentials, ctx)
  const checks: SetupCheck[] = []
  let url = input.url,
    site = input.site
  if (input.project) {
    try {
      const p = await storeOf(ctx).project(input.project)
      url ??= p.url
      site ??= p.searchConsoleSite
      if (p.analyticsProperty)
        checks.push({
          check: 'conversion-event',
          status: p.conversionEvent ? 'ok' : 'warning',
          detail: p.conversionEvent
            ? `Saved GA4 event ${p.conversionEvent}. Verify its current behavior with analytics.conversions.`
            : `Which GA4 event marks a completed business action? Run gwg-seo project conversions ${p.name} to choose one.`,
        })
      checks.push({
        check: 'project',
        status: 'ok',
        detail: `Loaded project ${p.name}.`,
      })
    } catch (error) {
      checks.push({
        check: 'project',
        status: 'failed',
        detail: failure(error).message,
      })
    }
  }
  if (input.checkGoogle !== false) {
    try {
      const r = await googleSites({ store: ctx.store, ...ctx.google })
      const { sites, truncated, unverified, unknownPermissions } = r.data
      checks.push({
        check: 'google-access',
        status:
          sites.length > unverified + unknownPermissions ? 'ok' : 'warning',
        detail: `${sites.length} Search Console properties listed. ${unverified} unverified, ${unknownPermissions} with unknown permission.${truncated ? ' Only the first 1000 entries were checked.' : ''}`,
      })
      if (site) {
        const match = sites.find((s) => s.siteUrl === site)
        const role = match?.permissionLevel
        const verified = [
          'siteOwner',
          'siteFullUser',
          'siteRestrictedUser',
        ].includes(role)
        const missing = truncated
          ? 'The list reached its limit. Absence cannot establish lack of access.'
          : 'Check the exact property string and the identity in use.'
        checks.push({
          check: 'search-console-property',
          status: !match
            ? truncated
              ? 'warning'
              : 'failed'
            : verified
              ? 'ok'
              : role === 'siteUnverifiedUser'
                ? 'failed'
                : 'warning',
          detail: !match
            ? missing
            : verified
              ? `Property listed with permission ${role}. Run a scoped read to confirm the report you need.`
              : role === 'siteUnverifiedUser'
                ? 'The property is listed as unverified. Confirm access with a verified owner.'
                : 'The permission level is missing or unfamiliar. Confirm access with the owner.',
        })
      }
    } catch (error) {
      checks.push({
        check: 'google-access',
        status: 'failed',
        detail: failure(error).message,
      })
    }
  } else
    checks.push({
      check: 'google-access',
      status: 'skipped',
      detail: 'checkGoogle=false',
    })
  if (url) {
    const session = new CrawlSession({ ...ctx.network, maxRequests: 10 })
    try {
      const policy = await session.policy(webUrl(url))
      const allowed = policy.isAllowed(webUrl(url), 'GWG-SEO') !== false
      checks.push({
        check: 'robots',
        status: allowed && !session.policyNotes.size ? 'ok' : 'warning',
        detail: session.policyNotes.size
          ? Array.from(session.policyNotes).join(' ')
          : allowed
            ? 'robots.txt reachable; start URL allowed.'
            : 'Start URL is disallowed for GWG-SEO.',
      })
      const maps = policy.getSitemaps()
      const first = maps[0] ?? `${new URL(webUrl(url)).origin}/sitemap.xml`
      try {
        const r = await session.sitemap(webUrl(first))
        const parsed = r.status === 200 ? parseSitemap(r.body, 10) : undefined
        checks.push({
          check: 'sitemap',
          status: parsed?.total && !parsed.invalidLocations ? 'ok' : 'warning',
          detail: parsed
            ? `Parsed ${parsed.root} (${parsed.total} locations, ${parsed.invalidLocations} invalid).${maps.length ? '' : ' Not declared in robots.txt.'}`
            : `Sitemap returned HTTP ${r.status}.`,
        })
      } catch (error) {
        checks.push({
          check: 'sitemap',
          status: 'warning',
          detail: `Could not check sitemap (${failure(error).code}). Review robots rules, redirects and XML.`,
        })
      }
    } catch (error) {
      checks.push({
        check: 'robots',
        status: 'failed',
        detail: failure(error).message,
      })
    } finally {
      session.network.close()
    }
  } else
    checks.push({
      check: 'robots',
      status: 'skipped',
      detail: 'No url or project supplied.',
    })
  const findings: Finding[] = checks
    .filter((c) => c.status === 'failed')
    .map((c) => ({
      code: `setup-${c.check}`,
      severity: 'error' as const,
      url: url ?? site ?? 'local',
      observation: c.detail,
      verify: 'Fix the configuration and rerun setup.status.',
    }))
  return report(
    'setup.status',
    { checks, credentials },
    [
      'Credential entries report presence only; values are never read into the report or validated except Google access.',
    ],
    findings,
  )
}
