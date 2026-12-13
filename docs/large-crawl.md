# Find the pages a small crawl missed

A crawl of the first 20 URLs can confirm that a link works. It cannot tell you how often a category template links to an outdated product, or how many products appear only in the sitemap. Start with the smallest test that can answer your question. Use a disk-backed crawl when you need to inspect a whole section, compare releases or join a large link graph with crawler logs.

## 01 / Start small, then continue

These examples use the local build. In an installed release that lists these reports, replace `node dist/cli.js` with `gwg-seo`. Replace the example domain with a site you control. A full run writes local files and can make thousands of network requests.

```sh
node dist/cli.js reports describe site.crawl-large
node dist/cli.js reports run site.crawl-large --params '{"url":"https://www.example.com/","maxPages":120000,"maxBytes":12000000000,"runLimit":100,"requestsPerSecond":2,"exclude":["/cart*","/account/*"]}'
node dist/cli.js reports run site.crawl-list --params '{"url":"https://www.example.com/","large":true}'
```

The first run pauses after 100 records. Read `data.totals`, including bytes and elapsed time. Look at the paths in `records.jsonl` before expanding. If a filter URL repeats with thousands of combinations, start a new crawl with a narrower path list. A pattern matches the entire path and query, with `*` for any characters. Exclusions win, and the start URL itself is always considered.

At two page starts a second, 100,000 requests take at least 13 hours and 53 minutes. If the average page is 100 KB, the bodies alone add up to 10 GB. Set a realistic byte allowance and check disk space. The sitemap and robots requests also consume bytes. Use a smaller `runLimit` if your terminal session or MCP client has a short timeout.

```sh
node dist/cli.js reports run site.crawl-large --params '{"url":"https://www.example.com/","resume":true}'
```

By URL, resume selects the latest unfinished crawl. For an exact run, pass `{"crawlId":"<saved ID>","resume":true}`. A page or byte ceiling leaves the crawl stopped. Raise `maxPages` or `maxBytes` when resuming. Changing path filters, depth or sitemap settings needs a new crawl because the saved queue reflects those choices. A completed crawl returns the saved result when resumed by ID. To measure a deployment, start another run without `resume`.

| If you see | What to check |
| --- | --- |
| `paused` | A per-run limit stopped work. Continue by ID. |
| `running` after a crash | Confirm the worker exited. Resume with the same store. One local writer may modify a crawl at a time. |
| `stopped` | Read coverage reasons and check the remaining frontier. Resolve the budget or acquisition problem. |
| `complete` with partial coverage | The queue ended. Read exclusions, failures and robots notes before judging site-wide coverage. |
| `BODY_LIMIT` on one URL | A response exceeded 2,000,000 bytes. Inspect that page separately. Other pages continue if the global budget permits. |
| `ROBOTS_UNAVAILABLE` | Check the origin's rate limit or failure response. Wait for recovery before resuming. |

The crawler appends new URLs, then graph edges, then the page record. On process restart it removes incomplete final lines and orphan edge blocks, rebuilds the visited set and rechecks robots. Outstanding requests can repeat. Transfer counters and elapsed time around a crash are approximate. The recovery test covers a killed process on a local filesystem. It does not establish protection against hardware failure, filesystem corruption or concurrent writers on different machines.

## 02 / Read the exports

`data.exports` names two page files and three summaries. Open `summary.md` for a first pass, `pages.csv` for a filterable sheet and `pages.jsonl` for automation. The data stays under the active local store's `crawls/<id>/` directory. Protect URLs and query parameters as sensitive information.

| Signal | Interpretation and next check |
| --- | --- |
| `status=0` | No HTTP response was recorded. Check `error` for a robots block, timeout or size limit. |
| `depth=-1` | The crawler reached this URL in the sitemap phase. Check inlinks separately. Linked clusters can be disconnected from the start page. |
| Orphan candidate | An indexable sitemap URL has zero incoming followed links or redirects from the observed graph. Check navigation, rendered links and canonical targets before adding a link. |
| Duplicate content | Two 200 HTML pages share a normalized body-text fingerprint. Compare the visible product information and query intent before consolidating. Empty or truncated bodies are excluded. |
| Chain | Two or more redirect hops. Check the final status and update the source links directly when the destination is correct. A missing final status means the destination is unconfirmed. |
| `indexable` | HTTP 200 HTML with no observed noindex and no single usable canonical pointing elsewhere. Inspect ambiguous declarations separately. Use URL Inspection for Google's actual indexing decision. |

