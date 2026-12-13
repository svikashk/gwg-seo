import { z } from 'zod'
import { GwgError } from '../model.js'
import { assistant } from '../reports/ai-sources.js'
import {
  CRM_STAGES,
  type CrmRecord,
  landingPath,
} from '../reports/crm-analysis.js'
import { credential, providerJson } from './http.js'

// Each identifier is interpolated as ONE direct Contact field. No expressions,
// relationships, SOQL fragments or arbitrary standard personal fields.
const custom = z
  .string()
  .max(80)
  .regex(/^[A-Za-z][A-Za-z0-9_]*__c$/)
  .refine(
    (s) =>
      !/(?:email|phone|mobile|firstname|lastname|fullname|password|secret|token|ssn|birthdate)/i.test(
        s.replaceAll('_', ''),
      ),
  )
const channel = z.enum([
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
  'AI_REFERRALS',
  'OTHER',
])
const stage = z.enum(['lead', 'mql', 'sql', 'opportunity', 'customer'])
const label = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}@]+$/u)
const boundedMap = (v: Record<string, string>) =>
  Object.keys(v).length > 0 && Object.keys(v).length <= 100
export const salesforceFieldsSchema = z
  .strictObject({
    landingPage: custom
      .optional()
      .describe(
        'Contact custom field API name for the first public landing URL.',
      ),
    conversionPage: custom
      .optional()
      .describe(
        'Contact custom field for the conversion URL, separate from the landing page.',
      ),
    referrer: custom
      .optional()
      .describe('Contact custom field for the original referring URL.'),
    source: z
      .union([z.literal('LeadSource'), custom])
      .optional()
      .describe(
        'Opt in to a source field. A generic Web value never implies organic search.',
      ),
    stage: custom
      .optional()
      .describe(
        'Contact lifecycle field. No qualification is inferred from opportunity roles.',
      ),
    industry: custom
      .optional()
      .describe('Preclassified Contact industry field for ICP comparison.'),
    keywordGroup: custom
      .optional()
      .describe(
        'Preclassified non-personal keyword segment slug. No raw search queries.',
      ),
    sourceMap: z
      .record(label, channel)
      .refine(boundedMap)
      .optional()
      .describe(
        'Map exact source values to channels. Unmapped values remain unknown.',
      ),
    stageMap: z
      .record(label, stage)
      .refine(boundedMap)
      .optional()
      .describe(
        'Map exact lifecycle values to normalized qualification stages.',
      ),
    singleCurrency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional()
      .describe(
        'Admin-confirmed currency for a single-currency org only. Never overrides record currency.',
      ),
  })
  .refine(
    (f) => (!f.sourceMap || f.source) && (!f.stageMap || f.stage),
    'A sourceMap or stageMap requires the corresponding Contact field.',
  )
export type SalesforceFields = z.infer<typeof salesforceFieldsSchema>
const cohortSchema = z.strictObject({
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  maxContacts: z.number().int().min(1).max(10000),
  fields: salesforceFieldsSchema.optional(),
})
type Input = z.infer<typeof cohortSchema>
type Context = {
  fetch?: typeof globalThis.fetch
  env?: Record<string, string | undefined>
}
type Row = Record<string, unknown>
const api = '/services/data/v64.0'
const stageNames = Object.fromEntries(CRM_STAGES)
const dateTime = z.iso.datetime({ offset: true })
const contactFields = [
  'landingPage',
  'conversionPage',
  'referrer',
  'source',
  'stage',
  'industry',
  'keywordGroup',
] as const
const isRow = (row: unknown): row is Row =>
  !!row && typeof row === 'object' && !Array.isArray(row)
