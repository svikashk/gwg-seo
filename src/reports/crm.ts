import { z } from 'zod'
import { GwgError, report } from '../model.js'
import { Hubspot } from '../providers/hubspot.js'
import {
  salesforceCohort,
  salesforceFieldsSchema,
} from '../providers/salesforce.js'
import { LocalStore } from '../store.js'
import {
  analyzeCrmPipeline,
  CRM_CONTACT_PROPERTIES,
  CRM_DEAL_PROPERTIES,
  CRM_STAGES,
  type CrmPipelineInput,
  type PageEvidence,
} from './crm-analysis.js'
import {
  confirmedFit,
  fitSignature,
  industryList,
  stage,
} from './customer-fit.js'
import { fetchRows, type Window } from './search-lib.js'
import {
  addDays,
  daysBetween,
  define,
  isoDay,
  previousWindow,
  type RunContext,
  site,
  url,
} from './shared.js'

const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const currency = z.string().regex(/^[A-Z]{3}$/)
const industry = z.string().trim().min(1).max(100)
const pageRows = z
  .array(
    z.strictObject({
      page: url,
      clicks: z.number().min(0).max(1_000_000_000),
      impressions: z.number().int().min(0).max(1_000_000_000_000).optional(),
      position: z.number().min(1).max(100000).optional(),
    }),
  )
  .max(25000)

const offline = z.strictObject({
  complete: z
    .boolean()
    .describe(
      'True only for a complete cohort with all contact-to-deal associations.',
    ),
  contacts: z
    .array(
      z.strictObject({
        id: opaque,
        createdAt: z.iso.datetime({ offset: true }),
        landingPage: url.optional(),
        conversionPage: url.optional(),
        referrer: url.optional(),
        source: z
          .enum([
            'ORGANIC_SEARCH',
            'PAID_SEARCH',
            'AI_REFERRALS',
            'REFERRALS',
            'DIRECT_TRAFFIC',
            'OFFLINE',
            'EMAIL_MARKETING',
            'OTHER',
          ])
          .optional(),
        stage: stage.optional(),
        industry: industry.optional(),
        keywordGroup: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,47}$/)
          .optional()
          .describe(
            'Preclassified keyword label based on documented first-party evidence. Omit if unknown. Never supply personal data or raw query logs.',
          ),
        dealIds: z.array(opaque).max(5000),
      }),
    )
    .max(10000),
  deals: z
    .array(
      z.strictObject({
        id: opaque,
        status: z.enum(['open', 'won', 'lost', 'unknown']),
        amount: z.number().min(-1e12).max(1e12).optional(),
        currency: currency.optional(),
      }),
    )
    .max(5000),
})

