import { z } from 'zod'
import { GwgError, report } from '../model.js'
import { googleKeyJson } from '../providers/google-key.js'
import {
  CWV_METRICS,
  hostOf,
  summarizeCruxHistory,
  summarizeEntities,
} from './google-key-analysis.js'
import { define, type IssueEntry } from './shared.js'

/*
 * Reports that use a plain Google Cloud API key (GOOGLE_API_KEY): Chrome UX
 * Report History for field Core Web Vitals over time, and the Knowledge Graph
 * Search API for how Google's public entity graph sees a brand or person.
 */

const CRUX =
  'https://chromeuxreport.googleapis.com/v1/records:queryHistoryRecord'
const KG = 'https://kgsearch.googleapis.com/v1/entities:search'

function httpOrigin(raw: string): string {
  const u = new URL(raw)
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new GwgError('INVALID_INPUT', 'Use an http or https URL.')
  return u.origin
}

export const reports = [
  define({
    id: 'site.cwv-history',
    category: 'site',
    requires: ['google-api-key'],
    description:
      'Field Core Web Vitals over time for an origin or URL from the Chrome UX Report History API: weekly p75 series for LCP, INP, CLS, FCP and TTFB, the latest good/needs-improvement/poor split, status against Google thresholds, and regressions. Free API; needs GOOGLE_API_KEY.',
    schema: z
      .strictObject({
        origin: z
          .string()
          .url()
          .max(2048)
          .optional()
          .describe('Site origin, e.g. https://www.example.com'),
        url: z
          .string()
          .url()
          .max(2048)
          .optional()
          .describe('A single page URL; low-traffic pages often have no data'),
        formFactor: z
          .enum(['PHONE', 'DESKTOP', 'TABLET', 'ALL_FORM_FACTORS'])
          .optional()
          .describe('Device class (default ALL_FORM_FACTORS)'),
        collectionPeriodCount: z
          .number()
          .int()
          .min(1)
          .max(40)
          .optional()
          .describe('Weekly collection periods to fetch (default 25)'),
      })
      .refine((i) => !!i.origin !== !!i.url, {
        message: 'Pass exactly one of origin or url.',
      }),
    run: async (input, ctx) => {
      const formFactor = input.formFactor ?? 'ALL_FORM_FACTORS'
      const count = input.collectionPeriodCount ?? 25
      let target:
        | { url: string; origin?: undefined }
        | { origin: string; url?: undefined }
      if (input.url) {
        httpOrigin(input.url)
        target = { url: new URL(input.url).href }
      } else target = { origin: httpOrigin(input.origin ?? '') }
      const body: Record<string, unknown> = {
        ...target,
        metrics: CWV_METRICS.map((m) => m.key),
        collectionPeriodCount: count,
      }
      if (formFactor !== 'ALL_FORM_FACTORS') body.formFactor = formFactor
      const reasons = [
        'Chrome UX Report data comes from opted-in Chrome users only; each point is a 28-day window and windows advance weekly, so neighbouring points overlap.',
        'p75 values are the 75th percentile of real-user experiences, the same basis Google uses for the Core Web Vitals assessment.',
      ]
      const response = await googleKeyJson(
        {
          provider: 'Chrome UX Report',
          endpoint: CRUX,
          body,
          maxBytes: 4_000_000,
        },
        ctx,
      )
      if (!response.ok) {
        const where = target.url ?? target.origin
        const suggestion = target.url
          ? { origin: new URL(target.url).origin }
          : null
        const r = report(
          'site.cwv-history',
          {
            target,
            formFactor,
            available: false,
            suggestion,
            periods: [],
            metrics: [],
          },
          [
            `Chrome UX Report has no ${formFactor === 'ALL_FORM_FACTORS' ? '' : `${formFactor.toLowerCase()} `}data for ${where}: not enough eligible Chrome traffic.`,
            ...(suggestion
              ? [`Try the origin instead: {"origin":"${suggestion.origin}"}.`]
              : formFactor === 'ALL_FORM_FACTORS'
                ? []
                : ['Try formFactor ALL_FORM_FACTORS, which pools devices.']),
          ],
        )
        r.coverage.status = 'unavailable'
        return r
      }
      const summary = summarizeCruxHistory(response.data.record)
      if (!summary.periods.length || !summary.metrics.length) {
        const r = report(
          'site.cwv-history',
          { target, formFactor, available: false, periods: [], metrics: [] },
          ['Chrome UX Report returned no collection periods or metrics.'],
        )
        r.coverage.status = 'unavailable'
        return r
      }
      for (const m of summary.metrics) {
        const gaps = m.series.length - m.periodsWithData
        if (gaps)
          reasons.push(
            `${m.name}: ${gaps} of ${m.series.length} periods have no data (shown as null).`,
          )
      }
      const missing = CWV_METRICS.filter(
        (d) => !summary.metrics.some((m) => m.metric === d.key),
      )
      if (missing.length)
        reasons.push(
          `No data returned for ${missing.map((d) => d.name).join(', ')}.`,
        )
      if (summary.metrics.some((m) => m.metric.startsWith('experimental')))
        reasons.push(
          'TTFB is an experimental CrUX metric and not a Core Web Vital.',
        )
      const { findings, ...data } = summary
      return report(
        'site.cwv-history',
        {
          ...data,
          target: data.target.url || data.target.origin ? data.target : target,
          available: true,
        },
        reasons,
        findings,
      )
    },
  }),
  define({
    id: 'ai.entity-graph',
    category: 'ai',
    requires: ['google-api-key'],
    description:
      "How Google's public Knowledge Graph sees a brand or person: matching entities with types, descriptions, official URL and score, the best match for your domain, and whether the name is missing, tied to another site, or ambiguous. Free API; needs GOOGLE_API_KEY.",
    schema: z.strictObject({
      name: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .describe('Brand, organization or person name'),
      domain: z
        .string()
        .max(2048)
        .optional()
        .describe('Your site (example.com or a URL) to pick the right entity'),
      limit: z.number().int().min(1).max(50).optional().describe('Default 10'),
      languages: z
        .array(z.string().regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/))
        .min(1)
        .max(5)
        .optional()
        .describe('Language codes (default ["en"])'),
      types: z
        .array(z.string().regex(/^[A-Za-z]{2,60}$/))
        .min(1)
        .max(10)
        .optional()
        .describe('Restrict to schema.org types, e.g. Organization, Person'),
    }),
    run: async (input, ctx) => {
      const domain = input.domain?.trim() || undefined
      if (domain && !hostOf(domain))
        throw new GwgError(
          'INVALID_INPUT',
          'domain must be a hostname or an http(s) URL.',
        )
      const params: Record<string, string | string[]> = {
        query: input.name,
        limit: String(input.limit ?? 10),
        languages: input.languages ?? ['en'],
      }
      if (input.types) params.types = input.types
      const response = await googleKeyJson(
        { provider: 'Knowledge Graph Search', endpoint: KG, params },
        ctx,
      )
      const reasons = [
        'Google describes the Knowledge Graph Search API as not suitable for production-critical use; treat results as a diagnostic sample.',
        'Results reflect the public Knowledge Graph as exposed by the API, not the Knowledge Panel shown in Search, which can differ or be absent.',
        'resultScore is a relative relevance score, comparable only within one response.',
      ]
      if (!response.ok)
        reasons.push(
          'Knowledge Graph Search returned HTTP 404; treated as no results.',
        )
      const summary = summarizeEntities(response.ok ? response.data : {}, {
        name: input.name,
        domain,
      })
      if (!summary.entities.length)
        reasons.push(`No entities returned for "${input.name}".`)
      const { findings, ...data } = summary
      return report('ai.entity-graph', data, reasons, findings)
    },
  }),
]

