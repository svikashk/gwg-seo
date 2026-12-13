import { z } from 'zod'
import type { GoogleContext } from '../google.js'
import { GwgError, type Report } from '../model.js'
import type { NetworkOptions } from '../network.js'
import type { LocalStore } from '../store.js'
import type { DnsResolver } from './site-dns.js'

/** What a report needs before it can run. Shown in the catalog. */
export type Requirement =
  | 'web'
  | 'google-search-console'
  | 'google-analytics'
  | 'bing-webmaster'
  | 'dataforseo'
  /** AHREFS_API_KEY for the Ahrefs API v3 (paid plan with API access). */
  | 'ahrefs'
  | 'llm'
  | 'pagespeed'
  /** GOOGLE_API_KEY with the Chrome UX Report and Knowledge Graph Search APIs enabled. */
  | 'google-api-key'
  /** HUBSPOT_ACCESS_TOKEN from a private app with CRM read scopes. */
  | 'hubspot'
  | 'salesforce'
  | 'local-file'
  | 'snapshots'

export type Category =
  | 'site'
  | 'search'
  | 'index'
  | 'ai'
  | 'keywords'
  | 'reporting'

export type RunContext = {
  /** Opt in for human-facing Node apps. Called outside report data on eligible completions. */
  onImplementationTip?: (
    tip: import('../implementation-help.js').ImplementationTip,
  ) => void
  network?: NetworkOptions
  google?: GoogleContext
  /** Local storage for snapshots and saved keyword lists. */
  store?: LocalStore
  /** Provider API fetch (tests inject a fake). Website fetches use Network. */
  fetch?: typeof globalThis.fetch
  /** Credential source for third-party providers. Defaults to process.env. */
  env?: Record<string, string | undefined>
  /** Operator permission for reports that read local files (server logs). */
  allowFiles?: boolean
  /** Overrides "today" for deterministic date defaults in tests. */
  now?: Date
  /** DNS resolver for record lookups (tests inject a stub). */
  dns?: DnsResolver
}

export type ReportDefinition<S extends z.ZodType = z.ZodType> = {
  id: string
  category: Category
  description: string
  requires: Requirement[]
  schema: S
  run: (input: z.infer<S>, context: RunContext) => Promise<Report>
}

export function define<S extends z.ZodType>(
  definition: ReportDefinition<S>,
): ReportDefinition {
  return definition as unknown as ReportDefinition
}

export const url = z.string().url().max(4096)
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
export const site = z
  .string()
  .min(1)
  .max(4096)
  .describe(
    'Search Console property: https://example.com/ or sc-domain:example.com',
  )
export const property = z
  .string()
  .regex(/^\d{1,20}$/)
  .describe('Numeric GA4 property ID')
export const maxRows = z.number().int().min(1).max(25000).optional()
export const window = {
  startDate: day.optional().describe('Defaults to 28 days ending 3 days ago'),
  endDate: day.optional(),
}

const DAY = 86_400_000
export function isoDay(date: Date) {
  return date.toISOString().slice(0, 10)
}
export function addDays(value: string, days: number) {
  return isoDay(new Date(Date.parse(`${value}T00:00:00Z`) + days * DAY))
}
export function daysBetween(start: string, end: string) {
  return (
    Math.round(
      (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY,
    ) + 1
  )
}
/**
 * Resolve a reporting window. Search Console data lags about two days, so the
 * default window ends three days before today.
 */
export function resolveWindow(
  input: { startDate?: string; endDate?: string },
  context: RunContext,
  defaultDays = 28,
) {
  const today = isoDay(context.now ?? new Date())
  const endDate = input.endDate ?? addDays(today, -3)
  const startDate = input.startDate ?? addDays(endDate, -(defaultDays - 1))
  if (startDate > endDate)
    throw new GwgError(
      'INVALID_DATE',
      'startDate must be on or before endDate.',
    )
  if (daysBetween(startDate, endDate) > 490)
    throw new GwgError(
      'INVALID_DATE',
      'Search Console retains about 16 months; use a window under 490 days.',
    )
  return { startDate, endDate, days: daysBetween(startDate, endDate) }
}
/** The equally long window immediately before the given one. */
export function previousWindow(w: { startDate: string; days: number }) {
  const endDate = addDays(w.startDate, -1)
  return { startDate: addDays(endDate, -(w.days - 1)), endDate, days: w.days }
}

export const round = (n: number, digits = 2) => {
  const f = 10 ** digits
  return Math.round(n * f) / f
}
export const ratio = (a: number, b: number) => (b ? a / b : 0)
export function pctChange(before: number, after: number) {
  return before ? round(((after - before) / before) * 100, 1) : null
}

/** One entry in the site.finding-guide catalog. */
export type IssueEntry = {
  code: string
  meaning: string
  whyItMatters: string
  verify: string
  falsePositives: string
}