const schema = z.strictObject({
  provider: z
    .enum(['hubspot', 'salesforce', 'offline'])
    .optional()
    .describe(
      'Choose one CRM. The default is HubSpot unless offline data is supplied. Salesforce requires explicit selection.',
    ),
  salesforceFields: salesforceFieldsSchema
    .optional()
    .describe(
      'Map Salesforce Contact fields and stage or channel values before attributing visits or qualification.',
    ),
  startDate: z.iso
    .date()
    .optional()
    .describe(
      'First UTC contact creation day, inclusive. Defaults to a 90-day window.',
    ),
  endDate: z.iso
    .date()
    .optional()
    .describe(
      'Last UTC contact creation day, inclusive. Defaults to yesterday.',
    ),
  conversionPageProperty: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,58}_url$/)
    .optional()
    .describe(
      'HubSpot property for a recorded conversion URL, such as subscribed_from_url. Separate from first touch.',
    ),
  individualAssociations: z
    .boolean()
    .optional()
    .describe(
      'Check associated deals per contact when a batch is inconclusive. Set maxContacts to 25 or fewer.',
    ),
  maxContacts: z
    .number()
    .int()
    .min(1)
    .max(10000)
    .optional()
    .describe('CRM contacts to read oldest first, default 2,000.'),
  site: site
    .optional()
    .describe(
      'Optional Search Console property for the CRM cohort. Omit when using offline exports.',
    ),
  pages: pageRows
    .optional()
    .describe('Current window page rows instead of a Search Console call.'),
  previousPages: pageRows
    .optional()
    .describe(
      'Previous equal window page rows with impressions and position for exposure comparisons.',
    ),
  incompleteSearch: z
    .boolean()
    .optional()
    .describe(
      'Mark partial exports to suppress ratios and ranking comparisons.',
    ),
  compareRankings: z
    .boolean()
    .optional()
    .describe(
      'Request the immediately preceding equal Search Console window when using site. Check exposureReview for coverage and credited organic open pipeline on declining pages.',
    ),
  minClicks: z
    .number()
    .int()
    .min(1)
    .max(1_000_000_000)
    .optional()
    .describe('Clicks before flagging no identified leads, default 500.'),
  limit: z.number().int().min(1).max(500).optional(),
  offline: offline
    .optional()
    .describe(
      'Pseudonymized CRM export. No network calls. Supply pages separately for Search Console comparisons.',
    ),
  attribution: z
    .enum(['first-contact', 'last-contact'])
    .optional()
    .describe(
      'Earliest (default) or latest contact creation time in the whole cohort wins each associated deal.',
    ),
  qualifiedStage: stage
    .optional()
    .describe('Minimum reached stage for qualified contacts, default sql.'),
  organicOnly: z
    .boolean()
    .optional()
    .describe(
      'Restrict the organic report to CRM organic-search first touches. Default includes all sources for comparison.',
    ),
  currency: currency
    .optional()
    .describe('Report amounts in this stored currency only. No conversion.'),
  grossMarginPct: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe(
      'Optional gross margin percentage on credited closed-won value. Requires matching cohort investments. No causal lift or cash flow is inferred.',
    ),
  investments: z
    .array(
      z.strictObject({
        page: url,
        amount: z.number().positive().max(1e12),
        currency,
      }),
    )
    .max(500)
    .optional()
    .describe(
      'Optional cohort costs by page to compare with credited closed-won value in the same currency.',
    ),
  customerFitProject: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,50}$/i)
    .optional()
    .describe(
      'Use the exact customerFit rule saved in this local project. Replaces icpIndustries and qualifiedStage. Opts into requesting industry on a live HubSpot read.',
    ),
  icpIndustries: industryList
    .optional()
    .describe(
      'Exact case-insensitive industry values for your ideal customer profile. Opts into requesting contact industry.',
    ),
})

type Input = z.infer<typeof schema>
type Cohort = Pick<
  CrmPipelineInput,
  | 'contacts'
  | 'deals'
  | 'contactDeals'
  | 'incompleteContacts'
  | 'incompleteDeals'
  | 'incompleteAssociations'
>

function exported(
  input: z.infer<typeof offline>,
  window: Window,
  reasons: string[],
): Cohort {
  const stages = Object.fromEntries(CRM_STAGES)
  const scoped = input.contacts.filter((c) => {
    const day = isoDay(new Date(c.createdAt))
    return day >= window.startDate && day <= window.endDate
  })
  if (scoped.length !== input.contacts.length)
    reasons.push(
      'Some exported contacts were outside the contact creation window and excluded.',
    )
  if (!input.complete)
    reasons.push(
      'The export is marked incomplete. Check all contact and association pages before using attributed amounts.',
    )
  return {
    contacts: scoped.map((c) => ({
      id: c.id,
      properties: {
        createdate: c.createdAt,
        hs_analytics_source: c.source,
        hs_analytics_first_url: c.landingPage,
        conversion_page: c.conversionPage,
        hs_analytics_first_referrer: c.referrer,
        lifecyclestage: c.stage ? stages[c.stage] : undefined,
        industry: c.industry,
        keyword_group: c.keywordGroup,
      },
    })),
    contactDeals: Object.fromEntries(scoped.map((c) => [c.id, c.dealIds])),
    deals: input.deals.map((d) => ({
      id: d.id,
      properties: {
        amount: d.amount === undefined ? undefined : String(d.amount),
        deal_currency_code: d.currency,
        hs_is_closed:
          d.status === 'unknown' ? undefined : String(d.status !== 'open'),
        hs_is_closed_won:
          d.status === 'unknown' ? undefined : String(d.status === 'won'),
      },
    })),
    incompleteContacts: !input.complete,
  }
}

