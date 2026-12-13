import { setTimeout as pause } from 'node:timers/promises'
import { GwgError } from '../model.js'
import { credential, providerJson } from './http.js'

/*
 * HubSpot CRM, read only. Endpoints and limits from HubSpot's developer docs:
 * - CRM search: POST /crm/v3/objects/contacts/search (filterGroups, properties,
 *   limit up to 200, `after` cursor from paging.next.after, at most 10,000
 *   results per query, five search requests per second per account).
 * - Associations v4 batch read: POST /crm/v4/associations/contacts/deals/batch/read
 *   ({ inputs: [{ id }] }, up to 1,000 inputs).
 * - Deals batch read: POST /crm/v3/objects/deals/batch/read
 *   ({ properties, inputs: [{ id }] }).
 * Token: a private app access token in HUBSPOT_ACCESS_TOKEN with the
 * crm.objects.contacts.read and crm.objects.deals.read scopes.
 */

export const HUBSPOT_API = 'https://api.hubapi.com'

export type HubspotContext = {
  fetch?: typeof globalThis.fetch
  env?: Record<string, string | undefined>
  /** Wait between requests in ms (tests pass 0). */
  paceMs?: number
}

export type HubspotObject = {
  id: string
  properties: Record<string, string | null | undefined>
}

/** A fetch that waits and retries on HTTP 429 (HubSpot's rate-limit reply). */
function retrying(base: typeof globalThis.fetch) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    for (let attempt = 0; ; attempt++) {
      const response = await base(input, init)
      if (response.status !== 429 || attempt >= 3) return response
      await response.body?.cancel()
      const header = Number(response.headers.get('retry-after') ?? NaN)
      const wait = Number.isFinite(header)
        ? Math.min(10_000, Math.max(0, header * 1000))
        : Math.min(10_000, 1000 * (attempt + 1))
      await pause(wait)
    }
  }
}

