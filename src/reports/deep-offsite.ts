import { z } from 'zod'
import { ga4Limitations, ga4Rows } from '../google.js'
import {
  type Finding,
  failure,
  GwgError,
  type Report,
  report,
} from '../model.js'
import { isRedirectCitation } from '../providers/llm.js'
import type { LocalStore } from '../store.js'
import { citationEvidence } from './ai-evidence.js'
import { hostOf } from './ai-html.js'
import { type Answer, llmReports, type Research } from './ai-llm.js'
import { researchFields, validDomain } from './ai-research.js'
import { assistant } from './ai-sources.js'
import { pathOnly } from './conversions.js'
import { linkReports } from './deep-offsite-links.js'
import { cmp, fetchRows, group } from './search-lib.js'
import {
  addDays,
  day,
  define,
  isoDay,
  property,
  type ReportDefinition,
  type RunContext,
  resolveWindow,
  round,
  site,
} from './shared.js'

const AI_RUN_IDS = ['ai.prompt-run', 'ai.prompt-changes']
const SCAN_LIMIT = 300

function requireStore(ctx: RunContext): LocalStore {
  if (!ctx.store)
    throw new GwgError(
      'STORE_REQUIRED',
      'This report reads saved snapshots and needs local storage.',
    )
  return ctx.store
}
/** Saved snapshots of the given report IDs, oldest first. */
async function savedReports<T>(
  store: LocalStore,
  ids: string[],
  explicit?: string[],
) {
  const names = explicit?.length
    ? explicit
    : (await store.ids('snapshot-')).slice(-SCAN_LIMIT)
  const out: { snapshot: string; report: Report<T> }[] = []
  for (const name of names) {
    const r = await store.read<Report<T>>(name)
    if (r && ids.includes(r.id) && r.data && typeof r.data === 'object')
      out.push({ snapshot: name, report: r })
    else if (explicit?.length)
      throw new GwgError(
        'SNAPSHOT_MISSING',
        `${name} was not found or is not a supported report snapshot.`,
      )
  }
  return out.sort(
    (a, b) =>
      a.report.generatedAt.localeCompare(b.report.generatedAt) ||
      a.snapshot.localeCompare(b.snapshot),
  )
}
/** Comparable URL form: host without www, no query/hash/trailing slash. */
export function urlKey(value: string) {
  try {
    const u = new URL(value)
    const path = u.pathname.replace(/\/+$/, '') || '/'
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${path}`
  } catch {
    return value.trim().toLowerCase()
  }
}
// Keep matching keys and rendered evidence free of query strings, credentials
// and private account paths. Never convert an invalid path to the homepage.
function publicCitation(value: string) {
  try {
    const u = new URL(value)
    if (
      !['https:', 'http:'].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.port ||
      isRedirectCitation(value) ||
      pathOnly(u.pathname) !== u.pathname
    )
      return
    return u.origin + u.pathname
  } catch {
    return
  }
}

function sampleKey(a: Answer) {
  return JSON.stringify([a.prompt, a.provider, a.sample ?? 1])
}
function citationScope(run: Research) {
  const searchProviders = run.providers.filter((provider) => {
    if (run.mode === 'search') return true
    if (run.mode === 'provider-default')
      return provider === 'perplexity' || provider === 'gemini'
    return run.answers.some(
      (a) => a.provider === provider && a.mode === 'search',
    )
  })
  const expected = new Set<string>()
  const repeats = run.samples ?? 1
  if (Number.isInteger(repeats) && repeats >= 1 && repeats <= 10)
    for (const p of run.prompts)
      for (const provider of searchProviders)
        for (let i = 1; i <= repeats; i++)
          expected.add(JSON.stringify([p.text, provider, i]))
  const seen = new Set<string>()
  const eligible = new Set<Answer>()
  let excluded = 0,
    duplicates = 0
  for (const a of run.answers) {
    if (a.mode === 'model-only' && !searchProviders.includes(a.provider))
      continue
    const key = sampleKey(a)
    if (seen.has(key)) {
      duplicates++
      continue
    }
    seen.add(key)
    if (!citationEvidence(a) || !expected.has(key)) {
      excluded++
      continue
    }
    eligible.add(a)
  }
  const signature = JSON.stringify(
    [...eligible].map((a) => [sampleKey(a), a.model]).sort(),
  )
  return { eligible, signature, expected: expected.size, excluded, duplicates }
}
function onDomain(url: string, domain: string) {
  const h = hostOf(url)
  return !!domain && (h === domain || h.endsWith(`.${domain}`))
}
const AI_REFERRER =
  'chatgpt\\.com|openai\\.com|perplexity|claude\\.ai|gemini\\.google|bard\\.google|copilot|deepseek|meta\\.ai|you\\.com|phind|grok\\.com|mistral'
/** Monday (UTC) of the ISO week containing the timestamp. */
export function weekOf(timestamp: string) {
  const d = new Date(timestamp)
  const dow = (d.getUTCDay() + 6) % 7
  return addDays(isoDay(d), -dow)
}

const promptObservations = llmReports.find(
  (r) => r.id === 'ai.prompt-changes',
) as ReportDefinition

const citations = define({
  id: 'ai.citations',
  category: 'ai',
  requires: ['llm', 'snapshots'],
  description:
    'URL-level citation ledger from saved AI mention runs: which of your pages AI answers cite, for which prompts and providers, first/last seen and trend, plus competitor URLs cited for the same prompts. Optionally joins GA4 AI-assistant referral sessions per landing page. A fresh run needs allowPaid: true.',
  schema: z.strictObject({
    domain: z
      .string()
      .max(253)
      .optional()
      .describe('Your domain; defaults to the brand domain stored in the runs'),
    snapshots: z
      .array(z.string().regex(/^snapshot-[a-z0-9-]+$/i))
      .max(100)
      .optional()
      .describe(
        'Saved ai.prompt-run / ai.prompt-changes snapshots; defaults to the most recent matching set',
      ),
    promptSetKey: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe(
        'Restrict history to a prompt set. Defaults to the latest matching set.',
      ),
    fresh: z
      .strictObject({
        ...researchFields,
        brand: z.string().trim().min(1).max(120),
      })
      .omit({ allowPaid: true })
      .optional()
      .describe('Run ai.prompt-changes first (paid, saved) and include it'),
    allowPaid: z.boolean().optional(),
    property: property.optional().describe('GA4 property for referral join'),
    startDate: day.optional().describe('GA4 window start (default 28 days)'),
    endDate: day.optional(),
  }),
  run: async (input, ctx) => {
    const store = requireStore(ctx)
    const reasons = [
      'AI answers vary between runs, accounts and model versions. Citation counts describe the saved samples only.',
    ]
    const notes = [
      'Each URL counts once per eligible answer. A provider annotation can be counted without a fetch. verifiedAnswers counts answers with an observed successful destination check. Verification cannot establish that a claim is accurate.',
      'URL matching folds www and trailing slashes and omits parameters and fragments. Check variants on sites where these differences select different content.',
    ]
    const today = isoDay(ctx.now ?? new Date())
    const endDate = input.endDate ?? addDays(today, -1)
    const startDate = input.startDate ?? addDays(endDate, -27)
    if (
      input.property &&
      (startDate > endDate ||
        [startDate, endDate].some(
          (d) => !Number.isFinite(Date.parse(d)) || isoDay(new Date(d)) !== d,
        ))
    )
      throw new GwgError(
        'INVALID_DATE',
        'Use valid GA4 dates in chronological order.',
      )
    if (input.fresh && input.promptSetKey)
      throw new GwgError(
        'INVALID_INPUT',
        'Specify either fresh or promptSetKey.',
      )
    const requested = input.domain
      ? validDomain(input.domain)
      : input.fresh?.domain
        ? validDomain(input.fresh.domain)
        : ''
    if (input.fresh && input.allowPaid && !requested)
      throw new GwgError(
        'INVALID_INPUT',
        'A fresh citation run requires a brand domain.',
      )
    if (input.fresh?.domain && validDomain(input.fresh.domain) !== requested)
      throw new GwgError(
        'INVALID_INPUT',
        'Use the same brand domain for the fresh run and citation ledger.',
      )
    if (
      !input.snapshots?.length &&
      (await store.ids('snapshot-')).length > SCAN_LIMIT
    )
      reasons.push(
        `Scanned the latest ${SCAN_LIMIT} saved snapshots. Specify snapshot IDs for older runs.`,
      )
    const runs = await savedReports<Research>(
      store,
      AI_RUN_IDS,
      input.snapshots?.length ? [...new Set(input.snapshots)] : undefined,
    )
    let freshSnapshot: string | undefined
    if (input.fresh) {
      const parsed = promptObservations.schema.parse({
        ...input.fresh,
        domain: requested || undefined,
        allowPaid: input.allowPaid,
      })
      const fresh = (await promptObservations.run(parsed, ctx)) as Report<
        Research & { savedSnapshot?: string }
      >
      freshSnapshot = fresh.data.savedSnapshot
      runs.push({ snapshot: freshSnapshot ?? 'unsaved', report: fresh })
      reasons.push(
        ...fresh.coverage.reasons,
        `Included a fresh paid run (${freshSnapshot ?? 'not saved'}).`,
      )
    }
    if (runs.some((r) => r.report.data.capture))
      reasons.push(
        'Excluded manual and fictional answer captures because they provide no citation metadata.',
      )
    const candidates = runs.filter(
      (r) =>
        !r.report.data.capture &&
        Array.isArray(r.report.data.answers) &&
        (!requested ||
          !r.report.data.brand?.domain ||
          r.report.data.brand.domain === requested) &&
        (!input.promptSetKey ||
          r.report.data.promptSetKey === input.promptSetKey),
    )
    const domain = requested || candidates.at(-1)?.report.data.brand?.domain
    if (!domain)
      throw new GwgError(
        'INVALID_INPUT',
        'Provide domain. The matching runs carry no brand domain.',
      )
    const promptSetKey =
      input.promptSetKey ?? candidates.at(-1)?.report.data.promptSetKey
    const observedAt = new Set<string>()
    const usable = candidates.filter((r) => {
      if (
        r.report.data.promptSetKey !== promptSetKey ||
        observedAt.has(r.report.generatedAt)
      )
        return false
      observedAt.add(r.report.generatedAt)
      return true
    })
    if (runs.length > usable.length)
      reasons.push(
        'Excluded unrelated prompt sets, duplicate observations and mismatched domains. Specify promptSetKey to select a different series.',
      )
    const scopes = usable.map((run) => citationScope(run.report.data))
    let incompleteSeries =
      !scopes.length ||
      scopes.some(
        (s) =>
          !s.expected ||
          s.expected !== s.eligible.size ||
          s.duplicates ||
          s.excluded ||
          s.signature !== scopes[0]?.signature,
      )
    let hiddenDestinations = 0
    let unresolvedBrandCitations = 0
    let legacyLinks = 0
    type Seen = {
      url: string
      prompts: Set<string>
      providers: Set<string>
      firstSeen: string
      lastSeen: string
      perRun: number[]
      verifiedAnswers: number
    }
    const own = new Map<string, Seen>()
    const competitorUrls = new Map<
      string,
      { url: string; domain: string; prompts: Set<string>; count: number }
    >()
    const promptBrandCited = new Map<string, boolean>()
    usable.forEach((run, index) => {
      const at = run.report.generatedAt
      const competitorDomains = (run.report.data.competitors ?? [])
        .map((c) => c.domain)
        .filter(Boolean)
      const data = run.report.data
      if (
        data.skippedCalls ||
        data.failures?.some((f) =>
          data.providers.includes(f.provider as Answer['provider']),
        ) ||
        !data.answers.length
      )
        incompleteSeries = true
      for (const a of data.answers as Answer[]) {
        if (a.incomplete) {
          incompleteSeries = true
          continue
        }
        if (a.mode === 'model-only') continue
        if (!a.evidence) {
          legacyLinks += a.citations?.length ?? 0
          incompleteSeries = true
          continue
        }
        if (!scopes[index]?.eligible.has(a)) continue
        const verified = new Map<string, string>()
        for (const v of a.evidence.verifiedCitations ?? []) {
          const target = publicCitation(v.finalUrl)
          if (
            target &&
            v.status >= 200 &&
            v.status < 300 &&
            onDomain(target, domain)
          )
            verified.set(v.url, target)
        }
        const byKey = new Map<string, string>()
        const verifiedKeys = new Set<string>()
        for (const source of a.evidence.citedSources) {
          const target = verified.get(source.url)
          const raw = target ?? publicCitation(source.url)
          if (!raw) {
            incompleteSeries = true
            hiddenDestinations++
            continue
          }
          const key = urlKey(raw)
          byKey.set(key, raw)
          if (target) verifiedKeys.add(key)
        }
        const urls = [...byKey.values()]
        let brandCited = a.brand.cited === true && data.brand.domain === domain
        if (brandCited && !urls.some((u) => onDomain(u, domain))) {
          unresolvedBrandCitations++
          incompleteSeries = true
        }
        for (const raw of urls) {
          if (onDomain(raw, domain)) {
            brandCited = true
            const key = urlKey(raw)
            const s = own.get(key) ?? {
              url: raw,
              prompts: new Set<string>(),
              providers: new Set<string>(),
              firstSeen: at,
              lastSeen: at,
              perRun: new Array<number>(usable.length).fill(0),
              verifiedAnswers: 0,
            }
            if (verifiedKeys.has(key)) s.verifiedAnswers++
            s.prompts.add(a.prompt)
            s.providers.add(a.provider)
            if (at < s.firstSeen) s.firstSeen = at
            if (at > s.lastSeen) s.lastSeen = at
            s.perRun[index] = (s.perRun[index] ?? 0) + 1
            own.set(key, s)
            continue
          }
          const host = hostOf(raw)
          const match = competitorDomains.find(
            (d) => host === d || host.endsWith(`.${d}`),
          )
          if (!match) continue
          const key = urlKey(raw)
          const c = competitorUrls.get(key) ?? {
            url: raw,
            domain: match,
            prompts: new Set<string>(),
            count: 0,
          }
          c.prompts.add(a.prompt)
          c.count++
          competitorUrls.set(key, c)
        }
        promptBrandCited.set(
          a.prompt,
          (promptBrandCited.get(a.prompt) ?? false) || brandCited,
        )
      }
    })
    if (incompleteSeries)
      reasons.push(
        'Missing, duplicate or mismatched search samples, models or unresolved URLs prevent like-for-like citation trends. Inspect each run’s expected and eligible answer counts. Legacy links and unobserved searches are excluded.',
      )
    const trend = (perRun: number[]) => {
      if (incompleteSeries) return 'unknown'

      if (perRun.length < 2) return 'single-run'
      const last = perRun[perRun.length - 1] ?? 0
      const before = perRun.slice(0, -1)
      const avg = before.reduce((x, y) => x + y, 0) / before.length
      if (last === 0 && avg > 0) return 'lost'
      if (avg === 0 && last > 0) return 'new'
      return last > avg ? 'up' : last < avg ? 'down' : 'flat'
    }
    const pages = [...own.entries()]
      .map(([key, s]) => ({
        key,
        url: s.url,
        timesCited: s.perRun.reduce((x, y) => x + y, 0),
        prompts: [...s.prompts].sort(cmp).slice(0, 20),
        providers: [...s.providers].sort(),
        firstSeen: s.firstSeen,
        lastSeen: s.lastSeen,
        perRun: s.perRun,
        verifiedAnswers: s.verifiedAnswers,
        trend: trend(s.perRun),
        aiReferralSessions: null as number | null,
      }))
      .sort((a, b) => b.timesCited - a.timesCited || cmp(a.key, b.key))
    const ownPrompts = new Set([...own.values()].flatMap((p) => [...p.prompts]))
    const competitors = [...competitorUrls.values()]
      .map((c) => ({
        url: c.url,
        domain: c.domain,
        timesCited: c.count,
        prompts: [...c.prompts].sort(cmp).slice(0, 20),
        sharedPrompts: [...c.prompts].filter((p) => ownPrompts.has(p)).length,
      }))
      .sort((a, b) => b.timesCited - a.timesCited || cmp(a.url, b.url))
      .slice(0, 200)
    const findings: Finding[] = []
    for (const p of pages)
      if (p.trend === 'lost')
        findings.push({
          code: 'citation-lost',
          severity: 'review',
          url: p.url,
          observation: `Cited ${p.timesCited} times in earlier runs but not in the latest run.`,
          verify:
            'Re-run the same prompts a few times before concluding; check whether the page changed or a competitor page now answers the prompt.',
        })
    for (const [prompt, cited] of [...promptBrandCited].sort((a, b) =>
      cmp(a[0], b[0]),
    )) {
      if (cited || incompleteSeries) continue
      const rivals = competitors.filter((c) => c.prompts.includes(prompt))
      if (rivals.length)
        findings.push({
          code: 'competitor-cited-instead',
          severity: 'review',
          url: rivals[0]?.url ?? `https://${domain}/`,
          observation: `For "${prompt.slice(0, 160)}", AI answers cited ${rivals
            .slice(0, 3)
            .map((r) => r.url)
            .join(', ')} and none of your pages.`,
          verify:
            'Read the cited competitor pages and compare what they answer directly with your closest page.',
        })
    }
    let referrals: {
      window: { startDate: string; endDate: string }
      citedAndReferred: number
      citedNotReferred: string[]
      unmatchedCitations: string[]
      rowCountKnown: boolean
      limited: boolean
      excludedRows: number
      unmatchedReferrals: { landingPage: string; sessions: number }[]
      referredNotCited: { landingPage: string; sessions: number }[]
    } | null = null
    if (input.property) {
      try {
        const g = await ga4Rows(
          input.property,
          {
            dateRanges: [{ startDate, endDate }],
            dimensions: [
              { name: 'sessionSource' },
              { name: 'landingPage' },
              { name: 'hostName' },
              { name: 'sessionDefaultChannelGroup' },
            ],
            metrics: [{ name: 'sessions' }],
            dimensionFilter: {
              filter: {
                fieldName: 'sessionSource',
                stringFilter: {
                  matchType: 'PARTIAL_REGEXP',
                  value: AI_REFERRER,
                  caseSensitive: false,
                },
              },
            },
            orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
            limit: 5000,
          },
          ctx.google,
        )
        const limitations = ga4Limitations(g)
        const sessionsByPath = new Map<string, number>()
        let excludedRows = 0
        for (const r of g.rows) {
          if (!assistant(String(r.sessionSource ?? ''))) continue
          const group = String(r.sessionDefaultChannelGroup ?? '')
          if (group !== 'AI Assistant' && group !== 'Referral') {
            if (
              !group ||
              ['(other)', '(not set)', 'Unassigned'].includes(group)
            )
              excludedRows++
            continue
          }
          const host = String(r.hostName ?? '')
            .trim()
            .toLowerCase()
            .replace(/^www\./, '')
          if (!/^[a-z0-9.-]{1,253}$/.test(host) || host.includes('..')) {
            excludedRows++
            continue
          }
          if (!onDomain(host, domain)) continue
          const path = pathOnly(String(r.landingPage ?? ''))
          const value = Number(r.sessions)
          if (
            !path.startsWith('/') ||
            new URL(path, 'https://example.org').pathname !== path ||
            !Number.isSafeInteger(value) ||
            value < 0
          ) {
            excludedRows++
            continue
          }
          const key = urlKey('https://' + host + path)
          const total = (sessionsByPath.get(key) ?? 0) + value
          if (!Number.isSafeInteger(total))
            throw new GwgError(
              'GOOGLE_RESPONSE',
              'Session total exceeds the supported range.',
            )
          sessionsByPath.set(key, total)
        }
        if (excludedRows)
          limitations.push(
            'Some GA4 rows had an unknown host, channel, path or invalid session count. Excluded them from the join.',
          )
        if (!sessionsByPath.size)
          limitations.push(
            'No usable GA4 referral rows matched this domain. Missing sessions are unknown.',
          )
        const partial = limitations.length > 0
        reasons.push(...limitations)
        const citedPaths = new Set<string>()
        for (const p of pages) {
          const path = urlKey(p.url)
          citedPaths.add(path)
          p.aiReferralSessions = sessionsByPath.get(path) ?? null
        }
        const notReferred = pages.filter(
          (p) => p.aiReferralSessions === 0 && !partial,
        )
        const unmatched = pages.filter((p) => p.aiReferralSessions === null)
        if (unmatched.length)
          reasons.push(
            'GA4 returned no matching session row for some cited URLs. No zero was inferred.',
          )
        for (const p of notReferred.slice(0, 20))
          findings.push({
            code: 'cited-not-referred',
            severity: 'review',
            url: p.url,
            observation: `Cited ${p.timesCited} times in sampled answers. Matching GA4 rows reported zero assistant referral sessions for ${startDate} to ${endDate}.`,
            verify:
              'Many assistant clicks arrive without a referrer; check the page is linkable and its answer invites a click before treating this as zero traffic.',
          })
        const unpaired = [...sessionsByPath]
          .filter(([p, n]) => n > 0 && !citedPaths.has(p))
          .map(([key, sessions]) => ({
            landingPage: key.startsWith(`${domain}/`)
              ? key.slice(domain.length)
              : `https://${key}`,
            sessions,
          }))
          .sort(
            (a, b) =>
              b.sessions - a.sessions || cmp(a.landingPage, b.landingPage),
          )
          .slice(0, 100)
        referrals = {
          window: { startDate, endDate },
          rowCountKnown: g.rowCountKnown,
          limited: partial || unmatched.length > 0,
          excludedRows,
          citedAndReferred: pages.filter((p) => !!p.aiReferralSessions).length,
          citedNotReferred: notReferred.slice(0, 500).map((p) => p.url),
          unmatchedCitations: unmatched.slice(0, 500).map((p) => p.url),
          referredNotCited: incompleteSeries ? [] : unpaired,
          unmatchedReferrals: incompleteSeries ? unpaired : [],
        }
        notes.push(
          'Only recognized assistant hosts in Referral or AI Assistant sessions enter the join. Paid and organic channels are excluded. Host and landing path matches do not establish which prompt or citation produced a session. A session can appear under multiple hosts.',
        )
      } catch (error) {
        reasons.push(
          `GA4 referral join unavailable (${failure(error).code}). Citation evidence is retained.`,
        )
      }
    }
    if (!usable.length)
      reasons.push(
        'No saved AI mention runs were found. Run ai.prompt-changes (saves automatically) or pass fresh with allowPaid: true.',
      )
    if (pages.length > 500)
      reasons.push(
        'Only the first 500 of the cited pages are listed. Counts cover all retained observations.',
      )
    if (competitorUrls.size > 200)
      reasons.push('Only the first 200 competitor URLs are shown.')
    if (
      [...own.values(), ...competitorUrls.values()].some(
        (item) => item.prompts.size > 20,
      )
    )
      reasons.push('Prompt examples are limited to 20 per URL.')
    const result = report(
      'ai.citations',
      {
        domain,
        promptSetKey,
        freshSnapshot,
        ...(input.fresh
          ? { estimatedCost: runs.at(-1)?.report.data.estimatedCost }
          : {}),
        runs: usable.map((r, i) => ({
          expectedSearchAnswers: scopes[i]?.expected,
          eligibleCitationAnswers: scopes[i]?.eligible.size,
          excludedAnswers: scopes[i]?.excluded,
          duplicateAnswers: scopes[i]?.duplicates,
          snapshot: r.snapshot,
          report: r.report.id,
          generatedAt: r.report.generatedAt,
          answers: r.report.data.answers.length,
          failures: r.report.data.failures?.length ?? 0,
        })),
        summary: {
          pagesCited: pages.length,
          unresolvedBrandCitations,
          hiddenDestinations,
          trendsComparable: !incompleteSeries && usable.length >= 2,
          legacyLinks,
          citations: pages.reduce((x, p) => x + p.timesCited, 0),
          promptsWithBrandCitation: [...promptBrandCited.values()].filter(
            Boolean,
          ).length,
          promptsObserved: promptBrandCited.size,
        },
        pages: pages.slice(0, 500),
        competitorUrls: competitors,
        referrals,
      },
      reasons,
      findings,
      notes,
    )
    if (!usable.length || !promptBrandCited.size) {
      result.coverage.status = 'unavailable'
      result.coverage.reasons.push(
        'No complete search-enabled answers with typed evidence. Run ai.prompt-changes with mode search.',
      )
    }
    return result
  },
})

