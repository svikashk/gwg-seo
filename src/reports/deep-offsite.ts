import { z } from 'zod'
import { ga4Rows } from '../google.js'
import { type Finding, GwgError, type Report, report } from '../model.js'
import type { LocalStore } from '../store.js'
import { hostOf } from './ai-html.js'
import { type Answer, llmReports, type Research } from './ai-llm.js'
import { linkReports } from './deep-offsite-links.js'
import { assistant } from './search.js'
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

const AI_RUN_IDS = ['ai.mention-research', 'ai.prompt-observations']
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
function pathOf(value: string) {
  try {
    return (
      new URL(value, 'https://placeholder.invalid').pathname.replace(
        /\/+$/,
        '',
      ) || '/'
    )
  } catch {
    return '/'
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
  (r) => r.id === 'ai.prompt-observations',
) as ReportDefinition

const competitorInput = z.union([
  z.string().min(1).max(120),
  z.strictObject({
    name: z.string().min(1).max(120),
    domain: z.string().max(253).optional(),
  }),
])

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
        'Saved ai.mention-research / ai.prompt-observations snapshots; default: all saved runs',
      ),
    fresh: z
      .strictObject({
        brand: z.string().min(1).max(120),
        domain: z.string().max(253).optional(),
        category: z.string().max(200).optional(),
        competitors: z.array(competitorInput).max(10).optional(),
        prompts: z.array(z.string().min(3).max(1000)).max(25).optional(),
        providers: z
          .array(z.enum(['openai', 'anthropic', 'perplexity']))
          .min(1)
          .max(3)
          .optional(),
      })
      .optional()
      .describe(
        'Run ai.prompt-observations first (paid, saved) and include it',
      ),
    allowPaid: z.boolean().optional(),
    property: property.optional().describe('GA4 property for referral join'),
    startDate: day.optional().describe('GA4 window start (default 28 days)'),
    endDate: day.optional(),
  }),
  run: async (input, ctx) => {
    const store = requireStore(ctx)
    const reasons = [
      'AI answers vary between runs, accounts and model versions; citation counts are samples from the saved runs, not a measure of all AI traffic.',
    ]
    let freshSnapshot: string | undefined
    if (input.fresh) {
      const parsed = promptObservations.schema.parse({
        ...input.fresh,
        allowPaid: input.allowPaid,
      })
      const fresh = await promptObservations.run(parsed, ctx)
      freshSnapshot = (fresh.data as { savedSnapshot?: string }).savedSnapshot
      reasons.push(
        `Included a fresh paid run (${freshSnapshot ?? 'not saved'}).`,
      )
    }
    const explicit = input.snapshots?.length
      ? [...input.snapshots, ...(freshSnapshot ? [freshSnapshot] : [])]
      : undefined
    const runs = await savedReports<Research>(store, AI_RUN_IDS, explicit)
    const usable = runs.filter((r) => Array.isArray(r.report.data.answers))
    const domain = input.domain
      ? hostOf(input.domain)
      : (usable.map((r) => r.report.data.brand?.domain).find(Boolean) ?? '')
    if (!domain)
      throw new GwgError(
        'INVALID_INPUT',
        'Provide domain; the saved runs carry no brand domain.',
      )
    type Seen = {
      url: string
      prompts: Set<string>
      providers: Set<string>
      firstSeen: string
      lastSeen: string
      perRun: number[]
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
      for (const a of run.report.data.answers as Answer[]) {
        const urls = [...new Set((a.citations ?? []).map(String))]
        let brandCited = false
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
            }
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
    const trend = (perRun: number[]) => {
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
        trend: trend(s.perRun),
        aiReferralSessions: null as number | null,
      }))
      .sort((a, b) => b.timesCited - a.timesCited || cmp(a.key, b.key))
    const ownPrompts = new Set(pages.flatMap((p) => p.prompts))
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
      if (cited) continue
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
      referredNotCited: { landingPage: string; sessions: number }[]
    } | null = null
    if (input.property) {
      const today = isoDay(ctx.now ?? new Date())
      const endDate = input.endDate ?? addDays(today, -1)
      const startDate = input.startDate ?? addDays(endDate, -27)
      if (startDate > endDate)
        throw new GwgError(
          'INVALID_DATE',
          'startDate must be on or before endDate.',
        )
      const g = await ga4Rows(
        input.property,
        {
          dateRanges: [{ startDate, endDate }],
          dimensions: [
            { name: 'sessionSource' },
            { name: 'landingPagePlusQueryString' },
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
      const sessionsByPath = new Map<string, number>()
      for (const r of g.rows) {
        if (!assistant(String(r.sessionSource ?? ''))) continue
        const p = pathOf(String(r.landingPagePlusQueryString ?? ''))
        sessionsByPath.set(p, (sessionsByPath.get(p) ?? 0) + Number(r.sessions))
      }
      const citedPaths = new Set<string>()
      for (const p of pages) {
        const path = pathOf(p.url)
        citedPaths.add(path)
        p.aiReferralSessions = sessionsByPath.get(path) ?? 0
      }
      const notReferred = pages.filter((p) => !p.aiReferralSessions)
      for (const p of notReferred.slice(0, 20))
        findings.push({
          code: 'cited-not-referred',
          severity: 'review',
          url: p.url,
          observation: `Cited ${p.timesCited} times in AI answers but received no AI-assistant referral sessions in GA4 for ${startDate} to ${endDate}.`,
          verify:
            'Many assistant clicks arrive without a referrer; check the page is linkable and its answer invites a click before treating this as zero traffic.',
        })
      referrals = {
        window: { startDate, endDate },
        citedAndReferred: pages.length - notReferred.length,
        citedNotReferred: notReferred.map((p) => p.url),
        referredNotCited: [...sessionsByPath]
          .filter(([p]) => !citedPaths.has(p))
          .map(([landingPage, sessions]) => ({ landingPage, sessions }))
          .sort(
            (a, b) =>
              b.sessions - a.sessions || cmp(a.landingPage, b.landingPage),
          )
          .slice(0, 100),
      }
      reasons.push(
        'GA4 referral sessions are a lower bound: many assistant clicks carry no referrer and appear as direct traffic.',
      )
    }
    if (!usable.length)
      reasons.push(
        'No saved AI mention runs were found. Run ai.prompt-observations (saves automatically) or pass fresh with allowPaid: true.',
      )
    const result = report(
      'ai.citations',
      {
        domain,
        runs: usable.map((r) => ({
          snapshot: r.snapshot,
          report: r.report.id,
          generatedAt: r.report.generatedAt,
          answers: r.report.data.answers.length,
        })),
        summary: {
          pagesCited: pages.length,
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
    )
    if (!usable.length) result.coverage.status = 'unavailable'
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
    'Weekly share-of-voice trend per topic group, combining saved rank snapshots (search.rank-tracking, keywords.rank-check), saved AI mention runs, and optionally Search Console clicks. Uses whichever sources are saved and names the missing ones. The score formula is in the output.',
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
    }>(store, ['search.rank-tracking', 'keywords.rank-check'])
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
      (r) => Array.isArray(r.report.data.answers),
    )
    const aiByWeek = new Map<string, Answer[]>()
    for (const r of aiRuns) {
      const w = weekOf(r.report.generatedAt)
      if (inRange(w))
        aiByWeek.set(w, [...(aiByWeek.get(w) ?? []), ...r.report.data.answers])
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
        const citationRate = answers.length
          ? answers.filter((a) => a.brand?.cited).length / answers.length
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
        `Missing sources: ${missing.join(', ')}. Save rank results (search.rank-tracking with save, or keywords.rank-check with --save) and run ai.prompt-observations to fill them.`,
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