The summary groups duplicate titles and descriptions by the extracted value, capped at 500 characters. URL and text joins use 64-bit fingerprints. Hash collisions are possible. Validate high-impact decisions against the original pages. The summary keeps examples, while the page files cover every recorded URL. JavaScript does not run. Use `site.render-compare` on representative templates if raw HTML omits links or copy.

### Review a JavaScript sample before opening a browser

I used a synthetic shop to check whether scrolling through the first few category pages would miss other routes. I interrupted the crawler after 37,297 requests. After recovery it recorded 100,804 URLs. Of these, 100,202 served eligible HTML. The preview counted 53 URL patterns, including products, category listings and separate pagination paths for each category. A 25-page run could cover at most 25 of those patterns. The sample tells you where you looked. It cannot tell you the percentage of the shop that depends on JavaScript.

Use the exact starting URL and the completed crawl ID from your local store. Replace the placeholders. The first command reads saved records without Playwright or website requests.

```sh
node dist/cli.js reports run site.render-compare --params '{"url":"https://www.example.com/","crawlId":"REPLACE_WITH_LARGE_ID","maxPages":5}' --format json
```

Inspect `data.sample.selected`, `groups`, `completedAt` and `limits`. An empty `pages` array is expected during preview. A URL with a query string stays out of the sample. HTTP 200 HTML with noindex or an alternate canonical stays eligible because a script can change those tags. For each path the report replaces the final segment with an asterisk. It groups both `/shop/boots` and `/shop/hats` under `/shop/*`. Two paths can use different layouts even if they share a group.

The report orders groups by decreasing size with path order breaking ties. It takes one page per group before repeating, up to the page limit (default 5, maximum 25). Within a group it orders the URLs by SHA-256 of the full URL. The same saved inputs give the same selection. For the next batch, set `templateOffset` to the previous `data.sample.nextTemplateOffset`, omit `confirmSample` and inspect the new selection. Stop at null. This visits new groups without exhausting all pages in each group. For a particular high-value URL, use an explicit `urls` list in a separate direct comparison.

Only proceed with permission for fresh reads of these pages and their resources. Copy the 64-character `data.sample.digest` into the same inputs. A changed crawl, offset or budget requires a new preview. The digest checks the saved inputs. It cannot detect a website change in advance.

```sh
node dist/cli.js reports run site.render-compare --params '{"url":"https://www.example.com/","crawlId":"REPLACE_WITH_LARGE_ID","maxPages":5,"confirmSample":"REPLACE_WITH_PREVIEW_DIGEST"}' --format json
```

Chromium executes a fresh copy of the same HTML the parser inspected. Both header fields therefore refer to the same response. The crawler checks robots rules and the network budget for same-origin GET requests. It allows scripts, styles, images, fonts and fetch or XHR reads. It restricts redirects, other origins, frames, WebSockets and submissions. Assets use the crawler request headers without the browser's cookies. CDN scripts and personalized content can be missing. The default shared ceilings are 250 requests and 32 MB. Each resource is limited to 2 MB. A page can attempt up to 300 routed requests. The run stops starting pages after five minutes. A pending read or browser shutdown can extend the total time.

I ran a second check on a two-page shop in Chrome. The homepage stayed the same. On the boots page a local script replaced “Loading” with “Size chart” and added five internal destinations. Chrome also tried to load a disallowed script, a third-party script and a frame, and to send a POST. None reached the servers. I counted the five observed links and kept coverage partial. A blocked widget could have added more.

| What you see | What to do |
| --- | --- |
| Three pages selected, two compared, one failed | Use the two comparisons. Inspect the failure before treating the third page as unchanged. |
| A group has one page with findings and three warnings | Count the affected page once. Check the individual codes and destinations in the report. |
| Resources were blocked or pending | Review the missing resources in an authorized browser. A quiet comparison may have missed application code. |
| An important pattern was omitted | Preview the next batch, or check the particular URL separately. |

Reproduce the two checks in a source checkout with `node scripts/crawl-benchmark.mjs 100200` and `GWG_SEO_BROWSER_CHANNEL=chrome node scripts/verify-render-sample.mjs`. The second command needs local Playwright with WebSocket routing and installed Chrome. Neither test measures search engine indexing.


