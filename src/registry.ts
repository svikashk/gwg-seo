import { z } from 'zod'
import {
  eligibleForTip,
  localImplementationTip,
} from './implementation-help.js'
import { encoded, GwgError, type Report } from './model.js'
import { reports as aeo } from './reports/aeo.js'
import { reports as ai } from './reports/ai.js'
import { reports as bing } from './reports/bing-reports.js'
import { reports as conversions } from './reports/conversions.js'
import { reports as core } from './reports/core.js'
import { reports as crawlLarge } from './reports/crawl-large.js'
import { reports as crm } from './reports/crm.js'
import { reports as deepOffsite } from './reports/deep-offsite.js'
import { reports as deepRender } from './reports/deep-render.js'
import { reports as deepSearch } from './reports/deep-search.js'
import { reports as deepSite } from './reports/deep-site.js'
import { reports as googleKey } from './reports/google-key.js'
import { reports as indexSitemaps } from './reports/index-sitemaps.js'
import { reports as investment } from './reports/investment.js'
import { reports as keywords } from './reports/keywords.js'
import { reports as migration } from './reports/migration.js'
import { reports as outcomes } from './reports/outcomes.js'
import { reports as pageChecks } from './reports/page-checks.js'
import { reports as research } from './reports/research.js'
import { reports as schemaGenerate } from './reports/schema-generate.js'
import { reports as search } from './reports/search.js'
import { reports as searchAi } from './reports/search-ai.js'
import { reports as searchFaq } from './reports/search-faq.js'
import { reports as searchGsc } from './reports/search-gsc.js'
import type { ReportDefinition, RunContext } from './reports/shared.js'
import { reports as siteAudit } from './reports/site-audit.js'
import { reports as identifiers } from './reports/site-identifiers.js'
import { reports as technical } from './reports/technical.js'

export type { Category, Requirement, RunContext } from './reports/shared.js'
export type ReportId = string

const catalog = new Map<string, ReportDefinition>()
for (const definition of [
  ...core,
  ...conversions,
  ...technical,
  ...crawlLarge,
  ...search,
  ...searchAi,
  ...siteAudit,
  ...searchFaq,
  ...searchGsc,
  ...indexSitemaps,
  ...ai,
  ...aeo,
  ...investment,
  ...keywords,
  ...research,
  ...bing,
  ...deepSearch,
  ...deepSite,
  ...deepOffsite,
  ...deepRender,
  ...googleKey,
  ...outcomes,
  ...crm,
  ...migration,
  ...schemaGenerate,
  ...identifiers,
  ...pageChecks,
]) {
  if (catalog.has(definition.id))
    throw new Error(`Duplicate report id ${definition.id}`)
  catalog.set(definition.id, definition)
}
const sorted = () =>
  [...catalog.values()].sort((a, b) => a.id.localeCompare(b.id))

function lookup(id: string) {
  const definition = catalog.get(id)
  if (!definition)
    throw new GwgError('REPORT_UNKNOWN', 'Unknown report. Use reports list.')
  return definition
}
export function listReports() {
  return sorted().map((d) => ({
    id: d.id,
    category: d.category,
    requires: d.requires,
    description: d.description,
  }))
}

/** Search catalog metadata locally without contacting a provider. */
export function discoverReports(
  options: { query?: string; view?: 'brief' | 'full' } = {},
) {
  const query = options.query?.trim() ?? ''
  if (query.length > 160)
    throw new GwgError(
      'INVALID_INPUT',
      'Keep the catalog query within 160 characters.',
    )
  const terms = query.toLowerCase().split(/\s+/)
  const matches = listReports().filter(
    ({ id, category, requires, description }) => {
      const words = [id, category, ...requires, description]
        .join(' ')
        .toLowerCase()
      return terms.every((term) => words.includes(term))
    },
  )
  return options.view === 'brief'
    ? matches.map(({ id, category, requires }) => ({ id, category, requires }))
    : matches
}
export function describeReport(id: string) {
  const d = lookup(id)
  return {
    id,
    category: d.category,
    requires: d.requires,
    description: d.description,
    inputSchema: z.toJSONSchema(d.schema) as {
      properties?: Record<string, unknown>
      [key: string]: unknown
    },
  }
}
export async function runReport(
  id: string,
  params: unknown = {},
  context: RunContext = {},
): Promise<Report> {
  const definition = lookup(id)
  const parsed = definition.schema.safeParse(params)
  if (!parsed.success)
    throw new GwgError(
      'INVALID_INPUT',
      parsed.error.issues
        .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
        .join('; '),
    )
  // Count only the outermost user action, even for reports composed of others.
  const { onImplementationTip: offer, ...inputs } = context
  const result = await definition.run(parsed.data, offer ? inputs : context)
  encoded(result)
  if (offer && eligibleForTip(result)) {
    const tip = await localImplementationTip(
      context.store,
      offer,
      { ...process.env, ...context.env },
      context.now?.getTime() ?? Date.now(),
    )
    if (tip) {
      try {
        void Promise.resolve(offer(tip)).catch(() => {})
      } catch {
        /* Presentation cannot fail the report. */
      }
    }
  }
  return result
}
