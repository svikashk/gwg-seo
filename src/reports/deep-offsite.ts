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
import {
  citationEvidence,
  countableAnswer,
  sourceDomain,
} from './ai-evidence.js'
import { hostOf } from './ai-html.js'
import { type Answer, llmReports, type Research } from './ai-llm.js'
import {
  checkedDestinations,
  pageKey,
  researchFields,
  reviewMentions,
  validDomain,
} from './ai-research.js'
import { assistant } from './ai-sources.js'
import { pathOnly } from './conversions.js'
import { linkReports } from './deep-offsite-links.js'
import {
  classifyPrompt,
  conflictingDomain,
  hasOverlap,
  hostOwner,
  MENTION_RULE,
  nameKey,
  ownsHost,
} from './entity-mentions.js'
import { cmp, fetchRows } from './search-lib.js'
import {
  addDays,
  day,
  daysBetween,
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
    if (
      r &&
      ids.includes(r.id) &&
      r.data &&
      typeof r.data === 'object' &&
      typeof r.generatedAt === 'string' &&
      Number.isFinite(Date.parse(r.generatedAt))
    )
      out.push({ snapshot: name, report: r })
    else if (explicit?.length)
      throw new GwgError(
        'SNAPSHOT_MISSING',
        `${name} was not found or is not a supported report snapshot.`,
      )
  }
  return out.sort(
    (a, b) =>
      Date.parse(a.report.generatedAt) - Date.parse(b.report.generatedAt) ||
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

// Keep the raw query in memory only until it has been classified. Recognize
// a short list of tracking names, never an arbitrary utm_ prefix or encoded key.
function ambiguousQuery(address: string) {
  const query = new URL(address, 'https://example.org').search.slice(1)
  if (!query) return false
  const seen = new Set<string>()
  for (const pair of query.split('&')) {
    const name = pair.split('=', 1)[0] ?? ''
    if (
      !/^(?:utm_(?:source|medium|campaign|content|term|id)|gclid|fbclid|msclkid|ref)$/.test(
        name,
      ) ||
      seen.has(name) ||
      pair.includes(';')
    )
      return true
    seen.add(name)
  }
  return false
}

function publicPrompt(prompt: string) {
  return prompt
    .replace(
      /https?:\/\/[^\s<>"']+/gi,
      (url) => publicCitation(url) ?? '[redacted]',
    )
    .replace(/\?[^\s?]*=[^\s]*/g, '')
}

function sampleKey(
  a: Pick<Answer, 'prompt' | 'sample'> & { provider: string },
) {
  return JSON.stringify([a.prompt, a.provider, a.sample ?? 1])
}
// Resolve collisions before filtering incomplete answers. Neither copy can
// establish a citation, even if the first looks valid and the second failed.
function sampleCollisions(run: Research) {
  const occupied = new Set((run.failures ?? []).filter(Boolean).map(sampleKey))
  const conflicts = new Set<string>()
  let duplicates = 0
  for (const a of run.answers) {
    if (!a) continue
    const key = sampleKey(a)
    if (occupied.has(key)) {
      conflicts.add(key)
      duplicates++
    }
    occupied.add(key)
  }
  return { conflicts, duplicates }
}
function validSample(a: Answer, repeats = 1) {
  return (
    Number.isInteger(repeats) &&
    repeats >= 1 &&
    repeats <= 10 &&
    (a.sample === undefined
      ? repeats === 1
      : Number.isInteger(a.sample) && a.sample >= 1 && a.sample <= repeats)
  )
}

// Compare saved definitions, even when an imported promptSetKey is stale.
// Treat competitor order and normalized spelling as immaterial.
function trackingScope(run: Research, domain: string) {
  const brand = { name: run.brand?.name ?? '', domain }
  const competitors = (run.competitors ?? []).map((c) => ({
    name: c?.name ?? '',
    domain: c?.domain ? hostOf(c.domain) : '',
  }))
  const entities = [brand, ...competitors]
  const signature = JSON.stringify([
    nameKey(brand.name),
    domain,
    competitors.map((c) => JSON.stringify([nameKey(c.name), c.domain])).sort(),
  ])
  return {
    brand,
    competitors,
    signature,
    ambiguous: conflictingDomain(entities),
    legacyOverlap: run.mentionRule !== MENTION_RULE && hasOverlap(entities),
    owns: (host: string) => ownsHost(host, domain, competitors),
  }
}

function citationScope(run: Research, domain: string) {
  const tracking = trackingScope(run, domain)
  const searchProviders = run.providers.filter((provider) => {
    if (run.mode === 'search') return true
    if (run.mode === 'provider-default')
      return provider === 'perplexity' || provider === 'gemini'
    return run.answers.some(
      (a) => a.provider === provider && a.mode === 'search',
    )
  })
  const expected = new Set<string>()
  const repeats = run.samples === undefined ? 1 : run.samples
  if (Number.isInteger(repeats) && repeats >= 1 && repeats <= 10)
    for (const p of run.prompts)
      for (const provider of searchProviders)
        for (let i = 1; i <= repeats; i++)
          expected.add(JSON.stringify([p.text, provider, i]))
  const { conflicts, duplicates } = sampleCollisions(run)
  const eligible = new Set<Answer>()
  let excluded = 0
  for (const a of run.answers) {
    if (!a) {
      excluded++
      continue
    }
    if (a.mode === 'model-only' && !searchProviders.includes(a.provider))
      continue
    const key = sampleKey(a)
    if (
      tracking.ambiguous ||
      !validSample(a, repeats) ||
      conflicts.has(key) ||
      !expected.has(key) ||
      !citationEvidence(a)
    ) {
      excluded++
      continue
    }
    eligible.add(a)
  }
  const signature = JSON.stringify(
    [...eligible].map((a) => [sampleKey(a), a.model]).sort(),
  )
  return {
    eligible,
    signature,
    expected: expected.size,
    excluded,
    duplicates,
    tracking,
    rule: run.mentionRule ?? 'legacy',
  }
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
    'Compare saved AI citations by host and path across prompts and providers. Check an exact targetPage against verified destinations and keep optional GA4 referral counts separate from product credit. Fresh sampling requires allowPaid: true.',
  schema: z.strictObject({
    targetPage: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        'Optional full public brand URL for exact final address checks on saved answers only. Never fetched.',
      ),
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
      'Each host and path group counts once per eligible answer. A provider annotation can be counted without a fetch. verifiedAnswers counts answers with an observed successful destination check. Verification cannot establish that a claim is accurate.',
      'Groups fold scheme, www and trailing slashes and omit parameters and fragments. Common campaign tags and ref are treated as tracking. GA4 landingPage can omit parameters. A path match cannot establish an exact URL or attribute a visit to an answer.',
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
    const targetPage = input.targetPage ? pageKey(input.targetPage) : ''
    if (
      input.targetPage &&
      (input.fresh || !targetPage || !publicCitation(targetPage))
    )
      throw new GwgError(
        'INVALID_INPUT',
        'Use targetPage with a public HTTP(S) brand address and saved snapshots only. Omit fresh.',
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
          hostOf(r.report.data.brand.domain) === requested) &&
        (!input.promptSetKey ||
          r.report.data.promptSetKey === input.promptSetKey),
    )
    const domain =
      requested || hostOf(candidates.at(-1)?.report.data.brand?.domain ?? '')
    if (!domain)
      throw new GwgError(
        'INVALID_INPUT',
        'Provide domain. The matching runs carry no brand domain.',
      )
    if (targetPage && !onDomain(targetPage, domain))
      throw new GwgError(
        'INVALID_INPUT',
        'Use a targetPage on the selected brand domain.',
      )
    const promptSetKey =
      input.promptSetKey ?? candidates.at(-1)?.report.data.promptSetKey
    const observedAt = new Set<number>()
    const usable = candidates.filter((r) => {
      if (
        r.report.data.promptSetKey !== promptSetKey ||
        (r.report.data.brand?.domain &&
          hostOf(r.report.data.brand.domain) !== domain) ||
        observedAt.has(Date.parse(r.report.generatedAt))
      )
        return false
      observedAt.add(Date.parse(r.report.generatedAt))
      return true
    })
    if (runs.length > usable.length)
      reasons.push(
        'Excluded unrelated prompt sets, duplicate observations and mismatched domains. Specify promptSetKey to select a different series.',
      )
    const scopes = usable.map((run) => citationScope(run.report.data, domain))
    const ambiguousOwners = scopes.some((s) => s.tracking.ambiguous)
    const changedOwners = scopes.some(
      (s) => s.tracking.signature !== scopes[0]?.tracking.signature,
    )
    const changedRule = scopes.some((s) => s.rule !== scopes[0]?.rule)
    if (ambiguousOwners)
      reasons.push(
        'A saved run assigns one domain to multiple tracked entities. Its answers were excluded. Use distinct hosts or track names alone.',
      )
    if (changedOwners || changedRule)
      reasons.push(
        'Saved runs use different tracked names, domains or mention rules. Compare runs with the same definitions before inferring a loss.',
      )
    if (
      targetPage &&
      scopes.some(
        (s) => !s.tracking.ambiguous && !s.tracking.owns(hostOf(targetPage)),
      )
    )
      throw new GwgError(
        'INVALID_INPUT',
        'The targetPage matches a more specific competitor domain. Use a page on the selected brand domain.',
      )
    // One GA4 window spans the whole ledger. Do not join any host that
    // belongs to a tracked competitor in one of the selected observations.
    const referralCompetitors = [
      ...new Map(
        scopes.flatMap((s) =>
          s.tracking.competitors.map((c) => [c.domain, c] as const),
        ),
      ).values(),
    ]
    notes.push(
      'The most specific configured domain receives each citation. A competitor subdomain is excluded from the parent brand and its referral join.',
    )
    let incompleteSeries =
      !scopes.length ||
      ambiguousOwners ||
      changedOwners ||
      changedRule ||
      (!!input.snapshots?.length && usable.length !== runs.length) ||
      candidates.filter((r) => r.report.data.promptSetKey === promptSetKey)
        .length !== usable.length ||
      scopes.some(
        (s) =>
          !s.expected ||
          s.expected !== s.eligible.size ||
          s.duplicates ||
          s.excluded ||
          s.signature !== scopes[0]?.signature,
      )
    const ambiguous = new Set<string>()
    const targetRuns = scopes.map(({ expected }) => ({
      expected,
      matched: 0,
      other: 0,
      unresolved: expected,
    }))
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
    const namedQuestions = new Set<string>()
    const promptBrandCited = new Map<string, boolean>()
    usable.forEach((run, index) => {
      const at = run.report.generatedAt
      const scope = scopes[index]
      if (!scope || scope.tracking.ambiguous) return
      const { tracking } = scope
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
        if (!a || a.incomplete) {
          incompleteSeries = true
          continue
        }
        if (a.mode === 'model-only') continue
        if (!a.evidence) {
          legacyLinks += a.citations?.length ?? 0
          incompleteSeries = true
          continue
        }
        if (!scope.eligible.has(a)) continue
        const checked = checkedDestinations(a, domain, tracking.competitors)
        if (!checked && a.evidence.verifiedCitations != null) {
          incompleteSeries = true
          reasons.push(
            'A saved destination check conflicted with the cited source, status or brand. Only its annotation was retained.',
          )
        }
        const targetRun = targetRuns[index]
        if (targetPage && targetRun && checked) {
          if ([...checked.resolved.values()].includes(targetPage)) {
            targetRun.matched++
            targetRun.unresolved--
          } else if (checked.complete) {
            targetRun.other++
            targetRun.unresolved--
          }
        }
        const byKey = new Map<string, string>()
        const verifiedKeys = new Set<string>()
        for (const source of a.evidence.citedSources) {
          const target = checked?.resolved.get(source.url)
          const address = target ?? source.url
          const raw = publicCitation(address)
          if (!raw) {
            incompleteSeries = true
            hiddenDestinations++
            continue
          }
          const key = urlKey(raw)
          if (ambiguousQuery(address)) ambiguous.add(key)
          byKey.set(key, raw)
          if (target) verifiedKeys.add(key)
        }
        const urls = [...byKey.values()]
        // An older parent-domain flag may have counted a competitor's
        // subdomain. Reconstruct ownership from the attached annotations.
        const brandCited = a.evidence.citedSources.some((s) =>
          tracking.owns(sourceDomain(s)),
        )
        if (
          (brandCited && !urls.some((u) => tracking.owns(hostOf(u)))) ||
          (a.brand.cited === true &&
            data.brand.domain === domain &&
            !a.evidence.citedSources.some((s) =>
              onDomain(sourceDomain(s), domain),
            ))
        ) {
          unresolvedBrandCitations++
          incompleteSeries = true
        }
        for (const raw of urls) {
          if (tracking.owns(hostOf(raw))) {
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
            if (Date.parse(at) < Date.parse(s.firstSeen)) s.firstSeen = at
            if (Date.parse(at) > Date.parse(s.lastSeen)) s.lastSeen = at
            s.perRun[index] = (s.perRun[index] ?? 0) + 1
            own.set(key, s)
            continue
          }
          const match = hostOwner(hostOf(raw), tracking.competitors)?.domain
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
        if (
          !namedQuestions.has(a.prompt) &&
          classifyPrompt(a.prompt, tracking.brand, tracking.competitors)
            .promptScope !== 'neutral'
        )
          namedQuestions.add(a.prompt)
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
    const targetVerification = targetPage
      ? {
          rule: 'http-address-v1',
          perRun: targetRuns,
          trend: targetRuns.some((run) => run.unresolved > 0)
            ? 'unknown'
            : trend(targetRuns.map((run) => run.matched)),
        }
      : undefined
    if (targetVerification) {
      notes.push(
        'Exact target comparison uses the final HTTP address including scheme, www, path, slash and query, ignoring fragments. Each answer counts once. Other requires every brand candidate to resolve. Compare the latest matched count with the mean of earlier runs.',
      )
      if (targetVerification.trend === 'unknown')
        reasons.push(
          'The exact target comparison lacks a complete, comparable set of verified answers. Check unresolved counts before interpreting a gain or loss.',
        )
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
        matchScope: 'host-path-group',
        ambiguousQuery: ambiguous.has(key),
        pathTrend: trend(s.perRun),
        trend: ambiguous.has(key) ? 'unknown' : trend(s.perRun),
        aiReferralSessions: null as number | null,
      }))
      .sort((a, b) => b.timesCited - a.timesCited || cmp(a.key, b.key))
    const ambiguousPaths = pages.filter((p) => p.ambiguousQuery).length
    if (ambiguousPaths)
      reasons.push(
        'Some cited URLs contain parameters that can select different content. Read pathTrend only as a group count. Use targetPage on saved runs to check an exact product address.',
      )
    const ownPrompts = new Set([...own.values()].flatMap((p) => [...p.prompts]))
    const competitors = [...competitorUrls.values()]
      .map((c) => ({
        url: c.url,
        domain: c.domain,
        matchScope: 'host-path-group',
        ambiguousQuery: ambiguous.has(urlKey(c.url)),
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
          observation: `The path group received ${p.timesCited} citations in earlier runs and none in the latest run.`,
          verify:
            'Re-run the same prompts a few times before concluding; check whether the page changed or a competitor page now answers the prompt.',
        })
    if (namedQuestions.size)
      notes.push(
        'The citation ledger includes named comparisons. Questions that supply tracked names or domains cannot trigger competitor-only discovery alerts.',
      )
    for (const [prompt, cited] of [...promptBrandCited].sort((a, b) =>
      cmp(a[0], b[0]),
    )) {
      if (cited || incompleteSeries || namedQuestions.has(prompt)) continue
      const rivals = competitors.filter((c) => c.prompts.includes(prompt))
      if (rivals.length)
        findings.push({
          code: 'competitor-cited-instead',
          severity: 'review',
          url: rivals[0]?.url ?? `https://${domain}/`,
          observation: `For "${publicPrompt(prompt).slice(0, 160)}", AI answers cited ${rivals
            .slice(0, 3)
            .map((r) => r.url)
            .join(', ')} and none of your pages.`,
          verify:
            'Read the cited competitor pages and compare what they answer directly with your closest page.',
        })
    }
    type ReferralJoin = {
      window: { startDate: string; endDate: string }
      withheld: { key: string; observedPathSessions: number; reason: string }[]
      withheldCount: number
      citedAndReferred: number
      citedNotReferred: string[]
      unmatchedCitations: string[]
      rowCountKnown: boolean
      limited: boolean
      excludedRows: number
      unmatchedReferrals: { landingPage: string; sessions: number }[]
      referredNotCited: { landingPage: string; sessions: number }[]
    }
    let referrals: ReferralJoin | null = null
    if (input.property && ambiguousOwners)
      reasons.push(
        'GA4 referral join withheld because a tracked domain has conflicting owners.',
      )
    if (input.property && !ambiguousOwners) {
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
        const queryPaths = new Set<string>()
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
          if (!ownsHost(host, domain, referralCompetitors)) continue
          const landing = String(r.landingPage ?? '')
          const path = pathOnly(landing)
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
          const key = urlKey(`https://${host}${path}`)
          if (ambiguousQuery(landing)) queryPaths.add(key)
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
        const withheld: ReferralJoin['withheld'] = []
        for (const [key, observedPathSessions] of sessionsByPath) {
          const reason =
            queryPaths.has(key) || ambiguous.has(key)
              ? 'ambiguous-query'
              : partial
                ? 'partial-ga4'
                : undefined
          if (!reason) continue
          withheld.push({ key, observedPathSessions, reason })
          sessionsByPath.delete(key)
        }
        if (withheld.length)
          reasons.push(
            'Kept ambiguous or incomplete GA4 path observations in referrals.withheld, separate from matches and missing rows. Only the first 100 withheld groups are listed.',
          )
        const withheldPaths = new Set(withheld.map((row) => row.key))
        const citedPaths = new Set<string>()
        for (const p of pages) {
          const path = urlKey(p.url)
          citedPaths.add(path)
          p.aiReferralSessions = sessionsByPath.get(path) ?? null
        }
        const notReferred = pages.filter(
          (p) => p.aiReferralSessions === 0 && !partial && !incompleteSeries,
        )
        const unmatched = pages.filter(
          (p) => p.aiReferralSessions === null && !withheldPaths.has(p.key),
        )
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
          limited:
            partial ||
            unmatched.length > 0 ||
            withheld.length > 0 ||
            incompleteSeries,
          withheldCount: withheld.length,
          withheld: withheld.slice(0, 100),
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
    // Preserve distinct prompts for matching, then remove URL parameters in
    // every public prompt example, including those associated with rivals.
    for (const row of [...pages, ...competitors])
      row.prompts = row.prompts.map(publicPrompt)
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
          matchScope: 'host-path-group',
          ambiguousPaths,
          unresolvedBrandCitations,
          hiddenDestinations,
          pathTrendsComparable: !incompleteSeries && usable.length >= 2,
          trendsComparable:
            !ambiguousPaths && !incompleteSeries && usable.length >= 2,
          legacyLinks,
          citations: pages.reduce((x, p) => x + p.timesCited, 0),
          promptsWithBrandCitation: [...promptBrandCited.values()].filter(
            Boolean,
          ).length,
          promptsObserved: promptBrandCited.size,
        },
        ...(targetVerification ? { targetVerification } : {}),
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
type RankPoint = {
  keyword: string
  position: number | null
  observed?: boolean
  impressions?: number
  organicResults?: number
  device?: string
  provider?: string
}
type SavedWindow = { days?: number; startDate?: string; endDate?: string }
function rankWindow(w?: SavedWindow) {
  if (!w) return null
  const valid = (value: unknown): value is string =>
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    isoDay(new Date(value)) === value
  if (!valid(w.startDate) || !valid(w.endDate) || w.endDate < w.startDate)
    return 'invalid'
  const days = daysBetween(w.startDate, w.endDate)
  return w.days !== undefined && days !== w.days
    ? 'invalid'
    : { start: w.startDate, end: w.endDate, days }
}
function phrase(text: string) {
  return (
    ' ' +
    text
      .normalize()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
      .trim() +
    ' '
  )
}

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
    domain: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .optional()
      .describe(
        'Limit snapshots to one domain without contacting Search Console',
      ),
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
        if (
          !saved ||
          !Array.isArray(saved.keywords) ||
          saved.keywords.some((k) => typeof k !== 'string')
        )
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
    const phrases = new Map(
      groups.map((g) => [
        g,
        g.keywords.map(phrase).filter((t) => t.length > 2),
      ]),
    )
    const matches = (g: Group, q: string) =>
      phrases.get(g)?.some((k) => q.includes(k))
    const weeks = input.weeks ?? 12
    const now = ctx.now ?? new Date()
    const today = isoDay(now)
    const firstWeek = weekOf(addDays(today, -(weeks - 1) * 7))
    const inRange = (stamp: string) =>
      Number.isFinite(Date.parse(stamp)) &&
      Date.parse(stamp) <= now.getTime() &&
      weekOf(stamp) >= firstWeek
    if (
      new Set(groups.map((g) => g.name.trim().toLowerCase())).size !==
        groups.length ||
      groups.some(
        (g) =>
          !g.name.trim() ||
          (!g.keywords.length && !g.prompts.some((p) => p.trim())),
      )
    )
      throw new GwgError(
        'INVALID_INPUT',
        'Use distinct topic names and at least one keyword or prompt in each group.',
      )
    const notes = [
      'Snapshot weeks begin on Monday UTC. Positions use the latest observation per keyword in each week. Scores are descriptive visibility indices, not percentages of a market or observed traffic.',
      'Only adjacent snapshot weeks with matching samples and tracked names and domains can raise a drop finding. Attribution uses the most specific configured domain. Overlapping, reversed or incomplete rank windows are excluded from alerts. Check provider and device changes separately.',
      'Clicks are sums of returned matching query rows. A missing match is unknown. Groups can overlap. A citation is provider attribution, separate from verification or referrals.',
    ]
    if ((await store.ids('snapshot-')).length > SCAN_LIMIT)
      reasons.push('Only the latest 300 local snapshots were scanned.')
    const ranks = (
      await savedReports<{
        rows?: RankPoint[]
        keywords?: RankPoint[]
        site?: string
        domain?: string
        searchType?: string
        window?: SavedWindow
        provider?: string
        device?: string
        sampleIncomplete?: boolean
        failures?: unknown[]
        skipped?: number | unknown[]
        location_code?: number
        language_code?: string
        depth?: number
      }>(store, ['search.rank-tracking', 'keywords.live-rank'])
    ).filter((r) => inRange(r.report.generatedAt))
    const runs = (await savedReports<Research>(store, AI_RUN_IDS)).filter(
      (r) =>
        inRange(r.report.generatedAt) &&
        !r.report.data.capture &&
        Array.isArray(r.report.data.answers),
    )
    const host = (s?: string) =>
      typeof s === 'string' && s ? hostOf(s.replace(/^sc-domain:/, '')) : ''
    const domains = new Set(
      [
        ...ranks.map((r) => host(r.report.data.site ?? r.report.data.domain)),
        ...runs.map((r) => host(r.report.data.brand?.domain)),
      ].filter(Boolean),
    )
    const requested = input.domain ? validDomain(input.domain) : undefined
    const propertyHost = input.site
      ? validDomain(input.site.replace(/^sc-domain:/, ''))
      : undefined
    if (requested && propertyHost && requested !== propertyHost)
      throw new GwgError(
        'INVALID_INPUT',
        'Use the same domain for snapshots and the Search Console property.',
      )
    if (!requested && !propertyHost && domains.size > 1)
      throw new GwgError(
        'INVALID_INPUT',
        'Snapshots cover multiple domains. Set domain to one host, or site for the matching Search Console property.',
      )
    const domain = requested ?? propertyHost ?? [...domains][0] ?? null
    let ignored = 0,
      missingRanks = 0,
      excluded = 0
    type Rank = {
      position: number | null
      source: string
      window: ReturnType<typeof rankWindow>
      incomplete: boolean
    }
    const rankByWeek = new Map<string, Map<string, Rank>>()
    for (const { report: r } of ranks) {
      const d = r.data
      if (
        !domain ||
        host(d.site ?? d.domain) !== domain ||
        (input.site && d.site && d.site !== input.site)
      ) {
        ignored++
        continue
      }
      const points = d.rows ?? d.keywords
      if (!Array.isArray(points)) continue
      const w = weekOf(r.generatedAt)
      const m = rankByWeek.get(w) ?? new Map<string, Rank>()
      const period = rankWindow(d.window)
      const incomplete =
        d.sampleIncomplete === true ||
        Boolean(d.failures?.length) ||
        Boolean(Array.isArray(d.skipped) ? d.skipped.length : d.skipped) ||
        period === 'invalid'
      const source = [
        r.id,
        d.site,
        d.searchType,
        period && period !== 'invalid' ? period.days : null,
        d.location_code,
        d.language_code,
        d.depth,
      ]
      for (const p of points) {
        if (!p || typeof p.keyword !== 'string') continue
        const k = p.keyword.toLowerCase().trim()
        // A shallow SERP with no match cannot establish absence from the top 20.
        const absent =
          r.id === 'keywords.live-rank' &&
          p.position === null &&
          (p.organicResults ?? 0) >= 20
        if (
          p.observed === false ||
          p.impressions === 0 ||
          p.organicResults === 0 ||
          (!absent &&
            (typeof p.position !== 'number' ||
              !Number.isFinite(p.position) ||
              p.position < 1))
        ) {
          missingRanks++
          m.delete(k)
          continue
        }
        m.set(k, {
          position: p.position,
          source: JSON.stringify([
            ...source,
            p.provider ?? d.provider,
            p.device ?? d.device,
          ]),
          window: period,
          incomplete,
        })
      }
      rankByWeek.set(w, m)
    }
    const aiByWeek = new Map<string, Answer[]>()
    const mentionRules = new Map<Answer, string>()
    const tracking = new Map<Answer, ReturnType<typeof trackingScope>>()
    let ambiguousOwners = 0,
      legacyOverlaps = 0
    const failedWeeks = new Set<string>()
    let shortRuns = 0
    let brandName: string | undefined
    for (const { report: r } of runs) {
      let d = r.data
      if (!domain || host(d.brand?.domain) !== domain) {
        ignored++
        continue
      }
      const label = nameKey(d.brand?.name ?? '')
      if (brandName && label !== brandName)
        throw new GwgError(
          'INVALID_INPUT',
          'Saved answers for this domain use multiple brand names. Use a store with one brand definition for comparable runs.',
        )
      brandName = label
      const w = weekOf(r.generatedAt)
      const answers = aiByWeek.get(w) ?? []
      // Keep failed weeks visible so an older fall does not look current.
      aiByWeek.set(w, answers)
      if (trackingScope(d, domain).ambiguous) {
        ambiguousOwners++
        failedWeeks.add(w)
        excluded += d.answers.length
        continue
      }
      try {
        d = reviewMentions(d)
      } catch {
        failedWeeks.add(w)
        excluded += d.answers.length
        continue
      }
      const scope = trackingScope(d, domain)
      if (scope.legacyOverlap) {
        legacyOverlaps++
        failedWeeks.add(w)
      }
      const { conflicts } = sampleCollisions(d)
      // Legacy weekly inputs can omit the schedule. When it exists, two
      // identically clipped weeks still cannot support a comparison.
      const prompts = d.prompts && new Set(d.prompts.map((p) => p.text))
      const providers = d.providers && new Set(d.providers)
      if (
        prompts &&
        providers &&
        (prompts.size !== d.prompts.length ||
          providers.size !== d.providers.length ||
          d.answers.length !== prompts.size * providers.size * (d.samples ?? 1))
      ) {
        failedWeeks.add(w)
        shortRuns++
      }
      for (const a of d.answers) {
        if (
          !a ||
          (prompts && !prompts.has(a.prompt)) ||
          (providers && !providers.has(a.provider)) ||
          !validSample(a, d.samples) ||
          conflicts.has(sampleKey(a)) ||
          !countableAnswer(a) ||
          typeof a.prompt !== 'string' ||
          typeof a.brand?.mentioned !== 'boolean' ||
          !['model-only', 'search'].includes(a.mode ?? '')
        ) {
          excluded++
          failedWeeks.add(w)
          continue
        }
        tracking.set(a, scope)
        mentionRules.set(a, d.mentionRule ?? 'legacy')
        answers.push(a)
      }
      if (d.failures?.length || d.skippedCalls) failedWeeks.add(w)
      excluded += (d.failures?.length ?? 0) + (d.skippedCalls ?? 0)
    }
    if (ambiguousOwners)
      reasons.push(
        `${ambiguousOwners} saved AI runs assign one domain to multiple tracked entities. Their answers were excluded. Use distinct hosts or track names alone.`,
      )
    if (legacyOverlaps)
      reasons.push(
        `${legacyOverlaps} older AI runs have overlapping labels or domains and lack complete text for rescoring. Affected mention rates and AI scores are withheld. Citation rates use the most specific configured domain.`,
      )
    if (ignored)
      notes.push(
        String(ignored) +
          ' snapshots outside the requested scope or without a linked domain were excluded.',
      )
    if (missingRanks)
      reasons.push(
        String(missingRanks) +
          ' rank observations were unknown, including missing query rows or insufficient depth.',
      )
    if (excluded)
      reasons.push(
        String(excluded) +
          ' incomplete, conflicting, failed or unobserved answer samples were excluded.',
      )
    if (shortRuns)
      reasons.push(
        `${shortRuns} saved AI runs had incomplete or inconsistent sample schedules. Weekly changes were withheld.`,
      )
    const clicksByWeek = new Map<string, Map<string, number>>()
    const endDate = addDays(today, -3)
    if (input.site && firstWeek > endDate)
      reasons.push(
        'The selected week is inside the Search Console reporting delay.',
      )
    else if (input.site) {
      try {
        const f = await fetchRows(ctx, {
          site: input.site,
          window: resolveWindow({ startDate: firstWeek, endDate }, ctx),
          dimensions: ['query', 'date'],
          maxRows: 10000,
        })
        reasons.push(...f.gaps)
        notes.push(...f.notes)
        for (const row of f.rows) {
          if (
            !row.date ||
            !row.query ||
            !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
            !Number.isFinite(Date.parse(row.date)) ||
            row.date < firstWeek ||
            row.date > endDate ||
            isoDay(new Date(row.date)) !== row.date
          )
            continue
          const q = phrase(row.query)
          const week = weekOf(row.date)
          for (const g of groups) {
            if (!matches(g, q)) continue
            const map = clicksByWeek.get(week) ?? new Map<string, number>()
            map.set(g.name, (map.get(g.name) ?? 0) + row.clicks)
            clicksByWeek.set(week, map)
          }
        }
      } catch (err) {
        reasons.push(
          'Search Console clicks unavailable (' +
            failure(err).code +
            '). Check access and quota. Saved evidence was retained.',
        )
      }
    }
    const allWeeks = [
      ...new Set([
        ...rankByWeek.keys(),
        ...aiByWeek.keys(),
        ...clicksByWeek.keys(),
      ]),
    ].sort()
    const findings: Finding[] = []
    const series = groups.map((g) => {
      let previousSignature = ''
      const definitions = new Set<string>()
      const points = allWeeks.map((week, i) => {
        const ranks = rankByWeek.get(week)
        const tracked = g.keywords.filter((k) => ranks?.has(k))
        const rankScore = tracked.length
          ? round(
              tracked.reduce(
                (s, k) =>
                  s + positionVisibility(ranks?.get(k)?.position ?? null),
                0,
              ) / tracked.length,
              4,
            )
          : null
        const answers = (aiByWeek.get(week) ?? []).filter((a) => {
          const q = phrase(a.prompt)
          return (
            g.prompts.some(
              (p) => p.trim().toLowerCase() === a.prompt.trim().toLowerCase(),
            ) || matches(g, q)
          )
        })
        const scopes = new Set(answers.map((a) => tracking.get(a)?.signature))
        for (const scope of scopes) if (scope) definitions.add(scope)
        const mixed = scopes.size > 1
        const rules = new Set(answers.map((a) => mentionRules.get(a)))
        const mentionRule =
          rules.size > 1 ? 'mixed' : (rules.values().next().value ?? null)
        const mentionRate =
          answers.length &&
          rules.size === 1 &&
          !mixed &&
          !answers.some((a) => tracking.get(a)?.legacyOverlap)
            ? answers.filter((a) => a.brand.mentioned).length / answers.length
            : null
        const typed = answers.filter(
          (a) =>
            Array.isArray(a.evidence?.citedSources) &&
            a.evidence.citedSources.every((s) => typeof s?.url === 'string') &&
            citationEvidence(a),
        )
        const citationRate =
          typed.length && typed.length === answers.length && !mixed
            ? typed.filter((a) =>
                a.evidence?.citedSources.some((s) =>
                  tracking.get(a)?.owns(sourceDomain(s)),
                ),
              ).length / typed.length
            : null
        const aiScore =
          mentionRate !== null && citationRate !== null
            ? round((mentionRate + citationRate) / 2, 4)
            : null
        const parts = [rankScore, aiScore].filter(
          (x): x is number => x !== null,
        )
        const signature = JSON.stringify([
          tracked.map((k) => [k, ranks?.get(k)?.source]),
          aiScore !== null,
          mentionRule,
          [...scopes].sort(),
          answers
            .map((a) => JSON.stringify([sampleKey(a), a.model, a.mode]))
            .sort(),
        ])
        const prior = rankByWeek.get(addDays(week, -7))
        const incompleteRanks = tracked.some(
          (k) => ranks?.get(k)?.incomplete || prior?.get(k)?.incomplete,
        )
        const overlappingRanks = tracked.some((k) => {
          const current = ranks?.get(k)?.window
          const previous = prior?.get(k)?.window
          return Boolean(
            current &&
              previous &&
              current !== 'invalid' &&
              previous !== 'invalid' &&
              current.start <= previous.end,
          )
        })
        const comparableToPrevious =
          !mixed &&
          mentionRule !== 'mixed' &&
          !incompleteRanks &&
          !overlappingRanks &&
          !!i &&
          !!parts.length &&
          !failedWeeks.has(week) &&
          !failedWeeks.has(addDays(week, -7)) &&
          addDays(week, -7) === allWeeks[i - 1] &&
          signature === previousSignature
        previousSignature = signature
        return {
          week,
          score: parts.length
            ? round((parts.reduce((s, v) => s + v, 0) * 100) / parts.length, 1)
            : null,
          rankScore,
          trackedKeywords: tracked.length,
          aiScore,
          aiAnswers: answers.length,
          citationSamples: typed.length,
          mentionRule,
          mentionRate: mentionRate === null ? null : round(mentionRate, 3),
          citationRate: citationRate === null ? null : round(citationRate, 3),
          searchClicks: clicksByWeek.get(week)?.get(g.name) ?? null,
          comparableToPrevious,
          incompleteRanks,
          overlappingRanks,
        }
      })
      const last = points.at(-1),
        prev = points.at(-2)
      if (
        domain &&
        last?.comparableToPrevious &&
        last.score !== null &&
        prev?.score != null &&
        prev.score - last.score >= 10
      ) {
        findings.push({
          code: 'share-of-voice-down',
          severity: 'review',
          url: `https://${domain}/`,
          observation:
            '"' +
            g.name +
            '" visibility fell from ' +
            prev.score +
            ' (week of ' +
            prev.week +
            ') to ' +
            last.score +
            ' (week of ' +
            last.week +
            ') across ' +
            last.trackedKeywords +
            ' keywords and ' +
            last.aiAnswers +
            ' answers per week.',
          verify:
            'Compare the rank and AI components separately. Check sampling variation and overlapping date ranges before changing the page.',
        })
      }
      if (
        points.some((p) => p.mentionRule === 'mixed') ||
        new Set(points.map((p) => p.mentionRule).filter(Boolean)).size > 1
      )
        reasons.push(
          'Different mention rules in saved answers. Mixed weeks have no mention rate or AI score. Changes across rules are withheld.',
        )
      if (definitions.size > 1)
        reasons.push(
          `Tracked competitor definitions changed for ${g.name}. Mixed weeks have no AI rates. Compare adjacent weeks with matching names and domains.`,
        )
      if (points.some((p) => p.incompleteRanks))
        reasons.push(
          `Rank samples for ${g.name} include failed or incomplete observations. Affected changes are withheld.`,
        )
      if (points.some((p) => p.overlappingRanks))
        reasons.push(
          `Rank windows for ${g.name} overlap or run backwards. Compare separate date ranges before acting.`,
        )
      if (points.some((p) => p.aiAnswers && p.citationRate === null))
        reasons.push(
          'Citation coverage is incomplete for ' +
            g.name +
            '. The AI component is withheld for affected weeks.',
        )
      return { group: g.name, keywords: g.keywords.length, points }
    })
    const sources = {
      rank: series.some((s) => s.points.some((p) => p.rankScore !== null)),
      ai: series.some((s) => s.points.some((p) => p.aiAnswers > 0)),
      searchConsole: clicksByWeek.size > 0,
    }
    const missing = Object.entries(sources)
      .filter(([, v]) => !v)
      .map(([k]) => k)
    if (missing.length)
      reasons.push(
        'Missing sources: ' +
          missing.join(', ') +
          '. Check saved observations, the domain and the topic terms. Search Console clicks require site.',
      )
    const result = report(
      'reporting.share-of-voice',
      {
        domain,
        formula: {
          score:
            '100 x mean of the available rankScore and aiScore components. Check comparableToPrevious before comparing.',
          rankScore:
            'Mean of (21 - position) / 20 for positions 1 to 20 and zero below the top 20. Unknown positions are excluded.',
          aiScore:
            'Mean of mention and citation rates. Requires attributed citation evidence on every included answer. Prompts match exactly or contain a keyword phrase.',
          searchClicks:
            'Matching returned queries only. Clicks are separate from the visibility score.',
        },
        sources,
        weeks: allWeeks,
        groups: series,
      },
      reasons,
      findings,
      notes,
    )
    if (!Object.values(sources).some(Boolean))
      result.coverage.status = 'unavailable'
    return result
  },
})

export const reports: ReportDefinition[] = [
  citations,
  ...linkReports,
  shareOfVoice,
]