async function hubspot(
  input: Input,
  ctx: RunContext,
  window: Window,
  reasons: string[],
): Promise<Cohort> {
  const hub = new Hubspot({ fetch: ctx.fetch, env: ctx.env })
  const contacts = await hub.contactsCreated(
    Date.parse(`${window.startDate}T00:00:00.000Z`),
    Date.parse(`${window.endDate}T23:59:59.999Z`),
    [
      ...new Set([
        ...CRM_CONTACT_PROPERTIES,
        ...(input.icpIndustries ? ['industry'] : []),
        ...(input.conversionPageProperty ? [input.conversionPageProperty] : []),
      ]),
    ],
    input.maxContacts ?? 2000,
  )
  if (contacts.truncated)
    reasons.push(
      'Incomplete contact read. Received ' +
        contacts.rows.length +
        ' contacts, oldest first. Raise maxContacts, narrow the window or check API access.',
    )
  for (const c of contacts.rows) {
    c.properties.conversion_page = input.conversionPageProperty
      ? c.properties[input.conversionPageProperty]
      : undefined
  }
  const contactIds = contacts.rows.map((c) => c.id)
  const contactDeals = input.individualAssociations
    ? await hub.individualContactDeals(contactIds)
    : await hub.contactDeals(contactIds)
  const ids = [...new Set(Object.values(contactDeals).flat())]
  const deals = await hub.deals(ids.slice(0, 5000), CRM_DEAL_PROPERTIES)
  if (ids.length > 5000)
    reasons.push('Capped at 5,000 unique deals. Narrow the window.')
  if (hub.associationGaps)
    reasons.push(
      'Incomplete association batch. Check CRM access and pagination before attributing deals.',
    )
  if (hub.dealGaps)
    reasons.push(
      'Deal details were incomplete. Check permissions, deleted deals and batch errors.',
    )
  return {
    contacts: contacts.rows,
    deals,
    contactDeals,
    incompleteContacts: contacts.truncated,
    incompleteAssociations: hub.associationGaps,
    incompleteDeals: hub.dealGaps || ids.length > 5000,
  }
}

const LIMITS = [
  'CRM first-touch attribution uses first landing page and original CRM source. Contact creation dates define the cohort. Current deal state can reflect later activity. Association does not establish causation.',
  'Only recorded contacts and associated deals appear. Consent, imports, prior visits and omitted referrers can affect attribution.',
  'Each resolved deal is counted once across the full cohort before channel filtering. Contact creation is not a visit timestamp.',
  'Amounts use one stored currency without FX conversion. Closed-won deal value is not collected cash.',
  'A stage is inferred as reached from a recorded stage date or current standard stage at or above it. A skipped stage may be included.',
  'Hosts and paths are retained. Query parameters, fragments and obvious personal paths are excluded. Review aggregates before sharing.',
]

