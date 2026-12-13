import { z } from 'zod'
import { CrawlSession } from '../crawl.js'
import { type Finding, failure, report, webUrl } from '../model.js'
import { suggestStructuredData } from './schema-generate-analysis.js'
import { finding } from './search-lib.js'
import { define, url } from './shared.js'

export const reports = [
  define({
    id: 'site.schema-generate',
    category: 'site',
    requires: ['web'],
    description:
      'Suggested JSON-LD for up to 10 pages built only from what each page shows: Organization, WebSite, BreadcrumbList, Article or BlogPosting, Product or SoftwareApplication when a price is visible, and FAQPage when visible questions and answers exist. Each property names the element it came from; required properties the page does not show are listed to fill, never invented.',
    schema: z.strictObject({ urls: z.array(url).min(1).max(10) }),
    run: async (input, ctx) => {
      const session = new CrawlSession({
        ...ctx.network,
        maxRequests: input.urls.length * 4 + 10,
      })
      const pages: ReturnType<typeof suggestStructuredData>[] = []
      const failures: { url: string; code: string; message: string }[] = []
      const findings: Finding[] = []
      for (const raw of [...new Set(input.urls)]) {
        try {
          const u = webUrl(raw)
          const response = await session.html(u, new URL(u).origin)
          if (response.status !== 200) {
            failures.push({
              url: raw,
              code: `HTTP_${response.status}`,
              message: 'The page did not answer 200.',
            })
            continue
          }
          const result = suggestStructuredData(response.body, response.url)
          pages.push(result)
          const fill = result.entities.filter((e) => e.toFill.length)
          for (const e of fill)
            findings.push(
              finding(
                'schema-suggestion-incomplete',
                result.url,
                `${e.type} needs ${e.toFill.join('; ')}, which the page does not show.`,
                'Add the missing facts to the page itself, then fill them in the suggested JSON-LD; do not publish values readers cannot see.',
              ),
            )
        } catch (error) {
          failures.push({ url: raw, ...failure(error) })
        }
      }
      const reasons = [
        'Suggestions only: nothing is published. Review each value against the page before adding it.',
        'Fetched HTML only; JavaScript was not executed, so content rendered client-side is not seen.',
        'Validated with the same required and recommended property rules as the schema validation report: presence and format checks, not rich-result eligibility.',
      ]
      if (failures.length)
        reasons.push('Some URLs could not be fetched; see failures.')
      const r = report(
        'site.schema-generate',
        { pages, failures },
        reasons,
        findings,
      )
      if (!pages.length) r.coverage.status = 'unavailable'
      return r
    },
  }),
]