const isContact = (id: unknown): id is string =>
  typeof id === 'string' && /^003[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(id)
const isOpportunity = (id: unknown): id is string =>
  typeof id === 'string' && /^006[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(id)
const invalidResponse = () =>
  new GwgError(
    'SALESFORCE_RESPONSE',
    'Salesforce returned an incomplete or invalid query result. Check object permissions, field mapping and API access.',
  )
const roleLimit = 50000,
  dealLimit = 5000,
  requestLimit = 200

function client(ctx: Context) {
  const raw = credential(
    ctx.env,
    'SALESFORCE_INSTANCE_URL',
    'Use the authorized HTTPS Salesforce My Domain origin.',
  )
  // Match the original string to reject URLs whose credentials, dot segments,
  // backslashes, encoded hosts, ports or trailing control characters normalize away.
  if (
    !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.sandbox)?\.my\.salesforce\.com\/?$/i.test(
      raw,
    ) ||
    /\s/.test(raw)
  )
    throw new GwgError(
      'INVALID_INPUT',
      'SALESFORCE_INSTANCE_URL must be a Salesforce HTTPS My Domain or sandbox origin without credentials, path, port, query or fragment.',
    )
  const origin = new URL(raw).origin
  const token = credential(
    ctx.env,
    'SALESFORCE_ACCESS_TOKEN',
    'Use an authorized access token for the configured Salesforce org.',
  )
  if (!/^[\x21-\x7e]{1,4096}$/.test(token))
    throw new GwgError(
      'INVALID_INPUT',
      'Check the format of SALESFORCE_ACCESS_TOKEN.',
    )
  let requests = 0
  async function get(path: string) {
    if (++requests > requestLimit)
      throw new GwgError(
        'SALESFORCE_LIMIT',
        'Salesforce request limit reached. Reduce the contact window.',
      )
    try {
      return await providerJson({
        provider: 'Salesforce',
        url: origin + path,
        method: 'GET',
        fetch: ctx.fetch,
        headers: { Authorization: `Bearer ${token}` },
        timeoutMs: 15000,
        maxBytes: path.endsWith('/describe') ? 12000000 : 4000000,
      })
    } catch (error) {
      // A failed stream or transport can contain the URL, SOQL, IDs or body.
      if (error instanceof GwgError && error.code === 'SALESFORCE_API') {
        const status = error.message.match(/HTTP (\d{3})/)?.[1]
        throw new GwgError(
          'SALESFORCE_API',
          'Salesforce request failed' +
            (status ? ` (HTTP ${status})` : '') +
            '. Check the instance, token, object and field permissions, field API names and API quota.',
        )
      }
      throw new GwgError(
        'SALESFORCE_RESPONSE',
        'Salesforce data could not be read. Check connectivity, API limits and response size, then try a smaller window.',
      )
    }
  }
  // Every continuation is a relative locator for THIS version's Query resource.
  // Never follow external URLs, redirects, encoded paths or query parameters.
  async function query(
    soql: string,
    cap: number,
    consume: (row: Row) => boolean,
  ) {
    const seen = new Set<string>()
    let path = `${api}/query?q=${encodeURIComponent(soql)}`
    let total: number | undefined,
      read = 0,
      complete = true
    while (true) {
      let data: Row
      try {
        data = await get(path)
      } catch (err) {
        if (read === 0) throw err
        return false
      }
      if (
        !Array.isArray(data.records) ||
        typeof data.done !== 'boolean' ||
        typeof data.totalSize !== 'number' ||
        !Number.isSafeInteger(data.totalSize) ||
        data.totalSize < 0 ||
        data.records.length > 2000
      ) {
        if (!read) throw invalidResponse()
        return false
      }
      total ??= data.totalSize
      if (data.totalSize !== total) complete = false
      for (const row of data.records) {
        if (read >= cap) return false
        read++
        if (!isRow(row) || !consume(row)) complete = false
      }
      if (data.done)
        return complete && read === total && data.nextRecordsUrl == null
      const next = data.nextRecordsUrl
      if (
        !data.records.length ||
        read >= cap ||
        read >= total ||
        typeof next !== 'string' ||
        !next.startsWith(`${api}/query/`) ||
        !/^[a-zA-Z0-9_-]{1,256}$/.test(next.slice(`${api}/query/`.length)) ||
        seen.has(next)
      )
        return false
      seen.add(next)
      path = next
    }
  }
  return { query, get }
}

// Only retain the recognized assistant domain for potential referrer and UTM
// evidence. Never retain URL credentials, campaign identifiers or chat paths.
function assistantDomain(raw: string | undefined) {
  if (!raw || raw.length > 4096) return undefined
  try {
    const u = new URL(raw.includes('://') ? raw : `https://${raw}`)
    if (!/^https?:$/.test(u.protocol) || u.username || u.password)
      return undefined
    const host = u.hostname
    if (
      !assistant(host) ||
      (/(^|\.)openai\.com$/i.test(host) && host !== 'chat.openai.com')
    )
      return undefined
    // Preserve only the shortest recognized suffix, without a tenant label.
    if (host === 'chat.openai.com') return host
    const labels = host.split('.')
    for (let i = labels.length - 2; i >= 0; i--) {
      const suffix = labels.slice(i).join('.')
      if (assistant(suffix)) return suffix
    }
    return undefined
  } catch {
    return undefined
  }
}
const objectId =
  /(?:001|003|005|006|00Q)[a-z0-9]{12}(?:[a-z0-9]{3})?(?![a-z0-9])/i
function page(raw: string | undefined, allowSource = false) {
  if (
    !raw ||
    landingPath(raw) === '(unknown)' ||
    objectId.test(decodeURIComponent(new URL(raw).pathname)) ||
    objectId.test(new URL(raw).hostname)
  )
    return undefined
  const url = new URL(raw)
  const ai = allowSource
    ? assistantDomain(url.searchParams.get('utm_source') ?? undefined)
    : undefined
  url.search = ''
  url.hash = ''
  if (ai) url.searchParams.set('utm_source', ai)
  return url.href
}
function mapped<T extends string>(
  raw: string | undefined,
  map: Record<string, T> | undefined,
  canonical: z.ZodType<T>,
) {
  if (!raw) return undefined
  if (map) return Object.hasOwn(map, raw) ? map[raw] : undefined
  return canonical.safeParse(raw).data
}
function batches(ids: string[]) {
  const parts: string[][] = []
  for (let i = 0; i < ids.length; i += 200) parts.push(ids.slice(i, i + 200))
  return parts
}
// Only called after object-specific Salesforce ID validation.
const list = (ids: string[]) => ids.map((id) => `'${id}'`).join(',')

export async function salesforceCohort(input: Input, ctx: Context = {}) {
  const checked = cohortSchema.safeParse(input)
  if (
    !checked.success ||
    checked.data.startDate > checked.data.endDate ||
    checked.data.endDate === '9999-12-31'
  )
    throw new GwgError(
      'INVALID_INPUT',
      'Provide a valid UTC date range, maxContacts from 1 to 10000 and a strict mapping of Salesforce Contact custom field API names.',
    )
  const { startDate, endDate, maxContacts, fields: f = {} } = checked.data
  const first = `${startDate}T00:00:00Z`
  const next = new Date(Date.parse(`${endDate}T00:00:00Z`) + 86400000)
    .toISOString()
    .replace('.000Z', 'Z')
  const apiClient = client(ctx)
  const reasons = new Set<string>([
    'Salesforce covers only contacts and opportunity contact roles visible to the authorized user. A missing role cannot rule out other business relationships. Opportunity values and statuses are current observations.',
  ])
  const contacts: CrmRecord[] = [],
    deals: CrmRecord[] = []
  const contactKeys = new Map<string, string>(),
    dealKeys = new Map<string, string>()
  const contactDeals: Record<string, string[]> = Object.create(null)
  const links = new Map<string, Set<string>>()
  const columns = [
    ...new Set(contactFields.flatMap((k) => (f[k] ? [f[k]] : []))),
  ]
  const select = ['Id', 'CreatedDate', ...columns].join(',')
  const completeContacts = await apiClient.query(
    `SELECT ${select} FROM Contact WHERE CreatedDate >= ${first} AND CreatedDate < ${next} ORDER BY CreatedDate,Id LIMIT ${maxContacts + 1}`,
    maxContacts,
    (row) => {
      if (
        !isContact(row.Id) ||
        contactKeys.has(row.Id) ||
        typeof row.CreatedDate !== 'string'
      )
        return false
      // Salesforce commonly serializes offsets without a colon (+0000).
      const created = row.CreatedDate.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
      if (!dateTime.safeParse(created).success) return false
      const timestamp = Date.parse(created)
      if (
        !Number.isFinite(timestamp) ||
        timestamp < Date.parse(first) ||
        timestamp >= Date.parse(next)
      )
        return false
      const key = `c${String(contacts.length + 1).padStart(5, '0')}`
      contactKeys.set(row.Id, key)
      const value = (k: (typeof contactFields)[number]) => {
        const name = f[k],
          v = name ? row[name] : undefined
        return typeof v === 'string' ? v.trim() || undefined : undefined
      }
      const source = mapped(value('source'), f.sourceMap, channel)
      const lifecycle = mapped(value('stage'), f.stageMap, stage)
      const landing = page(value('landingPage'), true)
      const referrer = assistantDomain(value('referrer'))
      const industry = value('industry'),
        keyword = value('keywordGroup')
      if (!source)
        reasons.add(
          'Some Salesforce contacts lack a mapped source. Missing channels do not count as organic search.',
        )
      if (!landing)
        reasons.add(
          'Some Salesforce contacts lack a usable public first landing page. Configure a dedicated Contact field.',
        )
      if (!lifecycle)
        reasons.add(
          'Some Salesforce lifecycle stages are unknown. Configure a stage field and verify the stage map.',
        )
      contacts.push({
        id: key,
        properties: {
          createdate: new Date(timestamp).toISOString(),
          hs_analytics_source: source,
          lifecyclestage: lifecycle ? stageNames[lifecycle] : undefined,
          hs_analytics_first_url: landing,
          conversion_page: page(value('conversionPage')),
          hs_analytics_first_referrer: referrer
            ? `https://${referrer}`
            : undefined,
          industry:
            industry &&
            !objectId.test(industry) &&
            label.safeParse(industry).success
              ? industry
              : undefined,
          keyword_group:
            keyword &&
            !objectId.test(keyword) &&
            /^[a-z][a-z0-9-]{0,47}$/.test(keyword)
              ? keyword
              : undefined,
        },
      })
      return columns.every(
        (name) =>
          Object.hasOwn(row, name) &&
          (row[name] === null || typeof row[name] === 'string'),
      )
    },
  )
  if (!completeContacts)
    reasons.add(
      'Contact coverage is incomplete. Check maxContacts, missing fields, duplicate rows, pagination and API limits before attributing amounts.',
    )
  if (!f.referrer)
    reasons.add(
      'No Salesforce first-referrer field was supplied. AI referrals may be missing.',
    )
  let incompleteAssociations = false,
    incompleteDeals = false
  let roles = 0
  for (const ids of batches([...contactKeys.keys()])) {
    const requested = new Set(ids)
    try {
      if (roles >= roleLimit) {
        incompleteAssociations = true
        break
      }
      const ok = await apiClient.query(
        `SELECT ContactId,OpportunityId FROM OpportunityContactRole WHERE ContactId IN (${list(ids)}) ORDER BY ContactId,OpportunityId LIMIT ${roleLimit - roles + 1}`,
        roleLimit - roles,
        (row) => {
          roles++
          if (
            !isContact(row.ContactId) ||
            !requested.has(row.ContactId) ||
            !isOpportunity(row.OpportunityId)
          )
            return false
          const contact = contactKeys.get(row.ContactId)
          if (!contact) return false
          let deal = dealKeys.get(row.OpportunityId)
          if (!deal) {
            if (dealKeys.size >= dealLimit) return false
            deal = `d${dealKeys.size + 1}`
            dealKeys.set(row.OpportunityId, deal)
          }
          let set = links.get(contact)
          if (!set) {
            set = new Set<string>()
            links.set(contact, set)
          }
          if (set.has(deal)) return false
          set.add(deal)
          return true
        },
      )
      if (ok)
        for (const id of ids) {
          const key = contactKeys.get(id)
          if (key) contactDeals[key] = []
        }
      else {
        incompleteAssociations = true
        break
      }
    } catch {
      incompleteAssociations = true
      break
    }
  }
  for (const [key, values] of links) contactDeals[key] = [...values]
  if (incompleteAssociations)
    reasons.add(
      'OpportunityContactRole coverage is incomplete. Check object access, pagination and API limits or reduce the cohort. Unseen associations are unknown.',
    )
  if (dealKeys.size) {
    try {
      const meta = await apiClient.get(`${api}/sobjects/Opportunity/describe`)
      if (
        !Array.isArray(meta.fields) ||
        !meta.fields.every((x) => isRow(x) && typeof x.name === 'string')
      )
        throw invalidResponse()
      const names = new Set(meta.fields.map((field) => field.name))
      if (!['Amount', 'IsClosed', 'IsWon'].every((k) => names.has(k)))
        throw invalidResponse()
      const multi = names.has('CurrencyIsoCode')
      if (!multi)
        reasons.add(
          f.singleCurrency
            ? 'Record currency was unavailable. Using the configured single-currency assumption for this Salesforce org.'
            : 'No record currency. Confirm the org uses one currency and supply singleCurrency before using amounts.',
        )
      if (multi && f.singleCurrency)
        reasons.add(
          'Opportunity.CurrencyIsoCode is available. Per-record currency takes precedence over singleCurrency.',
        )
      const select = `Id,Amount,IsClosed,IsWon${multi ? ',CurrencyIsoCode' : ''}`
      for (const ids of batches([...dealKeys.keys()])) {
        const pending = new Set(ids)
        const ok = await apiClient.query(
          `SELECT ${select} FROM Opportunity WHERE Id IN (${list(ids)}) ORDER BY Id`,
          ids.length,
          (row) => {
            if (!isOpportunity(row.Id) || !pending.delete(row.Id)) return false
            const id = dealKeys.get(row.Id)
            if (!id) return false
            const status =
              typeof row.IsClosed === 'boolean' &&
              typeof row.IsWon === 'boolean' &&
              (row.IsClosed || !row.IsWon)
            const amount =
              typeof row.Amount === 'number' &&
              Number.isFinite(row.Amount) &&
              Number.isSafeInteger(Math.round(row.Amount * 100))
                ? String(row.Amount)
                : undefined
            const currency = multi
              ? typeof row.CurrencyIsoCode === 'string' &&
                /^[A-Z]{3}$/.test(row.CurrencyIsoCode)
                ? row.CurrencyIsoCode
                : undefined
              : f.singleCurrency
            if (!status || !amount || !currency)
              reasons.add(
                'Some Salesforce opportunities lack a usable status, amount or currency. Treat corresponding totals as unknown.',
              )
            deals.push({
              id,
              properties: {
                amount,
                deal_currency_code: currency,
                hs_is_closed: status ? String(row.IsClosed) : undefined,
                hs_is_closed_won: status ? String(row.IsWon) : undefined,
              },
            })
            return (
              status &&
              Object.hasOwn(row, 'Amount') &&
              (!multi || Object.hasOwn(row, 'CurrencyIsoCode'))
            )
          },
        )
        if (!ok || pending.size) incompleteDeals = true
      }
    } catch {
      incompleteDeals = true
    }
  }
  if (incompleteDeals)
    reasons.add(
      'Opportunity coverage is incomplete. Check Opportunity describe access, amount and status fields, record sharing and API limits.',
    )
  return {
    contacts,
    deals,
    contactDeals,
    incompleteContacts: !completeContacts,
    incompleteAssociations,
    incompleteDeals,
    reasons: [...reasons],
  }
}
