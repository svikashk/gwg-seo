import { type Finding, GwgError } from '../model.js'
import { assistant } from './ai-sources.js'
import {
  comparePipeline,
  type SearchPoint,
  summarizeExposure,
} from './crm-exposure.js'
import { fitIndustry, normalizeFitIndustries } from './fit-industries.js'
import { cmp, finding } from './search-lib.js'
import { ratio, round } from './shared.js'

/*
 * Pure aggregation of HubSpot contacts, their associated deals, and optional
 * Search Console clicks into leads, pipeline and revenue per landing page and
 * per original source. No network or credentials: the same function runs in
 * the CLI, MCP and a browser. Output holds counts and amounts only; contact
 * ids are used for joins and never returned.
 */

/** Lifecycle stages counted as "reached", in funnel order. */
export const CRM_STAGES = [
  ['lead', 'lead'],
  ['mql', 'marketingqualifiedlead'],
  ['sql', 'salesqualifiedlead'],
  ['opportunity', 'opportunity'],
  ['customer', 'customer'],
] as const
type StageKey = (typeof CRM_STAGES)[number][0]

/** Contact properties the reports request. No names, emails or phones. */
export const CRM_CONTACT_PROPERTIES = [
  'createdate',
  'hs_analytics_source',
  'hs_analytics_source_data_1',
  'hs_analytics_first_url',
  'hs_analytics_first_referrer',
  'lifecyclestage',
  ...CRM_STAGES.map(([, v]) => `hs_lifecyclestage_${v}_date`),
]
export const CRM_DEAL_PROPERTIES = [
  'amount',
  'dealstage',
  'hs_is_closed',
  'hs_is_closed_won',
  'deal_currency_code',
  'createdate',
  'closedate',
]

const RANK: Record<string, number> = {
  subscriber: 0,
  lead: 1,
  marketingqualifiedlead: 2,
  salesqualifiedlead: 3,
  opportunity: 4,
  customer: 5,
  evangelist: 6,
}

type Props = Record<string, string | null | undefined>
export type CrmRecord = { id: string; properties: Props }
export type PageEvidence = {
  page: string
  clicks: number
  impressions?: number
  position?: number
}
export type CrmPipelineInput = {
  contacts: CrmRecord[]
  deals: CrmRecord[]
  contactDeals: Record<string, string[]>
  clicks?: PageEvidence[]
  previousPages?: PageEvidence[]
  aiOnly?: boolean
  organicOnly?: boolean
  attribution?: 'first-contact' | 'last-contact'
  qualifiedStage?: StageKey
  icpIndustries?: string[]
  grossMarginPct?: number
  investments?: { page: string; amount: number; currency: string }[]
  currency?: string
  limit?: number
  minClicks?: number
  incompleteContacts?: boolean
  incompleteAssociations?: boolean
  incompleteDeals?: boolean
  incompleteSearch?: boolean
  comparisonRequested?: boolean
}

type Group = {
  contacts: number
  stages: Record<StageKey, number>
  qualified: number
  qualificationUnknown: number
  icpMatches: number
  icpUnknown: number
  qualifiedIcp: number
  qualifiedIcpUnknown: number
  associated: Set<string>
  deals: number
  openDeals: number
  closedWonDeals: number
  closedLostDeals: number
  unknownStatusDeals: number
  openPipeline: number
  closedWonRevenue: number
  qualifiedOpenPipeline: number
  qualifiedWonRevenue: number
  unpricedOpen: number
  unpricedWon: number
}

const emptyGroup = (): Group => ({
  contacts: 0,
  stages: { lead: 0, mql: 0, sql: 0, opportunity: 0, customer: 0 },
  qualified: 0,
  qualificationUnknown: 0,
  icpMatches: 0,
  icpUnknown: 0,
  qualifiedIcp: 0,
  qualifiedIcpUnknown: 0,
  associated: new Set(),
  deals: 0,
  openDeals: 0,
  closedWonDeals: 0,
  closedLostDeals: 0,
  unknownStatusDeals: 0,
  openPipeline: 0,
  closedWonRevenue: 0,
  qualifiedOpenPipeline: 0,
  qualifiedWonRevenue: 0,
  unpricedOpen: 0,
  unpricedWon: 0,
})