### Trace canonical paths without visiting the site again

Use the ID of a completed run in the same local store.

```sh
node dist/cli.js reports run site.canonicals --params '{"crawlId":"REPLACE_WITH_LARGE_ID","problemsOnly":true,"limit":25}' --format json
```

I tested this on a synthetic catalog with 100,804 saved records. The report inspected 100,202 successful HTML sources. I planted 34 declarations or declaration problems, including a 22-hop path from `/p/22/` to `/p/44/`. It returned 21 chain rows. The last hop was a direct preference and the destination pointed to itself. Four paths led to a loop. Only three pages had `inCycle:true`. I would fix the three competing declarations first and check the fourth page again before editing it.

| Evidence | Decision |
| --- | --- |
| `canonicalHops` and `redirectHops` | Follow each type separately until the first repeat or terminal. A self-reference adds zero hops. A declared hop to an unseen URL counts even when the response is missing. |
| `unknown` with `reason` | A target may be external, absent, unreachable, unsupported or ambiguous. Check it in its own scope. A null final URL does not show an HTTP error. |
| `error`, `blocked` or `noindex` | Inspect the recorded HTTP status, the robots policy for the intended crawler or the directive on the path. A self-reference can also carry a noindex finding. |
| `multiple` or `invalid` | Compare HTML with HTTP Link values. Check for a duplicate emitted by a CDN before changing the page template. The graph stops here. |
| `inlinks` | Count distinct successful HTML sources linking internally to this URL within the captured graph. Repeated, self, nofollow and redirect edges add nothing. |

The JSON counts cover all eligible sources. `matched` applies the optional problems filter. Detailed findings and CSV exports cover the returned rows. Use `nextOffset` as the next `offset` until null. The default is 25 and the maximum is 50. Keep the crawl ID and filter unchanged. Never add the global totals from successive pages together.

New records count up to ten HTML declarations plus applicable HTTP Link declarations. Relative headers resolve against the response URL. Anchored header values are skipped. Legacy records saved only the first usable HTML URL. Inspect `legacyPages` before comparing captures. This local analysis uses the saved 64-bit URL fingerprints and excludes JavaScript changes and search engine selection. Live `url` or `urls` mode checks HTML and may probe targets. Keep live settings out of saved requests.

### Review a language pair at catalog scale

Use a completed crawl from this version. Replace the ID in each command. The commands read local files without probing destinations.

```sh
node dist/cli.js reports run site.hreflang --params '{"crawlId":"REPLACE_WITH_LARGE_ID","problemsOnly":true,"limit":25}' --format json
node dist/cli.js reports run site.hreflang --params '{"crawlId":"REPLACE_WITH_LARGE_ID","channel":"page","language":"fr","returnStatus":"missing"}' --format csv
```

I interrupted a synthetic shop crawl and checked 288,576 distinct declarations after recovery. The report kept 144,289 self-references separate from 144,280 matching returns. I saw one missing return, one language discrepancy and five unknowns.

| Evidence in the saved example | Next check |
| --- | --- |
| `/p/70/` named `/p/71/` for French. The target only named itself. | `missing` means the complete target set lacked a return URL. Confirm the two products match and add the English reference on 71. |
| `/p/72/` labeled itself English. The link back from 73 said German. | `mismatch` means the labels disagree. Verify the intended market in the catalog before editing the code or the URL. |
| Five links on 74 led outside the origin, through a redirect, into a robots block, outside the saved set or to a 404. | `unknown` describes the return. Read `targetStatus` separately. A 404 is an observed target error even though no usable return could be checked. |
| The header on 75 used `en-UK` for itself. | A self-reference can still use an invalid code. Check the intended region before switching to `en-GB`. |

A row groups one source URL, channel, normalized language and target. The page channel combines up to 50 HTML and 50 HTTP Link declarations on each successful HTML page. Header references resolve against the response URL. Anchored headers are omitted. The separate sitemap channel uses up to 100 XHTML links per admitted entry. Duplicate annotated sources are excluded. The crawl never follows an alternate solely to collect more evidence. A missing sitemap entry, a blocked page or a truncated target cannot prove a missing return. Legacy captures lack these fields. Recrawl if they matter.

The return check uses exact URLs and accepts a shared valid source label even if the page serves multiple markets. A return without a usable source label is `unlabeled`. Check both label lists, their full counts and `matchingLabel`. The two lists display up to ten entries each. No locale is inferred from a URL. Confirm product equivalence and actual search selection separately.

