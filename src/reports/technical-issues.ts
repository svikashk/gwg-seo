import { GwgError, report } from '../model.js'

type Entry = {
  code: string
  meaning: string
  whyItMatters: string
  verify: string
  falsePositives: string
}
const row = (
  code: string,
  meaning: string,
  whyItMatters: string,
  verify: string,
  falsePositives: string,
): Entry => ({ code, meaning, whyItMatters, verify, falsePositives })

/** Every finding code emitted by the site and index reports. */
export const ISSUES: Entry[] = [
  row(
    'http-error',
    'The page returned a 4xx or 5xx status.',
    'Search engines drop error pages and users hit a dead end.',
    'Request the URL in a browser and check server or CDN logs.',
    'Temporary outages, geo or bot blocking that real visitors do not see.',
  ),
  row(
    'title-missing',
    'No <title> text in the fetched HTML.',
    'The title is the main search snippet headline.',
    'View the rendered page source; set a descriptive title.',
    'Titles injected by JavaScript are not visible to this fetch.',
  ),
  row(
    'description-missing',
    'No meta description.',
    'Search engines will write their own snippet, often less persuasive.',
    'Decide whether a page-specific description would help.',
    'Utility or noindex pages rarely need one.',
  ),
  row(
    'heading-review',
    'The page has zero or several H1 elements.',
    'Headings help readers and machines understand the main topic.',
    'Review the heading outline in the rendered page.',
    'Multiple H1s are valid HTML and not a ranking rule.',
  ),
  row(
    'multiple-canonicals',
    'More than one canonical link element.',
    'Conflicting canonicals are usually ignored entirely.',
    'Inspect the source for duplicate tags from plugins or templates.',
    'Rare; usually a real conflict.',
  ),
  row(
    'canonical-target',
    'The canonical points to a different URL.',
    'This page asks to be consolidated into another one.',
    'Confirm consolidation is intended and the target returns 200.',
    'Parameter, pagination, or syndicated pages often canonicalize on purpose.',
  ),
  row(
    'indexing-directive',
    'A noindex or none directive was observed.',
    'The page will be removed from search results.',
    'Confirm the intended indexing policy in meta robots and X-Robots-Tag.',
    'Thank-you, account, or staging pages are noindex by design.',
  ),
  row(
    'image-alt',
    'Images without an alt attribute.',
    'Screen readers and image search rely on alt text.',
    'Add descriptive alt to meaningful images.',
    'Decorative images should have alt="" which is not flagged.',
  ),
  row(
    'jsonld-invalid',
    'A JSON-LD block is not valid JSON.',
    'Invalid structured data is ignored, losing rich results.',
    'Paste the block into a JSON validator, then the Rich Results Test.',
    'None for syntax errors.',
  ),
  row(
    'duplicate-title',
    'Several crawled pages share one title.',
    'Duplicate titles blur which page answers which query.',
    'Review intent and canonicals for the group.',
    'Paginated series or canonicalized variants.',
  ),
  row(
    'broken-link',
    'A linked URL returned 404 or 410.',
    'Wastes crawl budget, loses link equity, frustrates users.',
    'Request the target; update, remove, or redirect.',
    'Targets that block HEAD but work in browsers are classed blocked, not broken.',
  ),
  row(
    'broken-image',
    'An image source returned 404 or 410.',
    'Broken images degrade pages and image search.',
    'Open the image URL; restore or replace the file.',
    'Lazy-loaded placeholders swapped by JavaScript.',
  ),
  row(
    'redirected-link',
    'An internal link points at a URL that redirects.',
    'Each hop adds latency and dilutes signals.',
    'Update the link to the final URL.',
    'Tracking or locale redirects that must stay.',
  ),
  row(
    'link-error-status',
    'A linked URL returned another 4xx/5xx status.',
    'May be broken or temporarily down.',
    'Retry later and check the target owner.',
    'Transient outages and bot protection.',
  ),
  row(
    'orphan-page',
    'No crawled page links to this URL.',
    'Orphans get little crawl attention or authority.',
    'Search for links (including JS menus); add contextual links.',
    'Links only in JavaScript navigation, or crawl limits that missed the linking page.',
  ),
  row(
    'deep-page',
    'More than three clicks from the start URL.',
    'Deep pages are crawled less and get less authority.',
    'Link the page from a hub or category page.',
    'Archive pages that are intentionally deep.',
  ),
  row(
    'dead-end-page',
    'The page links to no other internal page.',
    'Readers and crawlers have nowhere to go next.',
    'Check the rendered page for navigation.',
    'Navigation rendered by JavaScript, or landing pages built to convert.',
  ),
  row(
    'broken-url-recoverable',
    'A once-valid URL now 404s and still has links or impressions.',
    'Redirecting it recovers traffic and links.',
    'Confirm a suggested page matches intent, then add a 301.',
    'Pages deliberately removed with no equivalent should return 410.',
  ),
  row(
    'redirect-loop',
    'Redirects cycle back to an earlier URL.',
    'The page cannot load for anyone.',
    'Trace the rules in server/CDN config.',
    'None.',
  ),
  row(
    'redirect-chain',
    'Three or more redirect hops.',
    'Adds latency; crawlers may stop following.',
    'Redirect the first URL straight to the final one.',
    'Unavoidable third-party hops.',
  ),
  row(
    'temporary-redirect',
    'A 302/303/307 redirect in the chain.',
    'Temporary redirects can keep the old URL indexed.',
    'Use 301/308 for permanent moves.',
    'Genuinely temporary campaigns or A/B tests.',
  ),
  row(
    'redirect-to-error',
    'A redirect chain ends at an error page.',
    'Visitors and link equity reach a dead end.',
    'Point the redirect at a live page.',
    'None.',
  ),
  row(
    'variants-not-consolidated',
    'http/https, www, or trailing-slash variants each serve 200.',
    'Duplicate URLs split signals.',
    'Redirect variants to one host and form, or confirm canonicals.',
    'Variants that canonicalize correctly are lower risk.',
  ),
  row(
    'status-regressed',
    'A page that worked in the previous crawl now errors.',
    'Likely a deploy or routing regression.',
    'Request the URL and check recent deploys.',
    'Pages removed on purpose.',
  ),
  row(
    'noindex-added',
    'A page became noindex since the previous crawl.',
    'It will drop out of search.',
    'Check templates and X-Robots-Tag headers.',
    'Intentional retirements.',
  ),
  row(
    'canonical-changed',
    'The canonical URL changed since the previous crawl.',
    'Can move indexing to another URL.',
    'Confirm the new target is intended.',
    'Planned migrations.',
  ),
  row(
    'search-crawler-blocked',
    'robots.txt disallows a search engine crawler.',
    'Blocked pages cannot be crawled for search.',
    'Test the rule in Search Console robots tester.',
    'Private sections blocked on purpose.',
  ),
  row(
    'ai-crawler-blocked',
    'robots.txt disallows an AI search or user-triggered fetcher.',
    'The page cannot be cited by that answer engine.',
    'Decide policy per crawler; training and search bots use different tokens.',
    'Deliberate opt-out.',
  ),
  row(
    'crawler-errors',
    'A crawler family hits many 4xx/5xx in server logs.',
    'Crawl budget goes to errors.',
    'List failing paths for that crawler and fix links or sitemaps.',
    'Spoofed user agents; verify by reverse DNS.',
  ),
  row(
    'near-duplicate',
    'Two templated pages share most of their text.',
    'Search engines may index only one.',
    'Compare the pages and add unique data.',
    'Similarity includes shared navigation; short pages exaggerate it.',
  ),
  row(
    'duplicate-description',
    'Templated pages share a meta description.',
    'Snippets look identical in results.',
    'Generate descriptions from page-specific fields.',
    'Low-value pages that are noindex.',
  ),
  row(
    'thin-page',
    'Few visible words in fetched HTML.',
    'Thin templated pages are often not indexed.',
    'Check the rendered page; add content or noindex.',
    'Content loaded by JavaScript, tools, or image-led pages.',
  ),
  row(
    'canonical-missing',
    'A templated page has no canonical.',
    'Parameter or duplicate variants are not consolidated.',
    'Add a self-referencing canonical in the template.',
    'Small sites with no URL variants.',
  ),
  row(
    'cwv-field',
    'A Core Web Vital p75 is above the good threshold in real-user data.',
    'Page experience affects users and is a ranking input.',
    'Use PageSpeed Insights diagnostics to find the cause.',
    'Origin-level data may not reflect this URL.',
  ),
  row(
    'not-indexed',
    'URL Inspection verdict is not PASS.',
    'The URL is not in Google’s index as last recorded.',
    'Run a live test in Search Console.',
    'Recently published pages not yet crawled.',
  ),
  ...[
    'blocked-by-robots',
    'noindex',
    'fetch-failed',
    'canonical-mismatch',
    'crawled-not-indexed',
    'discovered-not-crawled',
    'unknown-to-google',
    'duplicate-or-alternate',
    'redirect',
    'other',
  ].map((b) =>
    row(
      `index-${b}`,
      `URL Inspection placed the URL in the ${b.replace(/-/g, ' ')} bucket.`,
      'Explains why Google does not index the URL as submitted.',
      'Follow the action in the index.coverage-plan bucket, then request indexing.',
      'Intentional exclusions (redirects, alternates, noindex pages) need no action.',
    ),
  ),
  row(
    'index-dropped',
    'A URL that was indexed in the previous watch run no longer is.',
    'Signals deindexing, often after a deploy.',
    'Run a live test and compare recent changes.',
    'Canonical consolidation into another indexed URL.',
  ),
  ...['project', 'google-access', 'search-console-property', 'robots'].map(
    (c) =>
      row(
        `setup-${c}`,
        `The ${c.replace(/-/g, ' ')} setup check failed.`,
        'Reports depending on it will fail or be partial.',
        'Fix the configuration and rerun setup.check.',
        'None.',
      ),
  ),
].sort((a, b) => a.code.localeCompare(b.code))

export async function explainIssue(input: { code?: string }) {
  if (!input.code)
    return report('site.explain-issue', { issues: ISSUES }, [
      'Covers the site, index, and setup reports. Search and AI reports explain their own findings inline.',
    ])
  const entry = ISSUES.find((i) => i.code === input.code)
  if (!entry)
    throw new GwgError(
      'ISSUE_UNKNOWN',
      'Unknown finding code. Call site.explain-issue without a code to list all codes.',
    )
  return report('site.explain-issue', { issues: [entry] })
}
