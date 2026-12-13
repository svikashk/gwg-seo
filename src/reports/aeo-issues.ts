import type { IssueEntry } from './shared.js'

/** Finding codes emitted by the answer-engine (AEO) reports, for site.finding-guide. */
export const issues: IssueEntry[] = [
  {
    code: 'schema-not-visible',
    meaning:
      'A JSON-LD value (name, author, date, rating, availability) does not appear in the visible page text.',
    whyItMatters:
      'Structured data should describe what readers see; claims that only exist in markup can be ignored or treated as misleading.',
    verify:
      'Search the rendered page for the value; if JavaScript adds it, check the rendered DOM.',
    falsePositives:
      'Values shown only in images, in client-rendered widgets, or in a different wording or date format.',
  },
  {
    code: 'schema-faq-mismatch',
    meaning:
      'An FAQPage question or answer in JSON-LD is not shown on the page, or the visible answer differs.',
    whyItMatters:
      'FAQ markup is expected to mirror visible questions and answers.',
    verify:
      'Compare each question and acceptedAnswer with the FAQ section on the page.',
    falsePositives:
      'Answers inside collapsed accordions that are rendered by JavaScript.',
  },
  {
    code: 'schema-price-mismatch',
    meaning:
      'An Offer price is not shown on the page, or is shown with a different currency.',
    whyItMatters:
      'Price mismatches between markup and page are a common reason structured data is distrusted.',
    verify:
      'Compare the Offer price and priceCurrency with the displayed price after the page finishes loading.',
    falsePositives:
      'Prices injected by JavaScript, localized pricing, or prices shown only in images.',
  },
  {
    code: 'schema-date-mismatch',
    meaning:
      'dateModified is earlier than datePublished, a date is in the future, or a date is not valid ISO 8601.',
    whyItMatters:
      'Inconsistent dates undermine freshness signals and can be shown wrongly in results.',
    verify:
      'Read datePublished and dateModified in the JSON-LD and correct the template that writes them.',
    falsePositives:
      'Scheduled posts viewed before their publish time; time zone offsets near midnight.',
  },
  {
    code: 'citation-readiness-low',
    meaning: 'A page scored under 50/100 on the citation-readiness rubric.',
    whyItMatters:
      'Pages without a direct answer, specifics, or sources are harder for answer engines to quote.',
    verify: 'Apply the listed fixes and re-run the report.',
    falsePositives:
      'Pages that are not meant to answer a question (tools, login, listings).',
  },
  {
    code: 'llms-dead-link',
    meaning:
      'A URL linked from llms.txt or llms-full.txt returned HTTP 404 or 410.',
    whyItMatters: 'Agents following the file hit errors instead of content.',
    verify:
      'Follow redirects and confirm the final status. Restore the intended page or replace the URL and check again.',
    falsePositives: 'A restricted site may return 404 to signed-out visitors.',
  },
  {
    code: 'llms-section-missing',
    meaning:
      'A site section (first path segment) has sitemap pages but none are linked from llms.txt.',
    whyItMatters:
      'Agents that rely on llms.txt will not discover that part of the site from it.',
    verify:
      'Decide whether the section matters to agents; add key pages if so.',
    falsePositives: 'Sections deliberately left out (legal, tag archives).',
  },
  {
    code: 'llms-not-in-sitemap',
    meaning:
      'A same-site URL linked from llms.txt is not listed in the sitemap.',
    whyItMatters:
      'It may be a non-canonical, redirected, or retired URL, or the sitemap is incomplete.',
    verify:
      'Check the URL is canonical and indexable; update the sitemap or the llms.txt link.',
    falsePositives:
      'Markdown or text variants of pages that are intentionally not in the sitemap.',
  },
  {
    code: 'answer-gap',
    meaning:
      'A competitor page passes an answer-engine check (answer-first, question headings, schema, freshness, author, citations, lists) that your page fails.',
    whyItMatters:
      'These are the structural differences between your page and the pages competing for the same answer.',
    verify: 'Open the competitor pages and compare the specific element.',
    falsePositives:
      'Competitor pages with a different intent, or checks that do not apply to your page type.',
  },
  {
    code: 'citations-concentrated',
    meaning:
      'One page holds more than half of the Bing AI citations in the export.',
    whyItMatters:
      'One URL accounted for most references in this export. Check the scope before prioritizing it.',
    verify:
      'In Bing Webmaster Tools AI Performance, filter to the page and review its grounding queries.',
    falsePositives: 'Small exports with few citations overall.',
  },
  {
    code: 'citations-declining',
    meaning:
      'Bing AI citations in the last 7 days of the export are down 30% or more on the previous 7.',
    whyItMatters:
      'A drop can follow content changes, indexing issues, or competitor pages.',
    verify:
      'Check pageWeeks for two complete seven-day periods on the same URL. Review recent edits only after confirming its decline.',
    falsePositives:
      'Incomplete reporting days, changed filters or holiday weeks.',
  },
]