Filters combine. `returnCounts`, `targetCounts` and `findingCounts` describe all rows before filtering. A row can have several codes. `matched` is the filtered row count. Use `nextOffset` as `offset` until null. CSV and detailed findings describe the current batch. Data stays local in records.jsonl and, when seeded, sitemap-hreflang.jsonl. Keep URL queries private.

## 03 / Decide where internal links might help

```sh
node dist/cli.js reports run site.link-equity --params '{"url":"https://www.example.com/","importantUrls":["https://www.example.com/pricing/"],"limit":10}'
node dist/cli.js reports run site.crawl-compare --params '{"url":"https://www.example.com/","large":true}'
```

The link graph counts one edge per distinct followed same-origin destination per source, including redirects to recorded URLs. Self-links and unfetched destinations outside the record set are omitted. Internal PageRank starts uniformly. Each iteration redistributes dangling mass equally, with damping 0.85 by default. It stops at an absolute residual sum below 1e-9 or 100 iterations. Score 1 equals the crawl average. This models your internal graph only.

In the four-node test fixture, the start page linked to a product and an old URL. That URL redirected through a second hop to the product. The product ranked first, with two incoming edges. If the high-equity page is a redirect on your site, fix the template that generated the old link. For a low-equity pricing page, inspect the top hubs for a relevant path to pricing. A short checkout page can be valuable despite the default 150-word flag.

Compare the latest two finished runs with `large:true`, or specify exact `before` and `after` IDs. The comparison counts status, title, description, canonical and apparent indexability changes. Up to 500 examples per list are returned. A missing page could reflect a filter, a different budget or a blocked parent. In the regression fixture, one page acquired noindex and another returned 503. Only the first produced a noindex finding.

## 04 / Compare with actual crawler requests

```sh
node dist/cli.js reports run site.crawl-budget --params '{"url":"https://www.example.com/","file":"/path/to/single-origin-access.log","importantUrls":["https://www.example.com/pricing/"]}'
```

Supply a single-origin combined access log, CloudFront standard TSV with a `#Fields:` header, or Cloudflare HTTP NDJSON. Include the request method, complete request path with query, user agent, source IP, response status and timestamp. The CLI can read a local file. Local MCP needs the server operator's `--allow-files` setting. IP verification is on by default and uses provider ranges or forward-confirmed reverse DNS. Only verified requests enter the default totals. With `verify:false`, all matching user agents are self-declared. Neither case proves the page entered an index.

The verified-log test supplied four Googlebot claims, including a spoofed request for a second product. Three passed the fixture IP check, including a 404 and a query variant. Only one of two important product URLs appeared exactly. Counting claims instead would have made both products look covered. When no usable requests remain the report marks coverage unavailable.

### Did Google or Bing receive a successful response?

In a second synthetic fixture, **seven of eight** important URLs received a request. Only **two** received a direct GET with a 2xx response. One page returned 503 before two GETs returned 200. Another returned 206. Three successful GET requests reached two distinct URLs. A HEAD returning 200 and a POST returning 201 counted as attempts only.

| Field under `important` | What to check |
| --- | --- |
| `total`, `fetched` and `notFetched` | Count unique important URLs in the saved crawl, URLs with any matching request, and those absent from this log sample. Review `missing` separately for URLs outside the crawl. |
| `successfulGet` and `byDepth[].successfulGet` | Count unique URLs with at least one GET returning 200 through 299 directly on that URL. A 204 has no body and a 206 may deliver only part of it. Inspect response sizes and content separately. |
| `getRequestsByStatus` | Count GET requests in each class, including retries. Inspect 3xx for redirects and cache validation, 4xx for missing pages or access problems, and 5xx for server failures. `other` holds remaining status codes. |
| `getUrlsByStatus` | Count distinct URLs per GET status class. The page that recovered from 503 appears in both 5xx and 2xx. Adding the classes can double count it. |
| `unknownMethodRequests` | Count attempts with no usable method. These rows cannot establish a GET. With only missing methods, GET counts are null. With partial method coverage, read the results as lower bounds. |