type Group = { name: string; keywords: string[]; prompts: string[] }
type RankPoint = { keyword: string; position: number | null }

/** Visibility of one position: 1.0 at #1, linear to 0.05 at #20, 0 beyond. */
export function positionVisibility(position: number | null) {
  if (position === null || !Number.isFinite(position) || position < 1) return 0
  return position > 20 ? 0 : round((21 - position) / 20, 4)
}

const shareOfVoice = define({
  id: 'reporting.share-of-voice',
  category: 'reporting',
  requires: ['snapshots'],
  description:
    'Weekly share-of-voice trend per topic group, combining saved rank snapshots (search.rank-tracking, keywords.live-rank), saved AI mention runs, and optionally Search Console clicks. Uses whichever sources are saved and names the missing ones. The score formula is in the output.',
  schema: z.strictObject({
    groups: z
      .array(
        z.strictObject({
          name: z.string().min(1).max(80),
          keywords: z.array(z.string().min(1).max(200)).max(500).optional(),
          list: z
            .string()
            .regex(/^[a-z0-9][a-z0-9_-]{0,60}$/i)
            .optional()
            .describe('Saved keyword list (keywords-<list>) to add'),
          prompts: z.array(z.string().min(3).max(1000)).max(50).optional(),
        }),
      )
      .min(1)
      .max(20),
    weeks: z.number().int().min(1).max(52).optional().describe('Default 12'),
    site: site.optional().describe('Add weekly Search Console clicks'),
  }),
  run: async (input, ctx) => {
    const store = requireStore(ctx)
    const groups: Group[] = []
    const reasons: string[] = []
    for (const g of input.groups) {
      let keywords = g.keywords ?? []
      if (g.list) {
        const saved = await store.read<{ keywords?: string[] }>(
          `keywords-${g.list}`,
        )
        if (!saved || !Array.isArray(saved.keywords))
          throw new GwgError(
            'KEYWORDS_MISSING',
            `No saved keyword list named ${g.list}.`,
          )
        keywords = [...keywords, ...saved.keywords]
      }
      groups.push({
        name: g.name,
        keywords: [
          ...new Set(
            keywords.map((k) => k.trim().toLowerCase()).filter(Boolean),
          ),
        ],
        prompts: g.prompts ?? [],
      })
    }
    const weeks = input.weeks ?? 12
    const today = isoDay(ctx.now ?? new Date())
    const firstWeek = weekOf(`${addDays(today, -(weeks - 1) * 7)}T00:00:00Z`)
    const inRange = (w: string) => w >= firstWeek

    const rankRuns = await savedReports<{
      rows?: RankPoint[]
      keywords?: RankPoint[]
    }>(store, ['search.rank-tracking', 'keywords.live-rank'])
    const rankByWeek = new Map<string, Map<string, number | null>>()
    for (const r of rankRuns) {
      const w = weekOf(r.report.generatedAt)
      if (!inRange(w)) continue
      const points = r.report.data.rows ?? r.report.data.keywords ?? []
      const m = rankByWeek.get(w) ?? new Map<string, number | null>()
      for (const p of points)
        if (p && typeof p.keyword === 'string')
          m.set(p.keyword.toLowerCase(), p.position ?? null)
      rankByWeek.set(w, m)
    }
    const aiRuns = (await savedReports<Research>(store, AI_RUN_IDS)).filter(
      (r) => !r.report.data.capture && Array.isArray(r.report.data.answers),
    )
    const aiByWeek = new Map<string, Answer[]>()
    for (const r of aiRuns) {
      const w = weekOf(r.report.generatedAt)
      if (inRange(w))
        aiByWeek.set(w, [
          ...(aiByWeek.get(w) ?? []),
          ...r.report.data.answers.filter((a) => !a.incomplete),
        ])
    }
    const promptInGroup = (prompt: string, g: Group) => {
      const p = prompt.toLowerCase()
      return (
        g.prompts.some((x) => x.toLowerCase() === p) ||
        g.keywords.some((k) => p.includes(k))
      )
    }
    const clicksByWeek = new Map<string, Map<string, number>>()
    if (input.site) {
      const w = resolveWindow(
        { startDate: firstWeek, endDate: addDays(today, -3) },
        ctx,
      )
      const f = await fetchRows(ctx, {
        site: input.site,
        window: w,
        dimensions: ['query', 'date'],
        maxRows: 25000,
      })
      reasons.push(...f.reasons)
      for (const g of groups) {
        const rows = f.rows.filter((r) => {
          const q = (r.query ?? '').toLowerCase()
          return g.keywords.some((k) => q === k || q.includes(k))
        })
        for (const [wk, list] of group(rows, (r) =>
          r.date ? weekOf(`${r.date}T00:00:00Z`) : undefined,
        )) {
          const m = clicksByWeek.get(wk) ?? new Map<string, number>()
          m.set(
            g.name,
            list.reduce((x, r) => x + r.clicks, 0),
          )
          clicksByWeek.set(wk, m)
        }
      }
    }
    const allWeeks = [
      ...new Set([
        ...rankByWeek.keys(),
        ...aiByWeek.keys(),
        ...clicksByWeek.keys(),
      ]),
    ].sort()
    const series = groups.map((g) => {
      const points = allWeeks.map((week) => {
        const ranks = rankByWeek.get(week)
        const tracked = ranks ? g.keywords.filter((k) => ranks.has(k)) : []
        const rankScore = tracked.length
          ? round(
              tracked.reduce(
                (x, k) => x + positionVisibility(ranks?.get(k) ?? null),
                0,
              ) / tracked.length,
              4,
            )
          : null
        const answers = (aiByWeek.get(week) ?? []).filter((a) =>
          promptInGroup(a.prompt, g),
        )
        const mentionRate = answers.length
          ? answers.filter((a) => a.brand?.mentioned).length / answers.length
          : null
        const typed = answers.filter((a) => a.evidence && a.mode === 'search')
        const citationRate = typed.length
          ? typed.filter((a) => a.brand?.cited).length / typed.length
          : null
        const aiScore =
          mentionRate === null || citationRate === null
            ? null
            : round((mentionRate + citationRate) / 2, 4)
        const parts = [rankScore, aiScore].filter(
          (x): x is number => x !== null,
        )
        return {
          week,
          score: parts.length
            ? round((parts.reduce((x, y) => x + y, 0) / parts.length) * 100, 1)
            : null,
          rankScore,
          trackedKeywords: tracked.length,
          aiScore,
          aiAnswers: answers.length,
          mentionRate: mentionRate === null ? null : round(mentionRate, 3),
          citationRate: citationRate === null ? null : round(citationRate, 3),
          searchClicks: input.site
            ? (clicksByWeek.get(week)?.get(g.name) ?? 0)
            : null,
        }
      })
      return { group: g.name, keywords: g.keywords.length, points }
    })
    const findings: Finding[] = []
    for (const s of series) {
      const scored = s.points.filter((p) => p.score !== null)
      const last = scored[scored.length - 1]
      const prev = scored[scored.length - 2]
      if (last && prev && (prev.score ?? 0) - (last.score ?? 0) >= 10)
        findings.push({
          code: 'share-of-voice-down',
          severity: 'review',
          url: input.site ?? s.group,
          observation: `"${s.group}" share of voice fell from ${prev.score} (week of ${prev.week}) to ${last.score} (week of ${last.week}).`,
          verify:
            'Check whether the drop comes from the rank or AI component, and whether the same keywords and prompts were measured both weeks.',
        })
    }
    const sources = {
      rank: rankByWeek.size > 0,
      ai: aiByWeek.size > 0,
      searchConsole: !!input.site,
    }
    const missing = Object.entries(sources)
      .filter(([, v]) => !v)
      .map(([k]) => k)
    if (missing.length)
      reasons.push(
        `Missing sources: ${missing.join(', ')}. Save rank results (search.rank-tracking with save, or keywords.live-rank with --save) and run ai.prompt-changes to fill them.`,
      )
    reasons.push(
      'Weeks with no saved snapshot have no score; gaps are not zero visibility. Components are only comparable week to week when the same keywords and prompts were measured.',
    )
    const result = report(
      'reporting.share-of-voice',
      {
        formula: {
          score:
            '100 x mean of the available components (rankScore, aiScore) for the group and week',
          rankScore:
            'mean over tracked keywords of visibility(position), where visibility = (21 - position) / 20 for positions 1-20 and 0 otherwise (not ranking counts as 0)',
          aiScore:
            '(brand mention rate + brand citation rate) / 2 over AI answers whose prompt belongs to the group (listed prompt, or contains a group keyword)',
          searchClicks: 'reported alongside, not part of the score',
        },
        sources,
        weeks: allWeeks,
        groups: series,
      },
      reasons,
      findings,
    )
    if (!allWeeks.length) result.coverage.status = 'unavailable'
    return result
  },
})

export const reports: ReportDefinition[] = [
  citations,
  ...linkReports,
  shareOfVoice,
]