export class Hubspot {
  private readonly token: string
  private readonly fetcher: typeof globalThis.fetch
  private readonly paceMs: number
  private last = 0
  requests = 0
  associationGaps = false
  dealGaps = false
  constructor(context: HubspotContext = {}) {
    this.token = credential(
      context.env,
      'HUBSPOT_ACCESS_TOKEN',
      'Create a HubSpot private app with the crm.objects.contacts.read and crm.objects.deals.read scopes and use its access token.',
    )
    this.paceMs = context.paceMs ?? 220
    this.fetcher = retrying(
      context.fetch ?? globalThis.fetch,
    ) as typeof globalThis.fetch
  }
  private async request(path: string, body?: unknown) {
    const wait = this.last + this.paceMs - Date.now()
    if (wait > 0) await pause(wait)
    this.last = Date.now()
    if (++this.requests > 400)
      throw new GwgError(
        'HUBSPOT_LIMIT',
        'HubSpot request budget for this run reached. Use a shorter window or a lower maxContacts.',
      )
    return providerJson({
      provider: 'HubSpot',
      url: `${HUBSPOT_API}${path}`,
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${this.token}` },
      body,
      fetch: this.fetcher,
    })
  }

  /**
   * Contacts created in [startMs, endMs], oldest first, up to `max` rows.
   * Returns `truncated` when more matched than were read.
   */
  async contactsCreated(
    startMs: number,
    endMs: number,
    properties: string[],
    max: number,
  ) {
    const rows = new Map<string, HubspotObject>()
    const cursors = new Set<string>()
    let after: string | undefined,
      total = 0,
      incomplete = false
    while (rows.size < max) {
      try {
        const data = await this.request('/crm/v3/objects/contacts/search', {
          filterGroups: [
            {
              filters: [
                {
                  propertyName: 'createdate',
                  operator: 'BETWEEN',
                  value: String(startMs),
                  highValue: String(endMs),
                },
              ],
            },
          ],
          sorts: [{ propertyName: 'createdate', direction: 'ASCENDING' }],
          properties,
          limit: Math.min(200, max - rows.size),
          ...(after ? { after } : {}),
        })
        const page = objects(data.results)
        if (!Number.isSafeInteger(data.total) || Number(data.total) < 0)
          incomplete = true
        else total = Math.max(total, Number(data.total))
        if (batchIncomplete(data)) incomplete = true
        for (const r of page) {
          if (rows.has(r.id)) incomplete = true
          rows.set(r.id, r)
        }
        const next = (data.paging as { next?: { after?: unknown } } | undefined)
          ?.next?.after
        if (next === undefined || next === null || next === '') break
        after = String(next)
        if (!page.length || cursors.has(after) || rows.size >= max) {
          incomplete = true
          break
        }
        cursors.add(after)
      } catch (error) {
        if (!rows.size || !(error instanceof GwgError)) throw error
        incomplete = true
        break
      }
    }
    return {
      rows: [...rows.values()].slice(0, max),
      total: Math.max(total, rows.size),
      truncated: incomplete || total > rows.size || rows.size > max,
    }
  }

  /** Explicit per-contact reads distinguish an empty result from an omitted batch row. */
  async individualContactDeals(contactIds: string[]) {
    if (contactIds.length > 25 || contactIds.some((id) => !validId(id)))
      throw new GwgError(
        'INVALID_INPUT',
        'Individual association checks require up to 25 contact IDs.',
      )
    const map: Record<string, string[]> = Object.create(null)
    for (const id of contactIds) {
      try {
        const data = await this.request(
          `/crm/v4/objects/contacts/${id}/associations/deals?limit=100`,
        )
        if (
          batchIncomplete(data) ||
          data.paging ||
          !Array.isArray(data.results)
        ) {
          this.associationGaps = true
          continue
        }
        const deals = new Set<string>()
        for (const link of data.results) {
          if (validId(link?.toObjectId)) deals.add(String(link.toObjectId))
          else this.associationGaps = true
        }
        map[id] = [...deals]
      } catch (error) {
        if (!(error instanceof GwgError)) throw error
        this.associationGaps = true
        break
      }
    }
    return map
  }

  /** Missing or paged associations must never be interpreted as zero pipeline. */
  async contactDeals(contactIds: string[]) {
    const map: Record<string, string[]> = Object.create(null)
    for (let i = 0; i < contactIds.length; i += 1000) {
      const ids = new Set(contactIds.slice(i, i + 1000))
      try {
        const data = await this.request(
          '/crm/v4/associations/contacts/deals/batch/read',
          { inputs: [...ids].map((id) => ({ id })) },
        )
        if (
          batchIncomplete(data) ||
          !Array.isArray(data.results) ||
          data.paging
        )
          this.associationGaps = true
        for (const r of Array.isArray(data.results) ? data.results : []) {
          const from = String(r?.from?.id ?? '')
          if (!ids.delete(from) || !Array.isArray(r.to)) {
            this.associationGaps = true
            continue
          }
          if (r.paging) this.associationGaps = true
          const deals = new Set<string>()
          for (const link of r.to) {
            const id = link?.toObjectId
            if (validId(id)) deals.add(String(id))
            else this.associationGaps = true
          }
          map[from] = [...deals]
        }
        // A missing result cannot prove that a contact had no associations.
        if (ids.size) this.associationGaps = true
      } catch (error) {
        if (!(error instanceof GwgError)) throw error
        this.associationGaps = true
        break
      }
    }
    return map
  }

  async deals(ids: string[], properties: string[]) {
    const rows: HubspotObject[] = []
    for (let i = 0; i < ids.length; i += 100) {
      const batch = new Set(ids.slice(i, i + 100))
      try {
        const data = await this.request('/crm/v3/objects/deals/batch/read', {
          properties,
          inputs: [...batch].map((id) => ({ id })),
        })
        if (batchIncomplete(data) || data.paging) this.dealGaps = true
        for (const row of objects(data.results)) {
          if (batch.delete(row.id)) rows.push(row)
          else this.dealGaps = true
        }
        if (batch.size) this.dealGaps = true
      } catch (error) {
        if (!(error instanceof GwgError)) throw error
        this.dealGaps = true
        break
      }
    }
    return rows
  }
}

function batchIncomplete(data: Record<string, unknown>) {
  return (
    (data.status !== undefined && data.status !== 'COMPLETE') ||
    !!data.numErrors ||
    (Array.isArray(data.errors) && !!data.errors.length)
  )
}
function validId(id: unknown) {
  return (
    (typeof id === 'string' && /^\d{1,64}$/.test(id)) ||
    (Number.isSafeInteger(id) && Number(id) >= 0)
  )
}

function objects(value: unknown): HubspotObject[] {
  const bad = () =>
    new GwgError(
      'HUBSPOT_RESPONSE',
      'HubSpot returned an unexpected response. Check access and retry the report.',
    )
  if (!Array.isArray(value)) throw bad()
  return value.map((r) => {
    if (
      !validId(r?.id) ||
      !r.properties ||
      typeof r.properties !== 'object' ||
      Array.isArray(r.properties)
    )
      throw bad()
    const properties: HubspotObject['properties'] = Object.create(null)
    for (const [key, v] of Object.entries(r.properties)) {
      if (v != null && !['number', 'string', 'boolean'].includes(typeof v))
        throw bad()
      properties[key] = v == null ? null : String(v)
    }
    return { id: String(r.id), properties }
  })
}