const UNKNOWN = '(unknown)'
// Do not surface credentials, parameters, raw source drilldowns, or obvious
// personal/token paths in findings or aggregates. Exclude these from joins.
function pageKey(raw?: string | null) {
  if (!raw || raw.length > 4096) return UNKNOWN
  try {
    const u = new URL(raw)
    if (!/^https?:$/.test(u.protocol) || u.username || u.password)
      return UNKNOWN
    const path = u.pathname.replace(/\/+$/, '') || '/'
    if (
      /@|%|\p{Cc}|\d{7,}|[a-z0-9]{32,}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|\/(?:private|users?|members?|reset|invite|unsubscribe|token|accounts?|checkout|orders?)(?:\/|$)/iu.test(
        decodeURIComponent(path),
      )
    )
      return UNKNOWN
    return u.host + path
  } catch {
    return UNKNOWN
  }
}
function splitKey(key: string) {
  if (key === UNKNOWN) return { host: null, path: UNKNOWN }
  const i = key.indexOf('/')
  return { host: key.slice(0, i), path: key.slice(i) }
}

export function landingPath(raw: string | null | undefined): string {
  return splitKey(pageKey(raw)).path
}
/** HubSpot's original source value for AI assistants (AI Referrals). */
const isAiSourceValue = (v: string) => /^AI[_ ]?REFERRALS?$/i.test(v)

/**
 * Which AI assistant a contact's first touch points to, from the first
 * referrer, the utm_source on the first URL, the source drill-down, or
 * HubSpot's own AI Referrals source. Undefined when nothing indicates AI.
 */
function assistantHost(value?: string | null) {
  if (!value) return undefined
  try {
    const u = new URL(value.includes('://') ? value : `https://${value}`)
    if (!/^https?:$/.test(u.protocol) || u.username || u.password)
      return undefined
    // Product, developer and corporate pages are not ChatGPT conversations.
    if (
      /(^|\.)openai\.com$/i.test(u.hostname) &&
      u.hostname !== 'chat.openai.com'
    )
      return undefined
    return assistant(u.hostname)
  } catch {
    return undefined
  }
}
function aiSignal(p: Props) {
  const referrer = assistantHost(p.hs_analytics_first_referrer)
  if (referrer) return { name: referrer, via: 'referrer' }
  try {
    const utm = new URL(p.hs_analytics_first_url ?? '').searchParams.get(
      'utm_source',
    )
    const fromUtm = assistantHost(utm)
    if (fromUtm) return { name: fromUtm, via: 'utm' }
  } catch {}
  const drill = assistantHost(p.hs_analytics_source_data_1)
  if (drill) return { name: drill, via: 'drilldown' }
  if (isAiSourceValue(p.hs_analytics_source ?? ''))
    return { name: 'AI referral (unspecified)', via: 'source' }
  return undefined
}

export function aiAssistantOf(p: Props): string | undefined {
  return aiSignal(p)?.name
}

// Date.parse accepts placeholders such as "0" and rolls invalid calendar
// dates into the following month. Neither establishes a reached stage.
function stageDate(value?: string | null) {
  const raw = value?.trim()
  if (!raw) return false
  if (/^[1-9]\d{12}$/.test(raw)) return true
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/.test(
      raw,
    ) ||
    !Number.isFinite(Date.parse(raw))
  )
    return false
  const date = raw.slice(0, 10)
  return new Date(date).toISOString().slice(0, 10) === date
}

function reached(p: Props, rank: number): Set<StageKey> {
  const out = new Set<StageKey>()
  for (const [key, value] of CRM_STAGES)
    if (
      stageDate(p[`hs_lifecyclestage_${value}_date`]) ||
      rank >= (RANK[value] ?? 99)
    )
      out.add(key)
  return out
}

