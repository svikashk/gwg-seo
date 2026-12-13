import type { IssueEntry } from './shared.js'

/** Large crawls, migration checks and submitted sitemaps for site.finding-guide. */
export const issues: IssueEntry[] = [
  {
    code: 'large-duplicate-titles',
    meaning:
      'Several addresses in the large crawl share an extracted page title.',
    whyItMatters:
      'A results page or a list of browser tabs can make different products or articles hard to distinguish.',
    verify:
      'Find the title in pages.csv and open two of the listed addresses. Compare their headings, main content and preferred URLs. If they serve different needs, verify distinct titles on the next crawl.',
    falsePositives:
      'Tracking variants can share a title intentionally. The stored title may also end before the distinguishing words.',
  },
  {
    code: 'large-duplicate-content',
    meaning:
      'Several pages produced the same fingerprint from their normalized HTML body text.',
    whyItMatters:
      'Repeated text can reveal duplicate routes or a template that failed to load the content readers need.',
    verify:
      'Compare the main text and product or article identifiers on two examples. Check the rendered pages and their canonicals before deciding whether to consolidate the addresses.',
    falsePositives:
      'A shared loading screen, a client-rendered application or differences confined to images can produce the same extracted text.',
  },
  {
    code: 'sitemap-orphan',
    meaning:
      'The sitemap lists an indexable page other than the start page, but the saved crawl recorded no incoming internal links to it.',
    whyItMatters:
      'Readers following site navigation may struggle to find an important page even when the sitemap lists it.',
    verify:
      'Look up the exact URL and its inlinks in the page export. Open the expected parent and inspect its original and rendered links. After a link change, repeat the crawl and check that the destination receives an incoming connection.',
    falsePositives:
      'A partial crawl can miss the parent. Links added by scripts or marked nofollow may also sit outside the recorded graph.',
  },
  {
    code: 'crawl-redirect-loop',
    meaning:
      'Following the redirects recorded in the large crawl led back to an address already visited in that chain.',
    whyItMatters:
      'A visitor can keep moving between rules without ever reaching the intended page.',
    verify:
      'Run site.redirects on the starting address with variants disabled. Find the first repeated location and compare the host, slash and application rules for those two addresses. Retest from both ends after a correction.',
    falsePositives:
      'A deployment during the crawl can mix rules from different releases. Reproduce the loop against one stable release.',
  },
  {
    code: 'crawl-redirect-to-error',
    meaning:
      'The recorded redirect path ends at an address with an HTTP status of 400 or higher.',
    whyItMatters:
      'An old bookmark or internal link can send readers to an error even though the first redirect works.',
    verify:
      'Trace the old address and request the final URL directly. Compare the status and response body with the intended destination. Check access restrictions and retry temporary service failures before selecting a replacement.',
    falsePositives:
      'An intentionally retired page, an authentication requirement or a brief outage can explain the final response.',
  },
  {
    code: 'crawl-redirect-chain',
    meaning:
      'The large crawl connected at least two successive redirect hops. The final document may still be unconfirmed.',
    whyItMatters:
      'Extra requests slow the journey and make a later routing change harder to diagnose.',
    verify:
      'Trace the original URL with site.redirects and check each Location header. If the last response was missing, verify the destination before updating source links to the intended page.',
    falsePositives:
      'An initial host change followed by a locale choice may be deliberate. A crawl limit can also interrupt the trace.',
  },
  {
    code: 'equity-on-low-value-page',
    meaning:
      'A page near the top of the internal PageRank model has a non-200 status, a noindex directive, a different canonical or a low word count.',
    whyItMatters:
      'Shared navigation may direct attention to an obsolete route or a page that serves a different purpose from the one intended.',
    verify:
      'Read the lowValue reasons in site.link-equity and inspect the page and its referring templates. Verify the preferred destination before changing a link, then use a fresh graph with the same crawl settings.',
    falsePositives:
      'A checkout, calculator or concise comparison table can be useful with few words or an intentional indexing restriction.',
  },
  {
    code: 'important-page-low-equity',
    meaning:
      'An address on the supplied priority list falls below the 50th percentile in the saved internal link model.',
    whyItMatters:
      'A valuable page may have fewer useful paths from prominent sections than other pages in the sample.',
    verify:
      'Check its incoming links and depth alongside a comparable page. Identify a relevant hub in topPages and inspect the actual route a reader would take. Verify any new link and compare a fresh crawl of similar scope.',
    falsePositives:
      'A limited sample can omit important sources. A campaign page may intentionally rely on direct visits.',
  },
  {
    code: 'bot-budget-waste',
    meaning:
      'One crawler family had 50 or more eligible requests. At least 20% involved redirects, errors, query parameters, noindex or canonicalized pages, or addresses outside the saved crawl.',
    whyItMatters:
      'Repeated requests to obsolete addresses can reveal stale links. This fraction alone cannot establish a shortage of crawl capacity.',
    verify:
      'Check the log window and whether crawler identities were verified. Sample the busiest templates against the saved crawl and trace the source of repeated errors. Count each request once even when several categories match.',
    falsePositives:
      'Useful filters, required assets and URLs outside a partial crawl can all enter the flagged share.',
  },
  {
    code: 'important-page-unfetched',
    meaning:
      'The supplied logs contain eligible crawler activity but no matching request for this priority address in the saved crawl.',
    whyItMatters:
      'A priority page may have received less crawler attention than expected during the sampled period.',
    verify:
      'Check log dates, host coverage, excluded identities and exact path spelling. Compare attempted requests with direct successful GETs. For Google, check the last recorded crawl through authorized URL Inspection before drawing a longer-term conclusion.',
    falsePositives:
      'A short log window, missing edge logs or an unverified crawler identity can hide a real visit.',
  },
  {
    code: 'migration-unverified',
    meaning:
      'The checker could not establish the complete redirect path or inspect the destination HTML reliably.',
    whyItMatters:
      'An unresolved row can conceal a broken move or a valid destination that the checker could not read.',
    verify:
      'Inspect the reason, hop list, finalStatus, htmlUrl and htmlStatus. Compare the original request with a full GET. Check access rules, loops, response types and limits before rerunning the same row.',
    falsePositives:
      'An intentional PDF destination can have a valid redirect while providing no HTML to inspect. An access challenge can also interrupt verification.',
  },
  {
    code: 'migration-not-redirected',
    meaning:
      'The old address answered without the redirect specified in the migration map.',
    whyItMatters:
      'A legacy link may still open an old page or show an error instead of reaching its intended replacement.',
    verify:
      'Request the precise old address, preserving its case and query. Inspect the first response and compare the deployed source rule with the approved row. Verify the first hop again after the owner resolves the discrepancy.',
    falsePositives:
      'The page may have remained at its original address, or the team may have approved a retirement without a replacement.',
  },
  {
    code: 'migration-wrong-target',
    meaning:
      'The recorded redirect path ended at a different address from the destination in the map.',
    whyItMatters:
      'A successful response can still lead to the wrong product, language or support instructions.',
    verify:
      'Compare newUrl with finalUrl, then inspect the first hop that leaves the intended path. Check the page identity and any product parameters. Correct the map or the routing rule and rerun the exact source.',
    falsePositives:
      'The approved replacement may have moved again. A regional redirect or a changed tracking query can also explain the difference.',
  },
  {
    code: 'migration-chain',
    meaning:
      'The mapped move reached its destination through more than one redirect.',
    whyItMatters:
      'An intermediate rule adds a request and creates another place where an older migration can break.',
    verify:
      'Read each hop in order and request the final address directly. For a permanent move, ask the owner to route the original URL straight to the confirmed destination. Retest both the source and the destination.',
    falsePositives:
      'Separate host and language routing may require two intentional steps.',
  },
  {
    code: 'migration-temporary-redirect',
    meaning:
      'At least one hop in a proposed permanent move used a status other than 301 or 308.',
    whyItMatters:
      'The deployed routing can signal a temporary change when the migration plan assumes a permanent replacement.',
    verify:
      'Inspect the status of each hop and confirm the intended lifetime of the move. For a permanent replacement, verify the approved rule returns 301 or 308 and reaches the right content.',
    falsePositives:
      'A time-limited campaign, maintenance window or regional selection can justify a temporary response.',
  },
  {
    code: 'migration-target-error',
    meaning:
      'The destination returned a status other than 200 during the status probe or the document request.',
    whyItMatters:
      'A redirect may point at a missing page, an empty response or a service error even when the old address correctly forwards visitors.',
    verify:
      'Compare finalStatus with htmlStatus. Request the target directly with GET and inspect the returned body. Check publication and routing, then verify the complete move from the old URL.',
    falsePositives:
      'A server can handle HEAD and GET differently. A temporary outage or an intentionally empty response may need a different acceptance test.',
  },
  {
    code: 'migration-target-noindex',
    meaning:
      'The fetched destination carries a directive that prevents indexing for the crawler policy the checker evaluates.',
    whyItMatters:
      'A new page intended to replace a public search result may be excluded even when the redirect and page response work.',
    verify:
      'Inspect the robots meta tags and X-Robots-Tag response headers for the final address. Check for a staging setting on the live template. After an approved correction, rerun the map and check indexing separately.',
    falsePositives:
      'Private workflows and temporary previews can require intentional exclusion. Confirm the destination belongs in public search.',
  },
  {
    code: 'migration-canonical-count',
    meaning:
      'The destination passed the noindex check but the HTML exposed either no usable canonical link or several of them.',
    whyItMatters:
      'A missing declaration may violate the release checklist, while competing declarations can send inconsistent URL preferences.',
    verify:
      'Count usable canonical links in the fetched source and compare the HTTP Link headers. Check which theme, plugin or application emits each declaration. Verify the intended address again after resolving any conflict.',
    falsePositives:
      'A page may use an HTTP header instead of an HTML tag. A missing tag alone does not prove an indexing problem.',
  },
  {
    code: 'migration-canonical-elsewhere',
    meaning:
      'The first usable HTML canonical on the final page names a different preferred address.',
    whyItMatters:
      'The migration redirects readers to one URL while the destination asks search engines to prefer another.',
    verify:
      'Resolve the canonical URL and open it. Compare both pages with the approved destination and check whether the preferred page serves the same content. Retest the redirect and the declaration together.',
    falsePositives:
      'A deliberately retained variant can point to a common primary page. Confirm the intended consolidation before changing it.',
  },
  {
    code: 'migration-lost-topic',
    meaning:
      'The destination title and first H1 retain less than the configured share of distinct normalized words from the old title. The default threshold is 30%.',
    whyItMatters:
      'A technically successful move can take visitors to a general page that no longer answers the original question.',
    verify:
      'Read the old title alongside the destination heading and main content. Check the product, audience and task. If the content moved elsewhere, revise the proposed mapping and verify the new route.',
    falsePositives:
      'A translation, rebrand or clearer synonym can lower word overlap without changing the page’s purpose.',
  },
  {
    code: 'migration-unmapped-url',
    meaning:
      'A successful page marked indexable in the earlier compact crawl has no matching source row in the supplied map.',
    whyItMatters:
      'An overlooked address can lose its route when a section moves, even if every listed redirect passes.',
    verify:
      'Look up the URL in the complete release inventory. Check whether it still works at the same address, moved to a replacement or was retired. Record the decision and verify the resulting response.',
    falsePositives:
      'Unchanged pages need no redirect. A file containing only one release batch can omit legitimate rows in another file.',
  },
  {
    code: 'migration-no-match',
    meaning:
      'The planner found no acceptable destination or several destinations tied for the best match.',
    whyItMatters:
      'An automatic choice could send readers to a different product or leave a page without a documented migration decision.',
    verify:
      'Inspect bestScore and ambiguous. Check inventory limits, host, locale, identifying queries and both titles. Compare the old page with possible replacements and record an approved destination or retirement decision.',
    falsePositives:
      'The new page may use different terminology, lack a supplied title or sit outside the current destination batch.',
  },
  {
    code: 'sitemap-errors',
    meaning:
      'Search Console reported at least one error for the submitted sitemap.',
    whyItMatters:
      'The recorded problem may prevent Google from reading some or all of the submitted addresses.',
    verify:
      'Open the exact sitemap entry in the authorized Search Console property. Compare the error details and download time with the current HTTP response. Parse the XML with site.sitemap and inspect affected child files individually.',
    falsePositives:
      'Search Console can still show an error from a previous download after the public file has changed.',
  },
  {
    code: 'sitemap-pending',
    meaning:
      'Search Console marks the submitted sitemap as still awaiting processing.',
    whyItMatters:
      'The submission has no final processing result yet, so it cannot confirm that Google accepted the current file.',
    verify:
      'Check the submission time, confirm the public file returns usable XML and repeat search.sitemaps later. If processing remains pending, inspect the property and submitted path before considering another submission.',
    falsePositives: 'A recent submission may simply be waiting for processing.',
  },
  {
    code: 'sitemap-stale',
    meaning:
      'A sitemap that is not pending has no usable download date in Search Console or reached the configured download-age threshold, 30 days by default.',
    whyItMatters:
      'The recorded download may predate important additions to the feed. It cannot establish which individual pages Google has indexed.',
    verify:
      'Compare lastDownloaded with the date of the latest meaningful site change. Check the live file for new URLs and verify its public discovery path. For an index, inspect the relevant child separately.',
    falsePositives:
      'A stable feed can change infrequently. Missing date information leaves the actual download age unknown.',
  },
]