async function run(
  id: 'crm.organic-pipeline' | 'crm.ai-referral-pipeline',
  input: Input,
  ctx: RunContext,
) {
  let binding: { project: string; origin: string } | undefined
  if (input.customerFitProject) {
    if (input.icpIndustries || input.qualifiedStage)
      throw new GwgError(
        'INVALID_INPUT',
        'Choose customerFitProject alone or provide industries and stage directly.',
      )
    const store = ctx.store ?? new LocalStore()
    const project = await store.project(input.customerFitProject)
    binding = { project: project.name, origin: new URL(project.url).origin }
    const rule = confirmedFit(
      await store.read(`profile-${project.name}`),
      project,
    )
    if (!rule)
      throw new GwgError(
        'INVALID_INPUT',
        'Set customerFit on the current project using project.profile before reading a cohort.',
      )
    input = {
      ...input,
      icpIndustries: rule.industries,
      qualifiedStage: rule.qualifiedStage,
    }
  }
  const today = isoDay(ctx.now ?? new Date())
  const endDate = input.endDate ?? addDays(today, -1)
  const startDate = input.startDate ?? addDays(endDate, -89)
  if (startDate > endDate || daysBetween(startDate, endDate) > 731)
    throw new GwgError(
      'INVALID_DATE',
      'Use a chronological window of at most 731 days.',
    )
  const window = { startDate, endDate }
  const provider = input.provider ?? (input.offline ? 'offline' : 'hubspot')
  if (
    (provider === 'offline') !== !!input.offline ||
    (provider !== 'salesforce' && input.salesforceFields) ||
    (provider !== 'hubspot' &&
      (input.conversionPageProperty ||
        input.individualAssociations !== undefined))
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Choose one CRM and only its own fields. Offline reports require an export and make no provider calls.',
    )
  const aiOnly = id === 'crm.ai-referral-pipeline'
  if (
    (input.offline &&
      (input.conversionPageProperty || input.individualAssociations)) ||
    (input.individualAssociations && (input.maxContacts ?? 2000) > 25)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Use HubSpot options only with live data. Individual reads require maxContacts of 25 or fewer.',
    )
  if (input.offline && input.site)
    throw new GwgError(
      'INVALID_INPUT',
      'Offline mode makes no network calls. Omit site and supply exported pages instead.',
    )
  if (aiOnly && input.organicOnly)
    throw new GwgError(
      'INVALID_INPUT',
      'Use organicOnly with crm.organic-pipeline.',
    )
  if (input.grossMarginPct !== undefined && !input.investments?.length)
    throw new GwgError(
      'INVALID_INPUT',
      'Provide cohort investments by landing page with grossMarginPct.',
    )
  if (input.previousPages && !input.pages)
    throw new GwgError(
      'INVALID_INPUT',
      'Supply current pages with previousPages.',
    )
  if (
    input.compareRankings &&
    !input.previousPages &&
    (!input.site || input.pages)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Ranking comparisons need site without pages or both pages and previousPages.',
    )
  const reasons = [...LIMITS]
  if (input.previousPages && !aiOnly)
    reasons.push(
      'Supplied search rows are assumed to describe the requested dates and the immediately preceding equal period. The exports do not verify dates, property, device, filters or completeness. Compare like for like.',
    )
  if (
    input.conversionPageProperty ||
    input.salesforceFields?.conversionPage ||
    input.offline?.contacts.some((c) => c.conversionPage)
  )
    reasons.push(
      'Conversion URLs are a separate view of the same cohort. They do not establish acquisition channel or first landing page. Do not sum the views.',
    )
  let cohort: Cohort
  if (input.offline) cohort = exported(input.offline, window, reasons)
  else if (provider === 'salesforce') {
    const sf = await salesforceCohort(
      {
        ...window,
        maxContacts: input.maxContacts ?? 2000,
        fields: input.salesforceFields,
      },
      ctx,
    )
    reasons.push(...sf.reasons)
    cohort = {
      contacts: sf.contacts,
      deals: sf.deals,
      contactDeals: sf.contactDeals,
      incompleteContacts: sf.incompleteContacts,
      incompleteDeals: sf.incompleteDeals,
      incompleteAssociations: sf.incompleteAssociations,
    }
  } else cohort = await hubspot(input, ctx, window, reasons)
  if (aiOnly)
    reasons.push(
      'Assistant signals use first referrer, then utm_source, CRM source drill-down or AI source label. Tags and labels do not prove an assistant visit. Google clicks cannot measure AI conversion.',
    )
  else if (!input.organicOnly)
    reasons.push(
      'All CRM sources are included. Use organicOnly or the organic fields for organic-search attribution.',
    )
  let incompleteSearch = !!input.incompleteSearch
  async function search(
    property: string,
    dates: Window,
  ): Promise<PageEvidence[] | undefined> {
    try {
      const result = await fetchRows(ctx, {
        site: property,
        window: dates,
        dimensions: ['page'],
        maxRows: 10000,
      })
      reasons.push(...result.reasons)
      if (
        result.gaps.length ||
        !result.rows.length ||
        result.rows.length >= 10000 ||
        dates.endDate > addDays(today, -3)
      ) {
        incompleteSearch = true
        reasons.push(
          'Search coverage is incomplete, empty, recent or capped. Ratios and exposure comparisons are withheld.',
        )
      }
      const identities = new Set<string>()
      for (const row of result.rows) {
        const identity = new URL(row.page ?? '')
        identity.hash = ''
        if (identities.has(identity.href)) {
          incompleteSearch = true
          reasons.push(
            'Overlapping page identities in Search Console. Check URL variants. This search window was withheld.',
          )
          return
        }
        identities.add(identity.href)
      }
      return result.rows.map((r) => ({
        page: r.page ?? '',
        clicks: r.clicks,
        impressions: r.impressions,
        position: r.position,
      }))
    } catch (error) {
      incompleteSearch = true
      reasons.push(
        'Search Console unavailable for ' +
          dates.startDate +
          ' to ' +
          dates.endDate +
          ' (' +
          (error instanceof GwgError ? error.code : 'FAILED') +
          ').',
      )
    }
  }
  let clicks = input.pages,
    previousPages = input.previousPages
  const prior = previousWindow({
    ...window,
    days: daysBetween(startDate, endDate),
  })
  if (!clicks && input.site && cohort.contacts.length) {
    clicks = await search(input.site, window)
    if (clicks?.length && input.compareRankings)
      previousPages = await search(input.site, prior)
  }
  const result = analyzeCrmPipeline({
    ...cohort,
    clicks,
    previousPages,
    comparisonRequested: input.compareRankings,
    aiOnly,
    incompleteSearch,
    organicOnly: input.organicOnly,
    attribution: input.attribution,
    qualifiedStage: input.qualifiedStage,
    icpIndustries: input.icpIndustries,
    investments: input.investments,
    grossMarginPct: input.grossMarginPct,
    currency: input.currency,
    limit: input.limit,
    minClicks: input.minClicks,
  })
  const r = report(
    id,
    {
      window,
      ...(previousPages ? { previousWindow: prior } : {}),
      provider,
      scope: aiOnly
        ? 'ai-signals'
        : input.organicOnly
          ? 'organic-search'
          : 'all-sources',
      ...result.data,
      ...binding,
      ...(input.icpIndustries
        ? {
            customerFit: fitSignature({
              industries: input.icpIndustries,
              qualifiedStage: result.data.qualifiedStage,
            }),
          }
        : {}),
    },
    [...reasons, ...result.reasons],
    result.findings,
  )
  if (!result.data.contactsAnalyzed) {
    r.coverage.status = 'unavailable'
    r.coverage.reasons.push(
      'No matching contacts observed in the selected window and scope.',
    )
  }
  return r
}

export const reports = [
  define({
    id: 'crm.organic-pipeline',
    category: 'reporting',
    requires: ['hubspot', 'salesforce', 'google-search-console'],
    description:
      'Compare CRM source and landing page cohorts from HubSpot, Salesforce or an offline export. Filter to organic search, count contacts meeting both industry and stage criteria, and compare qualified open pipeline with declines in Search Console clicks and average position. Each shared deal gets one credit.',
    schema,
    run: (input, ctx) => run('crm.organic-pipeline', input, ctx),
  }),
  define({
    id: 'crm.ai-referral-pipeline',
    category: 'reporting',
    requires: ['hubspot', 'salesforce', 'google-search-console'],
    description:
      'Compare qualified contacts and attributed deal value by assistant and landing page using first-touch signals from HubSpot, Salesforce or an offline export. Check industry and lifecycle stage together. Search Console context is optional.',
    schema,
    run: (input, ctx) => run('crm.ai-referral-pipeline', input, ctx),
  }),
]