const SOURCES = new Set([
  'ORGANIC_SEARCH',
  'PAID_SEARCH',
  'PAID_SOCIAL',
  'SOCIAL_MEDIA',
  'SOCIAL',
  'DIRECT_TRAFFIC',
  'REFERRALS',
  'EMAIL_MARKETING',
  'OTHER_CAMPAIGNS',
  'OFFLINE',
  'AI_REFERRAL',
  'AI_REFERRALS',
  'OTHER',
])
function sourceOf(p: Props) {
  const s = p.hs_analytics_source?.trim().toUpperCase().replaceAll(' ', '_')
  return !s ? '(none)' : SOURCES.has(s) ? s : 'OTHER'
}

type SearchAggregate = {
  clicks: number
  impressions: number
  weighted: number
  missing: boolean
  variants: number
}
function point(row?: SearchAggregate): SearchPoint | null {
  if (
    !row ||
    row.missing ||
    !Number.isSafeInteger(row.impressions) ||
    !Number.isSafeInteger(row.clicks) ||
    !Number.isFinite(row.weighted)
  )
    return null
  return {
    clicks: row.clicks,
    impressions: row.impressions,
    position: round(row.weighted / row.impressions),
    variants: row.variants,
  }
}
function byPage(rows: PageEvidence[] | undefined) {
  const map = new Map<string, SearchAggregate>()
  let skipped = 0
  const seen = new Set<string>()
  for (const r of rows ?? []) {
    const key = pageKey(r.page)
    if (key === UNKNOWN) {
      skipped++
      continue
    }
    // Fragments, default ports and host case do not create another page.
    const identity = new URL(r.page)
    identity.hash = ''
    if (seen.has(identity.href))
      throw new GwgError(
        'INVALID_INPUT',
        'Supply a single aggregated search row per URL per time window.',
      )
    seen.add(identity.href)
    if (!Number.isSafeInteger(r.clicks) || r.clicks < 0) {
      skipped++
      continue
    }
    const row = map.get(key) ?? {
      clicks: 0,
      impressions: 0,
      weighted: 0,
      missing: false,
      variants: 0,
    }
    row.variants++
    row.clicks += r.clicks
    if (
      r.impressions &&
      Number.isSafeInteger(r.impressions) &&
      r.impressions >= r.clicks &&
      r.impressions > 0 &&
      r.position &&
      Number.isFinite(r.position) &&
      r.position >= 1
    ) {
      row.impressions += r.impressions
      row.weighted += r.impressions * r.position
    } else row.missing = true
    map.set(key, row)
  }
  return { map, skipped }
}
function records(rows: CrmRecord[]) {
  const map = new Map(rows.map((r) => [r.id, r]))
  if (map.size !== rows.length)
    throw new GwgError(
      'INVALID_INPUT',
      'Use unique contact IDs and unique deal IDs in each export.',
    )
  return map
}