export const issues: IssueEntry[] = [
  {
    code: 'cwv-regressed',
    meaning:
      'A field Core Web Vital left the good band or its p75 worsened by 20% or more over four weekly periods.',
    whyItMatters:
      'Real users got slower experiences, and page experience is part of how Google evaluates pages.',
    verify:
      'Match the change to deploys or tag changes in that window and reproduce with PageSpeed Insights.',
    falsePositives:
      'Traffic-mix shifts (more mobile or slower regions) and low-traffic origins whose p75 is noisy.',
  },
  {
    code: 'cwv-failing',
    meaning: "The latest field p75 for a metric is in Google's poor band.",
    whyItMatters:
      'Poor field vitals mean many real visitors wait or see layout shifts.',
    verify:
      'Open the Core Web Vitals report in Search Console and profile a representative URL.',
    falsePositives:
      'Origin-level data can be dragged down by a few heavy sections.',
  },
  {
    code: 'entity-not-in-knowledge-graph',
    meaning:
      'No public Knowledge Graph entity matches the name exactly or links to the domain.',
    whyItMatters:
      'Search engines and AI assistants lean on entity graphs to identify brands and people.',
    verify:
      'Search the exact name on Google, check for a knowledge panel and a Wikidata item.',
    falsePositives:
      'Name spelled differently in the graph, or a panel that exists but is not exposed by the API.',
  },
  {
    code: 'entity-url-mismatch',
    meaning:
      "The best-matching entity's official URL is not on the supplied domain.",
    whyItMatters:
      'The graph may be tying the name to another organization or an old site.',
    verify:
      'Check the entity id in Google Search and the official website on its Wikidata item.',
    falsePositives:
      'A different entity with the same name that is not yours at all.',
  },
  {
    code: 'entity-ambiguous',
    meaning:
      'Several entities share the name with comparable relevance scores.',
    whyItMatters:
      'Search and assistants may confuse the brand with a namesake.',
    verify:
      'Search the name on Google and see which entity the knowledge panel shows.',
    falsePositives: 'Common names where context makes the intent obvious.',
  },
]
