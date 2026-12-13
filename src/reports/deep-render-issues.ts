import type { IssueEntry } from './shared.js'

/** Finding codes emitted by deep-render reports, for site.finding-guide. */
export const issues: IssueEntry[] = [
  {
    code: 'js-dependent-content',
    meaning: 'Most of the page text only appears after JavaScript runs.',
    whyItMatters:
      'Crawlers and AI fetchers that do not execute JavaScript see a near-empty page and cannot index or quote it.',
    verify:
      'Compare view-source with the rendered page, or fetch it with curl; move the main content into server-rendered HTML.',
    falsePositives:
      'Pages that serve full HTML to known bots (dynamic rendering) were not observed with that bot identity.',
  },
  {
    code: 'js-only-links',
    meaning: 'A large share of internal links is injected by JavaScript.',
    whyItMatters:
      'Non-rendering crawlers cannot discover the linked pages through them, which weakens crawl paths and internal link signals.',
    verify:
      'Inspect the raw HTML for the navigation or related-link blocks; render them as plain <a href> elements.',
    falsePositives:
      'Links that are intentionally client-only (personalised widgets, logged-in menus).',
  },
  {
    code: 'js-canonical-change',
    meaning: 'The canonical link differs between raw and rendered HTML.',
    whyItMatters:
      'Search engines may pick either signal, consolidating the wrong URL.',
    verify:
      'Check which canonical is intended and serve only that one in the raw HTML.',
    falsePositives: 'None known; a difference is always a conflicting signal.',
  },
  {
    code: 'js-robots-change',
    meaning: 'Robots meta directives differ between raw and rendered HTML.',
    whyItMatters:
      'A noindex added or removed by JavaScript can be applied inconsistently by crawlers.',
    verify: 'Serve the intended robots directive in the raw HTML.',
    falsePositives: 'None known.',
  },
  {
    code: 'js-metadata-change',
    meaning: 'Title, description or H1 differ between raw and rendered HTML.',
    whyItMatters:
      'Snippets and AI summaries may use the raw version, which can be a placeholder.',
    verify:
      'Compare both versions and make the raw HTML carry the final values.',
    falsePositives: 'Small dynamic parts such as counters or dates in titles.',
  },
  {
    code: 'js-only-structured-data',
    meaning: 'JSON-LD structured data is only present after rendering.',
    whyItMatters:
      'Crawlers that do not render cannot read the entity and page-type markup.',
    verify: 'Inject the JSON-LD into the server response.',
    falsePositives: 'Tag-manager injected markup that Google renders anyway.',
  },
  {
    code: 'spoofed-crawler',
    meaning:
      'Requests claim a crawler user agent but come from IPs outside its published ranges and verified hostnames.',
    whyItMatters:
      'Spoofed bots inflate crawl numbers and are often scrapers; acting on them misleads crawl analysis.',
    verify:
      'Look up the IPs; exclude them from analysis and rate limit or block them at the CDN if abusive.',
    falsePositives:
      'Published range files that were stale when fetched, or crawler IPs added after the file was updated.',
  },
  {
    code: 'ai-bot-errors',
    meaning:
      'An AI crawler received a high share of 401/403/429/5xx responses.',
    whyItMatters:
      'Blocked or failing fetches mean the assistant cannot read or cite those pages.',
    verify:
      'Check bot-protection, firewall and rate-limit rules for that crawler and decide whether the block is intended.',
    falsePositives: 'Deliberate blocks of AI training crawlers.',
  },
  {
    code: 'ai-bot-ignores-robots',
    meaning: 'An AI crawler fetched paths that robots.txt disallows for it.',
    whyItMatters:
      'Either the crawler ignores your policy or the user agent is spoofed.',
    verify:
      'Rerun with verify: true and confirm robots.txt was unchanged during the log period; then block at the CDN or contact the vendor.',
    falsePositives:
      'User-initiated fetchers (ChatGPT-User, Perplexity-User) that vendors say may not follow robots.txt; robots.txt changed mid-log.',
  },
  {
    code: 'ai-bot-never-fetched',
    meaning:
      'Some sitemap URLs lacked a matching HTTP 200 GET from an included AI crawler token in the supplied sample.',
    whyItMatters:
      'Investigate access, sampling and discovery. Other indexes and previously stored material can still inform answers.',
    verify:
      'Make sure the log covers several weeks, the pages are linked and allowed, and their content is in the raw HTML.',
    falsePositives:
      'Short logs, CDN caching that hides origin requests, or logs from a single server behind a load balancer.',
  },
]