export function analyzeCrmPipeline(input: CrmPipelineInput) {
  const limit = input.limit ?? 50
  const reasons: string[] = []
  const findings: Finding[] = []
  const attribution = input.attribution ?? 'first-contact'
  const qualifiedStage = input.qualifiedStage ?? 'sql'
  const industries = new Set(
    input.icpIndustries?.length
      ? normalizeFitIndustries(input.icpIndustries)
      : [],
  )
  const all = [...records(input.contacts).values()].map((c) => ({
    c,
    ai: aiSignal(c.properties),
    source: sourceOf(c.properties),
    created: Date.parse(c.properties.createdate ?? ''),
    ids: [
      ...new Set(
        Object.hasOwn(input.contactDeals, c.id) ? input.contactDeals[c.id] : [],
      ),
    ],
  }))
  const contacts = all.filter(
    (t) =>
      (!input.aiOnly || t.ai) &&
      (!input.organicOnly || t.source === 'ORGANIC_SEARCH'),
  )
  const dealById = records(input.deals)
  // Assign once across the WHOLE cohort before filtering by acquisition channel.
  const links = new Map<string, typeof all>()
  for (const t of all)
    for (const id of t.ids) {
      const rows = links.get(id) ?? []
      rows.push(t)
      links.set(id, rows)
    }
  const owner = new Map<string, string>()
  let shared = 0,
    unresolved = 0,
    missing = 0
  const codes = new Map<string, number>()
  const selected = new Set(contacts.map((t) => t.c.id))
  for (const [id, rows] of links) {
    if (!rows.some((t) => selected.has(t.c.id))) continue
    const d = dealById.get(id)
    if (!d) {
      missing++
      continue
    }
    if (rows.length > 1) {
      shared++
      if (rows.some((t) => !Number.isFinite(t.created))) {
        unresolved++
        continue
      }
      rows.sort(
        (a, b) =>
          (attribution === 'first-contact'
            ? a.created - b.created
            : b.created - a.created) || cmp(a.c.id, b.c.id),
      )
    }
    const winner = rows[0]
    if (!winner || !selected.has(winner.c.id)) continue
    owner.set(id, winner.c.id)
    const code = d.properties.deal_currency_code?.toUpperCase()
    if (code && /^[A-Z]{3}$/.test(code))
      codes.set(code, (codes.get(code) ?? 0) + 1)
  }
  const currency =
    input.currency?.toUpperCase() ??
    [...codes].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0]?.[0] ??
    null
  const incompleteContacts = !!input.incompleteContacts
  const incompleteDeals = !!(
    incompleteContacts ||
    input.incompleteAssociations ||
    input.incompleteDeals ||
    missing ||
    unresolved
  )
  const byPath = new Map<string, Group>(),
    byConversion = new Map<string, Group>(),
    byOrganic = new Map<string, Group>(),
    bySource = new Map<string, Group>(),
    byKeyword = new Map<string, Group>(),
    byAssistant = new Map<string, Group>()
  const total = emptyGroup()
  const signals = { referrer: 0, utm: 0, drilldown: 0, source: 0 }
  function add(map: Map<string, Group>, key: string) {
    const g = map.get(key) ?? emptyGroup()
    map.set(key, g)
    return g
  }
  let aiSourceMismatch = 0,
    otherCurrencyDeals = 0
  for (const { c, ai, source, ids } of contacts) {
    const p = c.properties,
      key = pageKey(p.hs_analytics_first_url)
    const groups = [total, add(byPath, key), add(bySource, source)]
    const converted = pageKey(p.conversion_page)
    if (converted !== UNKNOWN) groups.push(add(byConversion, converted))
    if (p.keyword_group && /^[a-z][a-z0-9-]{0,47}$/.test(p.keyword_group))
      groups.push(add(byKeyword, p.keyword_group))
    if (source === 'ORGANIC_SEARCH') groups.push(add(byOrganic, key))
    if (ai) {
      groups.push(add(byAssistant, ai.name))
      signals[ai.via as keyof typeof signals]++
      if (!isAiSourceValue(p.hs_analytics_source ?? '')) aiSourceMismatch++
    }
    const current = p.lifecyclestage?.trim().toLowerCase() ?? ''
    const rank = Object.hasOwn(RANK, current) ? (RANK[current] ?? -1) : -1
    const stages = reached(p, rank)
    const qualified = stages.has(qualifiedStage)
    const unknownStage = !qualified && rank < 0
    const industry = industries.size ? fitIndustry(p.industry) : undefined
    const unknownIndustry = industry === undefined
    const match = !unknownIndustry && industries.has(industry)
    // If one criterion fails, the other cannot turn this into a fit.
    // A contact missing both labels belongs in the uncertainty count once.
    const possibleFit = unknownIndustry
      ? qualified || unknownStage
      : match && unknownStage
    for (const g of groups) {
      g.contacts++
      for (const stage of stages) g.stages[stage]++
      if (qualified) g.qualified++
      if (unknownStage) g.qualificationUnknown++
      if (industries.size && unknownIndustry) g.icpUnknown++
      if (possibleFit && industries.size) g.qualifiedIcpUnknown++
      if (match) {
        g.icpMatches++
        if (qualified) g.qualifiedIcp++
      }
      for (const id of ids) g.associated.add(id)
    }
    for (const id of ids) {
      if (owner.get(id) !== c.id) continue
      const dp = dealById.get(id)?.properties
      if (!dp) continue
      const code = dp.deal_currency_code?.toUpperCase()
      if (code && code !== currency) otherCurrencyDeals++
      const validAmount =
        currency &&
        code === currency &&
        /^-?\d+(?:\.\d+)?$/.test(dp.amount?.trim() ?? '') &&
        Number.isSafeInteger(Math.round(Number(dp.amount) * 100))
      const amount = validAmount ? Number(dp.amount) : 0
      const won = dp.hs_is_closed_won === 'true' || dp.dealstage === 'closedwon'
      const lost =
        dp.dealstage === 'closedlost' ||
        (dp.hs_is_closed === 'true' && dp.hs_is_closed_won === 'false')
      const open = dp.hs_is_closed === 'false'
      for (const g of groups) {
        g.deals++
        if (won && !lost && !open) {
          g.closedWonDeals++
          if (!validAmount) g.unpricedWon++
          g.closedWonRevenue += amount
          if (qualified) g.qualifiedWonRevenue += amount
        } else if (lost && !won && !open) g.closedLostDeals++
        else if (open && !won && !lost) {
          g.openDeals++
          if (!validAmount) g.unpricedOpen++
          g.openPipeline += amount
          if (qualified) g.qualifiedOpenPipeline += amount
        } else g.unknownStatusDeals++
      }
    }
  }

  function shape(g: Group) {
    const {
      associated,
      icpMatches,
      icpUnknown,
      qualifiedIcp,
      qualifiedIcpUnknown,
      ...fields
    } = g
    const unknown =
      incompleteDeals || !contacts.length || g.unknownStatusDeals > 0
    const openUnknown = unknown || g.unpricedOpen > 0
    const wonUnknown = unknown || g.unpricedWon > 0
    return {
      ...fields,
      ...(industries.size
        ? { icpMatches, icpUnknown, qualifiedIcp, qualifiedIcpUnknown }
        : {}),
      associatedDeals: associated.size,
      openPipeline: openUnknown ? null : round(g.openPipeline),
      closedWonRevenue: wonUnknown ? null : round(g.closedWonRevenue),
      qualifiedOpenPipeline:
        openUnknown || g.qualificationUnknown
          ? null
          : round(g.qualifiedOpenPipeline),
      qualifiedWonRevenue:
        wonUnknown || g.qualificationUnknown
          ? null
          : round(g.qualifiedWonRevenue),
      ...(openUnknown || wonUnknown
        ? {
            observedAmounts: {
              open: g.openDeals > g.unpricedOpen ? round(g.openPipeline) : null,
              won:
                g.closedWonDeals > g.unpricedWon
                  ? round(g.closedWonRevenue)
                  : null,
            },
          }
        : {}),
    }
  }
  const search = byPage(input.clicks),
    previous = byPage(input.previousPages)
  const joined = !!input.clicks
  const unknown = byPath.get(UNKNOWN)?.contacts ?? 0
  const margin = input.grossMarginPct
  if (
    margin !== undefined &&
    (!Number.isFinite(margin) ||
      margin < 0 ||
      margin > 100 ||
      !input.investments?.length)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use a gross margin of 0 to 100 with a nonempty investment list.',
    )
  const costs = new Map<string, number>()
  const excludedCosts = new Set<string>()
  let unmatchedCosts = 0
  for (const item of input.investments ?? []) {
    const key = pageKey(item.page)
    if (
      key === UNKNOWN ||
      !byPath.has(key) ||
      item.currency !== currency ||
      !(item.amount > 0) ||
      !Number.isFinite(item.amount) ||
      round(item.amount) <= 0 ||
      !Number.isSafeInteger(Math.round(item.amount * 100))
    ) {
      excludedCosts.add(key)
      unmatchedCosts++
      continue
    }
    costs.set(key, (costs.get(key) ?? 0) + item.amount)
  }
  for (const key of excludedCosts) costs.delete(key)
  const seenHosts = new Set([...byPath.keys()].map((k) => splitKey(k).host))
  const requested = !!input.previousPages || !!input.comparisonRequested
  const reviewing = requested && !input.aiOnly
  const incompleteSearch =
    !!input.incompleteSearch ||
    search.skipped > 0 ||
    previous.skipped > 0 ||
    (reviewing && (!input.clicks || !input.previousPages)) ||
    (joined && !search.map.size) ||
    (!!input.previousPages && !previous.map.size)
  const comparable = !incompleteSearch && !incompleteContacts && !input.aiOnly

  const per1k = (g: Group, c: number) => {
    const s = shape(g)
    return {
      contacts: round((g.contacts / c) * 1000),
      sqls: g.qualificationUnknown ? null : round((g.stages.sql / c) * 1000),
      pipeline:
        s.openPipeline === null || s.closedWonRevenue === null
          ? null
          : round(((s.openPipeline + s.closedWonRevenue) / c) * 1000),
      revenue:
        s.closedWonRevenue === null
          ? null
          : round((s.closedWonRevenue / c) * 1000),
    }
  }
  const pathKeys = new Set([
    ...byPath.keys(),
    ...(comparable && contacts.length && !unknown && !incompleteDeals
      ? [...search.map.keys()].filter((k) => seenHosts.has(splitKey(k).host))
      : []),
  ])
  const landingPages = [...pathKeys].map((key) => {
    const g = byPath.get(key) ?? emptyGroup()
    const organic = byOrganic.get(key) ?? emptyGroup()
    const current = search.map.get(key),
      before = previous.map.get(key)
    const ref = splitKey(key)
    const atRisk = shape(organic).qualifiedOpenPipeline
    const comparison =
      reviewing && organic.contacts
        ? comparePipeline(
            point(current),
            point(before),
            atRisk,
            !comparable
              ? 'Check contact and search coverage before comparing periods.'
              : key === UNKNOWN
                ? 'Check the missing or withheld first landing page.'
                : undefined,
          )
        : undefined
    const cost = costs.get(key)
    const value = unknown || !g.contacts ? null : shape(g).closedWonRevenue
    const gross =
      value === null || margin === undefined ? null : value * (margin / 100)
    const location = ref.host ? ref.host + ref.path : UNKNOWN
    if (
      comparable &&
      contacts.length &&
      !unknown &&
      (current?.clicks ?? 0) >= (input.minClicks ?? 500) &&
      !g.contacts
    )
      findings.push(
        finding(
          'crm-clicks-without-leads',
          ref.path,
          location +
            ' has ' +
            current?.clicks +
            ' Search Console clicks and no matching first-page contacts in this cohort.',
          'Check first-touch tracking, hostname, campaign tagging, consent and CTA capture before changing the page.',
        ),
      )
    if (
      key !== UNKNOWN &&
      !incompleteDeals &&
      g.contacts >= 10 &&
      g.associated.size === 0
    )
      findings.push(
        finding(
          'crm-leads-without-pipeline',
          ref.path,
          location +
            ' has ' +
            g.contacts +
            ' contacts without an associated deal.',
          'Review lifecycle stages, sales lag and contact-to-deal links in the CRM.',
        ),
      )
    return {
      ...ref,
      ...shape(g),
      ...(comparison ? { comparison } : {}),
      ...(cost
        ? {
            investment: round(cost),
            ...(margin === undefined
              ? {}
              : {
                  assumedGrossMarginPct: margin,
                  attributedGrossProfit: gross === null ? null : round(gross),
                  attributedContribution:
                    gross === null ? null : round(gross - cost),
                  breakEvenAttributedWonValue:
                    margin > 0 ? round(cost / (margin / 100)) : null,
                }),
            attributedWonValuePerCost:
              value === null ? null : round(value / cost),
          }
        : {}),
      ...(joined
        ? {
            clicks: current?.clicks ?? null,
            per1000Clicks:
              comparable && current?.clicks && organic.contacts
                ? per1k(organic, current.clicks)
                : null,
          }
        : {}),
      ...(!input.aiOnly && !input.organicOnly
        ? {
            organic: {
              contacts: organic.contacts,
              qualified: organic.qualified,
              ...(industries.size
                ? {
                    icpMatches: organic.icpMatches,
                    icpUnknown: organic.icpUnknown,
                    qualifiedIcp: organic.qualifiedIcp,
                    qualifiedIcpUnknown: organic.qualifiedIcpUnknown,
                  }
                : {}),
              qualifiedOpenPipeline: atRisk,
              closedWonRevenue: shape(organic).closedWonRevenue,
            },
          }
        : {}),
    }
  })
  type Summary = ReturnType<typeof shape>
  const rank = (a: Summary, b: Summary) =>
    (b.closedWonRevenue ?? 0) - (a.closedWonRevenue ?? 0) ||
    (b.openPipeline ?? 0) - (a.openPipeline ?? 0) ||
    b.contacts - a.contacts
  landingPages.sort(
    (a, b) =>
      rank(a, b) || (b.clicks ?? 0) - (a.clicks ?? 0) || cmp(a.path, b.path),
  )
  const { exposureReview, rankingExposure, rankingExposureTotal } =
    summarizeExposure(landingPages, limit)
  function table(map: Map<string, Group>) {
    return [...map]
      .map(([key, g]) => ({ key, ...shape(g) }))
      .sort((a, b) => rank(a, b) || cmp(a.key, b.key))
      .slice(0, limit)
  }
  if (contacts.length >= 20 && ratio(unknown, contacts.length) > 0.3)
    findings.push(
      finding(
        'crm-first-page-unknown',
        UNKNOWN,
        `${unknown} contacts have missing or sensitive first pages.`,
        'Check tracking, cookie consent and offline imports.',
      ),
    )
  if (aiSourceMismatch)
    findings.push(
      finding(
        'crm-ai-source-mismatch',
        '(all)',
        aiSourceMismatch +
          ' first-touch assistant signals differ from the recorded CRM channel.',
        'Compare original source with first referrer and campaign tagging in the CRM.',
      ),
    )
  if (shared)
    reasons.push(
      shared +
        ' shared deals. Each resolved deal is counted once across the full cohort before filtering, using ' +
        attribution +
        ' credit.',
    )
  if (unresolved)
    reasons.push(
      `${unresolved} shared deals lack contact dates. Credit is unresolved.`,
    )
  if (missing)
    reasons.push(`${missing} unique associated deals could not be read.`)
  if (otherCurrencyDeals)
    reasons.push(
      otherCurrencyDeals +
        ' deals use currencies other than ' +
        currency +
        '. Their amounts are excluded.',
    )
  if (
    total.unknownStatusDeals ||
    total.unpricedOpen ||
    total.unpricedWon ||
    incompleteDeals
  )
    reasons.push(
      'Incomplete CRM evidence. Counts and observedAmounts describe the returned records only. Unknown totals are null. Check deal statuses, currencies, missing amounts and batch coverage.',
    )
  if (total.qualifiedIcpUnknown)
    reasons.push(
      `Withheld ${total.qualifiedIcpUnknown} possible ${total.qualifiedIcpUnknown === 1 ? 'match' : 'matches'} from qualifiedIcp. Check the missing or unrecognized industry and stage values before interpreting the affected totals.`,
    )
  if (total.qualificationUnknown)
    reasons.push(
      'Some contacts lack a recognized qualification stage. Review custom lifecycle mappings.',
    )
  if (search.skipped || previous.skipped || unknown)
    reasons.push(
      'Some URLs were unavailable or redacted. Unmatched records cannot establish absence of leads.',
    )
  if (byKeyword.size)
    reasons.push(
      'Keyword groups come only from supplied first-party classifications. Search Console rows cannot tie a keyword to a buyer.',
    )
  if (input.investments?.length)
    reasons.push(
      'Investment comparisons divide cohort closed-won deal value by supplied cost. Neither incremental profit nor causal ROI is measured.',
    )
  if (input.investments?.length && unknown)
    reasons.push(
      'At least one contact lacks a usable landing page. Cost ratios and attributed profit are withheld because page credit is incomplete.',
    )
  if (margin !== undefined)
    reasons.push(
      'Attributed contribution applies the supplied gross margin to credited won value and subtracts page investment once. Open deals are excluded. Break-even value is a scenario using the same assumed margin. Check cost allocation and cohort maturity before comparing channels.',
    )
  if (unmatchedCosts)
    reasons.push(
      'Some cost rows could not be matched to a selected CRM landing page in the report currency and were omitted.',
    )
  if (incompleteSearch)
    reasons.push(
      'Search evidence is incomplete. No search efficiency ratios or ranking exposure inferences are available.',
    )
  if (joined)
    reasons.push(
      'Per 1,000 clicks uses only CRM organic-search first touches and observed Google page clicks. Channels and timing differ. This is a comparison, not a conversion rate or keyword attribution.',
    )
  if (reviewing && exposureReview.status !== 'complete')
    reasons.push(
      'Ranking exposure coverage is ' +
        exposureReview.status +
        '. Compared ' +
        exposureReview.comparedPages +
        ' of ' +
        exposureReview.organicPages +
        ' organic landing groups. Check exposureReview.excluded and the per-page comparison before interpreting totals.',
    )
  if (reviewing)
    reasons.push(
      'Exposure requires fewer clicks and a worse impression-weighted position at two decimals on the same host and path. Confirm that query parameters and trailing slashes do not distinguish products. Qualified organic open pipeline provides context only. No loss is forecast.',
    )
  if (
    landingPages.length > limit ||
    findings.length > limit ||
    rankingExposureTotal > limit ||
    bySource.size > limit ||
    byConversion.size > limit ||
    byKeyword.size > limit ||
    byAssistant.size > limit
  )
    reasons.push(
      'One or more output tables were limited. Raise limit or narrow the cohort.',
    )
  return {
    data: {
      contactsRead: all.length,
      contactsAnalyzed: contacts.length,
      currency,
      attribution,
      qualifiedStage,
      evidence: {
        ...(industries.size
          ? {
              customerFitNote:
                'qualifiedIcp counts contacts with both a matching industry and a reached qualification stage. qualifiedIcpUnknown counts unresolved combinations among returned contacts. Industry alone cannot establish buyer fit.',
            }
          : {}),
        incompleteContacts,
        incompleteDeals,
        incompleteSearch,
        incompleteAmounts: !!(
          incompleteDeals ||
          !contacts.length ||
          total.unknownStatusDeals ||
          total.unpricedOpen ||
          total.unpricedWon
        ),
        ...(requested
          ? { rankingPagesCompared: exposureReview.comparedPages }
          : {}),
        sharedDeals: shared,
        missingDeals: missing,
        unresolvedDeals: unresolved,
        unknownLandingPages: unknown,
        recordedConversionPages: [...byConversion.values()].reduce(
          (sum, g) => sum + g.contacts,
          0,
        ),
        aiSignals: signals,
      },
      totals: shape(total),
      ...(joined
        ? {
            clicks: search.map.size
              ? [...search.map.values()].reduce((sum, v) => sum + v.clicks, 0)
              : null,
          }
        : {}),
      byConversionPage: table(byConversion).map(({ key, ...g }) => ({
        ...splitKey(key),
        ...g,
      })),
      bySource: table(bySource).map(({ key, ...g }) => ({ source: key, ...g })),
      ...(byKeyword.size
        ? {
            byKeywordGroup: table(byKeyword).map(({ key, ...g }) => ({
              keywordGroup: key,
              ...g,
            })),
          }
        : {}),
      byAssistant: table(byAssistant).map(({ key, ...g }) => ({
        assistant: key,
        ...g,
      })),
      landingPages: landingPages.slice(0, limit),
      landingPagesTotal: landingPages.length,
      ...(reviewing ? { exposureReview } : {}),
      ...(input.previousPages ? { rankingExposure, rankingExposureTotal } : {}),
    },
    findings: findings.slice(0, limit),
    reasons,
  }
}