A 304 can reflect cache validation. The report groups it with 3xx responses and excludes it from the redirect count. A 301 on an old page does not establish that a crawler requested the destination. Check for a separate GET to the destination. A request to `/pricing?ref=partner` alone cannot establish a request to `/pricing`. For Cloudflare include `ClientRequestMethod` and `ClientRequestURI`. For CloudFront include `cs-method`, `cs-uri-stem` and `cs-uri-query`.

The review threshold is at least 50 requests with at least 20% in one or more flagged categories. A redirect that also carries a query string counts once toward the combined share. Confirm that a parameter URL has no purpose before removing it. A log-only path may be a legitimate new page or a gap in the crawl. Date coverage depends on the supplied file. The default read limit is 100 MB. The file must include the user-agent field for crawler attribution.

## Limits and reproducible evidence

Defaults are 5,000 records, depth 50, four concurrent requests, five starts per second, 2 GB total and a checkpoint every 500 records. The configurable ceilings are 1,000,000 records, depth 1,000, 16 concurrent requests, 50 starts per second and 100 GB. The million-record ceiling is unbenchmarked. The high-rate test exception requires a literal loopback address and explicit private-network permission. The crawler honors declared delays through 60 seconds and stops on longer ones. Standard 4xx responses such as 401 and 403 at robots.txt provide no rules. HTTP 408, 425, 429 and 5xx pause acquisition.

The crawler considers 400 anchors per page, skips nofollow links and follows same-origin paths. It lists at most 50 declared sitemaps and checks up to 200 documents across two index levels, with up to 50,000 entries per document. Sitemap URL storage is capped at 32 MB and twice the record budget. The discovery ceiling is five times the page budget, bounded between 10,000 and 4,000,000. Redirect summaries trace up to 20 hops and 500,000 redirect sources. The crawl records first discovery depth, with redirect targets inheriting their source depth.

Run from the source checkout after installing dependencies.

```sh
npm run build
node --test test/large-crawl.test.mjs
node scripts/crawl-benchmark.mjs 100200
```

The benchmark serves a synthetic store over loopback, with 50 categories, 97,700 linked products, 501 sitemap-only products and paginated lists. The parent process computes expected counts from the fixture graph. It kills the worker at request 37,297 and starts a fresh process with the same store. The script compares status codes, depth distribution, duplicate groups, noindex, redirect chains and orphan counts, checks unique exported URLs and verifies no blocked page was requested. It also checks PageRank convergence. Temporary data is removed after the assertions.

The [captured run](large-crawl-benchmark.json) on Node 26.8.1, macOS arm64, produced 100,804 unique records including 100,202 HTTP 200 pages, 200 missing pages, 400 redirects and two blocked paths. It counted 977 duplicate-title groups, 977 duplicate-body groups, 968 noindex pages and 100 chains. Sixteen in-flight requests repeated. Graph analysis processed 5,499,932 edges in 23 iterations. The timed interval from worker launch through graph analysis took 35.536 seconds. The resumed worker peaked at 419,616 KiB resident memory. Synthetic HTML and local sockets make this a recovery and correctness test. Public-site throughput depends on page size, latency, rate limits and robots instructions.

## Copy this prompt

> Use @getwickedgrowth/seo locally to investigate [start URL]. Discover site.crawl-large, site.crawl-list, site.link-equity and site.crawl-budget. First inspect the latest saved run. If needed, start with 100 records at two requests per second and show the estimated transfer and runtime before expanding. Keep the crawl ID. For [important URLs], compare incoming links and internal PageRank with the URLs seen in [approved single-origin log file]. Skip logs if unavailable. Show important.fetched alongside important.successfulGet. Break out 3xx, 4xx and 5xx GETs, flag missing methods and distinguish verified requests from user-agent claims. Check indexing separately. Return three changes with source URLs and verification steps. Do not deploy changes.

## Keep the comparison tied to the release

Record both IDs when you take the baseline and the follow-up. A later monitoring job can change which two records count as the latest pair. To reproduce a decision, pass both IDs under `before` and `after` in `site.crawl-compare`. To check the latest pair, pass the start URL alone and choose `large: true` for disk-backed crawls. One ID is ambiguous and the report rejects it. If you supply the start URL with both IDs it must match both saved starts. The same scope check applies to a compact snapshot and URL in `site.finding-urls`.

Suppose the baseline began at /store/ and the next run began at the homepage. Even if both discovered a product, the different starting points can change its depth and incoming link counts. Use `site.crawl-list` for the exact start URL and inspect coverage before attributing a difference to a release.
