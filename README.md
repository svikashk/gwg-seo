# GWG SEO

Open source SEO and AI search toolkit for your AI agent: research keywords, track rankings and backlinks, fix pages, and tie the work to pipeline. It runs
in the terminal, in Node.js applications and in any agent with an MCP client.
Keyword, backlink, live rank and AI model data comes from your own provider
accounts, after you approve the cost. Reports separate observations from recommendations
and include the limits of the acquired evidence.

Requires Node.js 22.19 or newer. Public HTML audits need no account or API key.

To use it from Claude Code, Codex, Grok Build or another agent, add the skill:

```sh
npx skills add svikashk/seo-aeo-toolkit --skill seo-aeo-toolkit
```

The installer asks which agents should get it. Then ask your agent an SEO question.
The skill picks the report. If GWG SEO is not installed, your agent asks first and
then runs it with `npx`.
To use GWG SEO as a command, a library or an MCP server, see [Install](#install).

For command examples and output formats, see the [CLI guide](https://www.getwickedgrowth.com/seo/cli/).
To check a site in your browser, open the [SEO tools directory](https://www.getwickedgrowth.com/seo/tools/).
For HTTP status, log coverage and performance examples, read [how to verify technical findings](docs/technical-evidence.md).
For ranking updates, [replay a daily export without credentials](docs/search-analysis.md#repeat-the-comparison-with-a-file) or compare a connected property across Pacific dates.
For AI traffic, [download all observed page rows](docs/search-ai.md#download-every-observed-ai-page) with `exportPages: true` and check earlier-only URLs before diagnosing losses.
For weekly visibility checks and calendar comparisons, see [how to compare the same samples](docs/reporting-evidence.md).
For a monthly review, compare two Search Console Pages exports in the
[monthly SEO report generator](https://www.getwickedgrowth.com/seo/tools/monthly-seo-report/).

To see what is configured without contacting Google or a target website, run
`gwg-seo reports run setup.status --params '{"localOnly":true}'` after installation.
For a saved project use `gwg-seo project status example` to check the
[weekly event and organic approval](docs/project-safety.md#check-setup-offline).
Without localOnly, a URL or project can trigger website checks even with
checkGoogle false. Google checks are enabled by default in connected mode. An existing authorized
service account can handle private reads. A listed property still needs a recognized
role and a successful read for the operation you want. Check GA4 separately.

If an audit returns a finding code, look it up locally. For example, run
`gwg-seo reports run site.finding-guide --params '{"code":"audit-canonical"}'`.
Check the listed URLs against their intended canonical targets before changing a
template. A duplicate may correctly point elsewhere. Omit the code for the
catalog in your installed version. The lookup explains the check without fetching
a page. Use the original report to see which observations triggered it.

Use [crawler response comparisons](docs/crawler-responses.md) to check dated GET statuses against a saved policy with no network traffic. For verified sitemap coverage, inspect a permitted log with `site.ai-bot-fetches`.

For a failed crawler access or file check, [interpret the HTTP evidence](docs/llms-evidence.md) before editing robots.txt or removing a link.

For a provider-free exercise, [analyze saved answer text](docs/manual-answers.md).
The CLI accepts report JSON through `--params-stdin`. This keeps private inputs
out of process arguments and shell history. It does not authorize sharing the output.

## Install

Install the latest published npm release in the project where you want to use the CLI, library, or MCP server. Check the installed version before following a version-specific example. The [installation guide](https://www.getwickedgrowth.com/seo/installation/) covers the public package. The examples below target version 0.7.3.

```sh
npm install @getwickedgrowth/seo@latest
npx --no-install gwg-seo --version
npx --no-install gwg-seo --help
npx --no-install gwg-seo audit https://www.example.com/
```

For an MCP client, run `npx --no-install gwg-seo mcp config` from that project.
It prints the configuration for this installed copy. The package is local stdio
MCP, not a hosted URL. See the MCP section below for tools and agent setup.

For a global terminal command, use `npm install --global @getwickedgrowth/seo@latest`.
The package supplies one command, `gwg-seo`. If another package owns that name,
use the project-local installation. Do not force an overwrite. Nothing in the
package automatically edits your agent configuration or installs a global link.

## Update

```sh
gwg-seo update
```

This installs the newest release over a global copy. It also refreshes the
`seo-aeo-toolkit` skill if you added it with `npx skills add --global`. For a
project copy, run `npm install @getwickedgrowth/seo@latest` in that project. With
npx, use `npx @getwickedgrowth/seo@latest`.

From version 0.7.3, `gwg-seo` tells you when a newer release exists, at most once
a day. It asks npm after a report that used the network, sends nothing about you
or the site, and never updates anything by itself. Set `GWG_SEO_UPDATE_CHECK=0`
to turn it off. When a coding agent runs the report, the line asks the agent to tell
you. [PRIVACY.md](PRIVACY.md#update-check) has the details.

## Build from source

For the 0.7.4 source version described below, build from this repository:

```sh
npm ci
npm run check
npm run test:install
npm pack
```

Install the resulting archive in another project:

```sh
npm install /absolute/path/to/getwickedgrowth-seo-0.7.4.tgz
npx --no-install gwg-seo --help
npx --no-install gwg-seo audit https://www.example.com/
```

## Terminal use

```sh
gwg-seo start
gwg-seo audit https://www.example.com/
gwg-seo crawl https://www.example.com/ --max-pages 20 --max-depth 3
gwg-seo reports list
gwg-seo reports describe site.sitemap
gwg-seo reports run site.sitemap --url https://www.example.com/sitemap.xml
```

`start` prompts for a URL in an interactive terminal. In automation it prints
help instead of waiting for input. Commands print JSON by default. Operational
errors go to stderr as JSON with exit code 1. Observed website defects are report
findings, so a completed audit still exits 0.
Bulk crawls retain per-URL failures in a partial or unavailable report. Exit 0
means a report was produced; inspect its coverage before treating acquisition
as successful.

### Read coverage before prioritizing work

[Check the topic map and FAQ examples](docs/search-analysis.md#should-i-act-on-the-topic-map)
before proposing a new page. A missing landing page can reverse the recommendation.
The examples separate query limits, hidden groups and skipped page checks.


A complete result means the report finished its stated scope without a known
gap. One raw HTML response can be complete even if it contains a broken link.
A complete sitemap parse says nothing about whether Google indexed its URLs.
Search Console can omit anonymized queries even below the row limit. With
`maxRows: 100`, a response containing exactly 100 rows stays partial because
more rows may exist. A missing row never establishes zero clicks.

In schema v1, `coverage.reasons` keeps all messages for existing clients.
Where available, `coverage.notes` identifies the subset that explains the
method, such as reading raw HTML. Use `coverageGaps(result.coverage)` from
the Node library for the remaining messages. On older reports this returns
all reasons. Always read `coverage.status` first. A partial result can still
support individual findings. An unavailable result cannot support an all-clear.
HTML and Markdown separate these messages. CSV remains a data table, so keep
the JSON with it for coverage and provenance.

For `site.internal-links`, look at `orphansConfirmed` before acting on
`orphans`. A list of 40 crawled pages can still miss one of 40 sitemap
entries. Restore blocked or failed reads, check limits, and verify the graph
again. Even a complete raw crawl misses links inserted by JavaScript.

Save a reusable project and a baseline:

```sh
gwg-seo project add example --url https://www.example.com/ \
  --site sc-domain:example.com --property 123456789
gwg-seo crawl --project example --save
gwg-seo snapshots list
gwg-seo snapshots show <snapshot-id>
gwg-seo snapshots diff <before-id> <after-id>
gwg-seo audit --project example --format html --output ./audit.html
```

Fix first, then verify (all state stays in the local storage directory):

```sh
gwg-seo reports run project.profile --project example --params '{"action":"set","conversionPages":[{"match":"/pricing","value":400}]}'
gwg-seo reports run project.baseline --project example
gwg-seo reports run issues.sync --project example
gwg-seo reports run issues.next --project example --format markdown
gwg-seo project today example --format markdown
gwg-seo reports run issues.update --project example --params '{"id":"<issue-id>","action":"ship","date":"2026-12-01"}'
gwg-seo reports run issues.outcomes --project example
gwg-seo reports run reporting.progress --project example --format csv
gwg-seo schedule --project example            # prints a launchd plist or crontab lines
gwg-seo schedule --project example --install  # opt-in: writes and loads them
```

[Track a saved canonical path or language pair](docs/outcomes.md#track-one-saved-canonical-path-or-language-pair) from the original crawl through a dated follow-up. Missing evidence stays pending. The weekly check reads completed captures and never starts a large crawl.

`issues.next` ranks by score = impact x confidence / effort, where impact is the
affected pages' recent clicks and impressions, scaled by the kind of fix, your
page values and severity, and a multiplier learned from your own past outcomes
(bounded to 0.75 to 1.25). Use [the interactive daily review](docs/commercial-priority.md)
to compare this base ranking with one confirmed GA4 event or one organic
CRM measure. Choose 6 for [qualified contacts in target industries](docs/commercial-priority.md#match-industry-and-stage). Confirm the exact values and minimum stage first. Choose 7 to [review pipeline on declining pages](docs/commercial-priority.md#review-pipeline-on-declining-pages) using two equal search periods. Use `commercial.uniqueObserved` for all matched pages and sum
`countOnce` for the displayed rows. Several fixes can share a page and its
business evidence. Check `commercial.decision` for the first task at base,
half and standard bonus. The [sensitivity example](docs/commercial-priority.md#does-the-first-choice-depend-on-the-bonus)
shows when the recommendation changes. The ranking excludes overlapping shipments on the same
page from learning. Missing evidence leaves the affected positions unchanged. `issues.outcomes` reports a checkpoint only once
its after-window is complete in Search Console. At shipment, optionally record
[unchanged comparison pages](docs/outcomes.md#what-if-similar-pages-gained-more)
with `controlUrls`. Review the difference in percentage points alongside the raw
movement and the seasonal comparison. The scheduled weekly job runs
`issues.sync`, `issues.outcomes` and `reporting.progress`; the daily job runs
URL Inspection on exact conversion and high-value pages. A different Google
canonical across two dated passing inspections creates a [separate review](docs/scheduled-evidence.md).
Read it locally with `gwg-seo reports run issues.list --project example --params '{"canonicalReviews":true}'`.
Regressions and new error findings go to
`alerts-<project>.json` and `alerts-<project>.log` in the storage directory and
to stderr. A profile `webhookUrl` (HTTPS) receives alerts and the weekly summary
as JSON only when a run sets `notify` (scheduled delivery requires scheduledNotifications in the profile). `--format csv`
exports one main table. Use `--format evidence-csv` to keep typed values, evidence paths and limits together. [See the export examples](docs/report-exports.md).

Output files are created exclusively and will not overwrite existing files.
Snapshots remain until you remove them from the local storage directory. A
snapshot comparison identifies added and absent observations; an absent finding
is not proof of a fix when the set of acquired pages changed.

## Resume a large crawl

From the source checkout, start a sample and resume the same run once you have checked the volume, scope and byte allowance. Use a domain you control.

```sh
node dist/cli.js reports run site.crawl-large --params '{"url":"https://www.example.com/","maxPages":120000,"maxBytes":12000000000,"runLimit":100,"requestsPerSecond":2}'
node dist/cli.js reports run site.crawl-list --params '{"url":"https://www.example.com/","large":true}'
node dist/cli.js reports run site.crawl-large --params '{"url":"https://www.example.com/","resume":true}'
node dist/cli.js reports run site.link-equity --params '{"url":"https://www.example.com/","importantUrls":["https://www.example.com/pricing/"]}'
```

Run `site.hreflang` with a completed `crawlId` to inspect saved HTML, HTTP Link and sitemap declarations without new requests. Filter by `channel`, `language` or `returnStatus`. Compare `missing` with `unknown` before recommending a change.

Run `site.canonicals` with the completed `crawlId` and `problemsOnly:true` to trace preferred URLs without another fetch. Check `inCycle` before counting loop members. Inspect `reason` on unknown destinations and follow `nextOffset` for more rows.

The disk-backed crawl writes page CSV and JSONL files plus summary JSON, Markdown and CSV in the local store. The [large crawl guide](docs/large-crawl.md) covers limits, crawler log verification, snapshot comparisons, an agent prompt and the reproducible 100,804-record local crash and recovery test.

## Which action counts as a conversion?

Choose an action you can verify in your business, such as a confirmed meeting or a completed order. In a terminal, start with an existing project. For a new project the first command offers the same setup.

```sh
gwg-seo project add example --url https://www.example.com/ --property 123456789
gwg-seo project conversions example
gwg-seo reports run analytics.conversions --project example
```

The setup shows recent GA4 event names and counts. Pick a number or enter the exact case-sensitive name. Review the occurrences and key events, give the action a business label and confirm before saving. Weekly progress reads the selected event. Press Enter at the selection step to keep your previous choice. No GA4 configuration changes are made.

With a new project and an explicit `--event`, inspect the preview even when
`projectCreated` is true. A result with `saved: false` leaves the event unset.
Check `gwg-seo project status example` offline. Only after separate approval,
use `gwg-seo project checkpoints example` for organic comparisons.
I [replayed a fictional booking from setup through day 90](docs/conversions.md#follow-a-booking-from-setup-through-day-90).
If the weekly job reports a change in settings, review the project and any completed issues before retrying.

I verified discovery against an authorized GA4 property on December 13, 2026. The exact filter for `page_view` reconciled the observed total with the landing-page and source breakdown. I used it to test the filter only. I saved no conversion goal. The [conversion guide](docs/conversions.md) covers examples, testing and how to change your choice.

Choose a CRM only for qualification, pipeline or closed-won amounts. Use one input per run. The two CRM reports accept a pseudonymized offline export, a read-only HubSpot connection or an explicit `provider: "salesforce"` with field mappings. Salesforce coverage is fixture-tested. See [Salesforce setup](docs/salesforce.md). A CRM contact and a GA4 occurrence use different units and dates. Avoid connecting them by page alone.

## Read-only integration checks

I checked Bing Webmaster Tools on December 13, 2026. A small keyword sample returned 12 weeks and ten related terms. The site overview returned 290 daily rows and 179 crawl rows. The homepage inspection succeeded, failed once on a repeat and succeeded on an isolated retry. The report shows missing sections in `failures`. Absent click totals and unavailable average positions stay null. To reproduce, set `BING_SITE` to a verified site and `BING_WEBMASTER_API_KEY` locally and run `node scripts/verify-bing.mjs`. Set `BING_INDEX_ONLY=1` to retry the site's URL inspection alone.

I also tested the HubSpot reader on an authorized small cohort. The contact search succeeded. An incomplete batch response prompted a second check with explicit per-contact reads. The reads confirmed empty associations. The test verified how the reports handle missing first visits and a separately recorded conversion page. Positive deal amounts and AI attribution were tested on fictional cohorts. The [CRM guide](docs/crm.md) covers the read limits and how to repeat the check.

## Worked examples and verification

- [Choose an export, check missing values and reuse a snapshot](docs/report-exports.md)
- [Find a report and request a compact agent response](docs/mcp-evidence.md)
- [Interpret daily inspections and weekly summaries](docs/scheduled-evidence.md)
- [How to check search coverage and missing comparisons](docs/search-coverage.md)
- [Inspect a partial query sample](docs/search-analysis.md#how-much-of-the-query-list-did-i-see)
- [Recover a saved keyword list](docs/local-recovery.md)
- [When commercial evidence changes today's ranking](docs/priority-scope.md)
- [Citations, missing samples and GA4 referrals](docs/citation-ledger.md)
- [Disclosed searches, missing attempts and repeated phrases](docs/query-traces.md)
- [Commercial priorities for AI answers and citation gaps](docs/ai-commercial.md)
- [Domain registration and favicon discovery](docs/site-identifiers.md)
- [Reproducible comparison with the 0.5.0 candidate](docs/benchmark.md)
- [Search segmentation, traffic diagnostics, forecasts and conversion weighting](docs/search-analysis.md)
- [Competitive research, provider choices and cost previews](docs/competitive-research.md)
- [Scenario comparison and break-even planning](docs/investment.md)
- [HubSpot, Salesforce and offline CRM attribution](docs/crm.md)
- [Business priorities, issue tracking and outcome measurement](docs/outcomes.md)
- [Local edit approval, Markdown tickets, regression gates and CDN logs](docs/review.md)
- [Disk-backed crawls, limits and a crash recovery test](docs/large-crawl.md)

## Implemented reports

149 reports. `Needs` lists what a report uses: `web` (public
HTTP fetches, no key), `google-search-console` / `google-analytics` (your Google
identity), `bing-webmaster`, `dataforseo`, `ahrefs`, `llm`, `pagespeed` and `google-api-key` (your own provider
keys), `hubspot` and `salesforce` (alternative read-only CRM inputs, both optional with an offline export), `snapshots` (local storage) and `local-file` (operator-approved file reads).
`gwg-seo reports list` prints the same catalog as JSON.

### Site and crawl (46)

| ID | Needs | What it does |
| --- | --- | --- |
| `page.audit` | web | Inspect fetched HTML for titles, headings, canonicals, directives, links, images, and JSON-LD. Does not render JavaScript. |
| `page.favicon` | web | Inspect favicon links, HTTP status, image headers, MIME and sizes from public HTML. No API charge. Reads up to ten declarations and checks a conventional fallback when needed. |
| `page.meta` | web | Check one page’s title and meta description (characters, approximate pixel width, desktop and mobile truncation risk), robots meta and X-Robots-Tag rules, canonical, H1 to H6 outline with level skips, images without alt text, lang and viewport. From the fetched HTML and headers. |
| `page.social-cards` | web | Check Open Graph and X card tags for one page: required and recommended properties, what X falls back to, and the share image itself (status, type, size, dimensions read from the file header, aspect ratio against card limits). |
| `page.text` | web | Readability and term analysis of a page’s visible text or pasted text: words, sentences, Flesch reading ease and grade level, longest sentences, a passive-voice estimate, top one to three word terms with density, and optional keyword density and placement in the title, H1, first 100 words and subheadings. |
| `setup.status` | none | Check Google access, project, robots.txt, sitemap and provider credential presence. Set localOnly to true for a private offline check of saved settings, the weekly GA4 choice and separate organic checkpoint approval. |
| `site.access-logs` | local-file | Summarize a local common/combined, CloudFront standard TSV or Cloudflare HTTP NDJSON access log by crawler family: hits, status codes, top paths, and crawl frequency. With verify, checks claimed crawlers against published IP ranges and reverse DNS and counts spoofed requests. |
| `site.ai-bot-fetches` | local-file, web | Compare exact sitemap addresses with logged GET 200 responses. Separate claimed and verified AI traffic, unsuccessful requests, dates and restrictions under current robots rules. Optional IP verification. |
| `site.bot-access` | web | Evaluate robots.txt for search and AI crawlers. Compare optional dated GET responses with the policy. Supply robotsText for offline analysis. A claimed crawler name does not verify identity. |
| `site.broken-url-redirects` | web | Find broken internal URLs (from a crawl and, optionally, Search Console pages with impressions) and suggest redirect targets among live pages. |
| `site.canonicals` | web | Check canonical chains, loops, conflicts, redirects, noindex, errors, blocked targets, URL mismatches, sitemaps and internal links. Use crawlId for an offline graph of a completed large crawl including HTTP Link declarations. |
| `site.crawl` | web | Crawl same-origin HTML links under page, depth, robots, request, and byte limits. Optionally seeds from sitemaps declared in robots.txt. Includes duplicate-title observations. |
| `site.crawl-budget` | local-file, snapshots, web | Join a saved large crawl with a local access log: verified Google and Bing crawler requests by URL template and depth, important URLs attempted and served a direct 2xx GET, separate 3xx/4xx/5xx counts, and requests for noindex and parameter URLs. |
| `site.crawl-compare` | snapshots | Compare two saved crawls: added/removed pages, status, title, canonical, and indexing changes, plus new and absent findings. Pass two IDs, or a url to compare its latest two. Large crawls are compared by streaming from disk. |
| `site.crawl-large` | web, snapshots | Crawl up to 1,000,000 same-origin pages to local disk with checkpoints and resume. Exports every page to CSV and JSONL and summarizes status codes, indexability, depth, duplicate titles, descriptions and content, sitemap orphans, redirect chains, slow pages and URL templates. |
| `site.crawl-list` | snapshots | List saved crawl snapshots for a start URL, newest first. With large=true, include disk-backed crawls and their resume status. |
| `site.crawl-save` | web, snapshots | Crawl a site and save a compact local snapshot for later comparison with site.crawl-compare. |
| `site.crawl-watch` | web, snapshots | Crawl, compare with the latest saved crawl of the same start URL (status regressions, new noindex, canonical changes, new findings), and save the new crawl. |
| `site.cwv-history` | google-api-key | Field Core Web Vitals and regressions from CrUX History for one origin or URL. Preview saved crawl samples offline, then confirm URL checks by template and device. Google reads require GOOGLE_API_KEY. |
| `site.dns` | web | Look up A, AAAA, CNAME, MX, NS, TXT, CAA and SOA records for a domain and check email authentication: SPF (with the 10-lookup limit counted through includes), DMARC policy and reporting, and DKIM for selectors you name. |
| `site.finding-guide` | none | Explain a finding code: what it means, why it matters, how to verify it, and common false positives. Omit code to list all. |
| `site.finding-urls` | web, snapshots | List the exact URLs behind one finding code, from a saved crawl snapshot or a fresh crawl. |
| `site.freshness` | web | Compare declared publication and update dates with sitemap lastmod and HTTP Last-Modified. Flags stale pages, conflicting or future dates, generated sitemap lastmod, outdated title years, and old pages with time-sensitive wording. |
| `site.hreflang` | web | Validate hreflang codes, self references, return links, conflicts, x-default and target health across HTML, HTTP Link headers and sitemaps. Supply a completed crawlId for offline analysis by language and return status. |
| `site.http-headers` | web | Redirect chain, status and response headers for a URL: security headers, HSTS, caching, content type and charset, compression, X-Robots-Tag, canonical Link headers and Server-Timing. Optionally a status check for up to 50 URLs. |
| `site.indexnow` | web | Prepare an IndexNow notification for changed URLs (a list, or sitemap URLs with lastmod since a date) and verify the key file. Dry run by default; only submit: true sends it. Use expectedBatch to detect changes to the approved URL list. |
| `site.internal-links` | web | Map the internal link graph: inlinks per page, click depth, orphan sitemap URLs, dead ends, and anchor text summary. |
| `site.link-check` | web | Verify every internal and external link and image target found in a crawl. Separates broken (404/410) from redirected, erroring, and blocked or unverifiable targets. |
| `site.link-equity` | snapshots | Internal PageRank from a saved large crawl: the pages that collect the most internal link equity, high-equity pages with low value (noindex, errors, canonicalized, thin), and how your important URLs rank. |
| `site.link-suggestions` | web | Suggest internal links (source page, target page, anchor text) from TF-IDF content similarity across a crawl, skipping pairs already linked. Optional Search Console demand boosts targets with impressions. |
| `site.migration-check` | web, local-file, snapshots | Check a redirect map (old URL, new URL) against the live site: each old URL should 301 or 308 in one hop to its mapped page, which must answer 200, be indexable and self-canonical, and keep the old title topic. Flags wrong targets, chains, temporary redirects, broken or noindex targets, and pages from a saved pre-migration crawl missing from the map. The file and crawl are optional. |
| `site.migration-plan` | snapshots | Propose a redirect map from old and new URL lists (or two saved crawls) by URL path and title similarity, with a confidence per pair and lists of old and new URLs left unmatched. A proposal only; nothing is applied. Saved crawls are optional. |
| `site.pagespeed` | pagespeed | PageSpeed Insights lab metrics and Chrome UX Report field Core Web Vitals for up to 5 URLs, mobile and desktop. Optional PAGESPEED_API_KEY (falls back to GOOGLE_API_KEY). |
| `site.redirects` | web | Trace redirect chains for URLs and their http/https, www/non-www, and trailing-slash variants. Flags loops, long chains, temporary redirects, and unconsolidated variants. |
| `site.registration` | web | Read the exact domain’s public RDAP registration event and age in days via IANA. No API key or provider charge. Registries can suppress dates or throttle requests. |
| `site.render-compare` | web | Compare raw HTML with the browser-rendered DOM (optional Playwright): title, description, canonical, robots, H1, word count, internal links and JSON-LD. Preview a saved crawl by URL template offline before confirming fresh comparisons. |
| `site.robots` | web | Evaluate a URL against robots.txt for GWG-SEO and list declared sitemaps. |
| `site.schema-generate` | web | Suggested JSON-LD for up to 10 pages built only from what each page shows: Organization, WebSite, BreadcrumbList, Article or BlogPosting, Product or SoftwareApplication when a price is visible, and FAQPage when visible questions and answers exist. Each property names the element it came from; required properties the page does not show are listed to fill, never invented. |
| `site.schema-match` | web | Check that what your structured data claims is what readers see, for up to 10 pages: names and headlines, prices and currency, rating values and counts, FAQ questions and answers, author names, published and modified dates, and product availability. |
| `site.schema-validate` | web | Check JSON-LD against Google rich-result required and recommended properties for common types (Article, FAQPage, HowTo, Product/Offer, BreadcrumbList, Organization, LocalBusiness, Person, Event, Recipe, VideoObject, SoftwareApplication, Review/AggregateRating). Presence and format checks, not eligibility. |
| `site.seo-audit` | web | A scored SEO audit of a site from one URL: crawls a small sample of pages and checks indexing, titles and descriptions, headings, thin pages, status codes, redirects, structured data, the sitemap, and search and AI crawler access, with a 0 to 100 score, a score per area, and the fixes worth the most points. |
| `site.sitemap` | web | Parse a single XML sitemap or index with bounded entries. Does not fetch listed URLs. |
| `site.sitemap-generate` | web | Build an XML sitemap from crawled HTTP 200 HTML pages with no detected noindex and either no canonical or a single self-canonical. Include declared modification dates and explain exclusions. |
| `site.template-audit` | web | Audit programmatic (templated) pages: group by URL template, detect near-duplicate text, thin pages, duplicate descriptions, and missing canonicals. |
| `site.tls` | web | Inspect a host’s TLS certificate with one handshake: issuer, names covered and whether the host matches, validity dates and days to expiry, chain trust, protocol and cipher, plus whether http:// redirects to https://. |
| `site.url-batch` | web | Audit a list of up to 100 URLs (titles, canonicals, directives, headings, images, JSON-LD) with robots and per-host pacing. Fetched HTML only. |

### Index (URL Inspection and sitemaps) (5)

| ID | Needs | What it does |
| --- | --- | --- |
| `bing.index-check` | bing-webmaster | What Bing knows about up to 50 URLs on a verified site: HTTP status, last crawl and discovery dates, document size, and anchor count, with stale-crawl and error-status flags. Uses Bing Webmaster Tools. |
| `index.action-plan` | google-search-console | Inspect URLs and bucket them into concrete actions: blocked, noindex, fetch failures, canonical mismatch, crawled or discovered not indexed, unknown to Google. |
| `index.changes` | google-search-console, snapshots | Compare verdicts, coverage and canonical URLs with the last usable observation per URL across up to 100 local property snapshots. |
| `index.inspect` | google-search-console | Google URL Inspection for up to 100 URLs (listed or from a sitemap): verdict, coverage state, canonicals, last crawl. |
| `search.sitemaps` | google-search-console | Every sitemap submitted in Search Console: when it was last submitted and downloaded, whether it is pending or an index, warnings, errors, and submitted URL counts by type. Optionally fetches each sitemap to count the URLs it lists today. Data from the Search Console Sitemaps API. |

### Search Console, GA4 and Bing (37)

| ID | Needs | What it does |
| --- | --- | --- |
| `analytics.conversions` | google-analytics | List GA4 event names and let the user choose. Preview an exact event and GA4 key events by landing path, session source and channel, including organic search and assistant signals. Read-only access to GA4. Optional remember saves the confirmed event locally. |
| `bing.overview` | bing-webmaster | Bing Webmaster Tools overview for a verified site: daily clicks and impressions, top queries, top pages, crawl stats, and crawl issues. Free API; needs BING_WEBMASTER_API_KEY. |
| `bing.query-pages` | bing-webmaster | Which of your pages Bing shows for each query, with clicks, impressions, and average position per page, flagging queries split across pages. Uses Bing Webmaster Tools for a verified site. |
| `google.analytics` | google-analytics | Read GA4 organic-search landing pages with sessions, engaged sessions, and key events. |
| `google.search` | google-search-console | Read bounded Search Console rows for explicit dates and dimensions. |
| `google.sites` | google-search-console | List Search Console properties accessible to the configured Google identity. |
| `search.agent-queries` | google-search-console | Classify Search Console query patterns as human-like, agent-like or uncertain using wording and click signals. Review page shares or score wording offline against two reviewer files. Patterns cannot identify who searched. |
| `search.ai-referrals` | google-analytics | GA4 sessions referred by AI assistants (ChatGPT, Perplexity, Claude, Gemini, Copilot and others), by assistant and landing page, versus the previous window, reconciled with GA4's own AI Assistant channel with an optional exact conversion event measured separately. |
| `search.appearance` | google-search-console | Clicks, impressions and CTR by search appearance (rich result types, video and other result features) for a window versus the previous one, with the top pages for the leading appearances and the appearance types that lost most of their impressions. Data from Search Console. |
| `search.before-after` | google-search-console | Before and after a change date for a list of URLs or a page regex, using equal windows that exclude the change day. |
| `search.branded-split` | google-search-console | Branded versus non-branded Search clicks, impressions, CTR and position for a window versus the previous one, with the top non-branded queries and pages and the pages whose growth comes from non-branded queries. Uses Search Console’s own branded classification (data from February 21, 2026), or your brand terms when Google has none. |
| `search.cannibalization` | google-search-console | Queries where two or more of your pages each take a meaningful share of impressions. Optional audience filter uses query wording alone. |
| `search.ctr-gaps` | google-search-console | Builds this site’s CTR-by-position curve, then lists query and page pairs whose CTR is below a fraction of it. Optional audience filter uses query wording alone. |
| `search.daily-anomalies` | google-search-console | Daily clicks or impressions with anomalies flagged against a rolling median and median absolute deviation. |
| `search.decay` | google-search-console | Pages losing clicks versus the previous equal window, and optionally versus the same window a year earlier. Optional audience filter uses query wording alone. |
| `search.faq-brief` | google-search-console | An FAQ brief per page from the question-shaped, long and agent-like queries it already appears for in Search Console: de-duplicated questions with impressions, a suggested FAQ wording for each, and (optionally) whether key words match a subheading or paragraph in the fetched HTML. |
| `search.forecast` | google-search-console | Project weekly clicks for specific pages or queries from observed weekday medians. Includes a last-week holdout, missing dates and assumptions. |
| `search.forum-queries` | google-search-console | Separate community and review signals from comparison, shortlist and alternatives queries. |
| `search.hourly` | google-search-console | Hourly Search clicks and impressions for about the last 10 days: a typical hour-of-day profile, daily totals, and the latest 24 hours versus the same hours a week earlier, to catch fresh drops before daily data settles. Data from Search Console’s preliminary hourly data. |
| `search.local-queries` | google-search-console | Queries with local modifiers (near me, open now, postcode patterns and your own place list), grouped by modifier and place. |
| `search.opportunities` | google-search-console | Prioritize Search Console rows with average positions 4-20 and a minimum impression threshold. No traffic forecasts. |
| `search.overview` | google-search-console | Clicks, impressions, CTR, and position for a window versus the previous equal window, with top queries, top pages, and the biggest movers. Optional audience filter uses query wording alone. |
| `search.page-queries` | google-search-console | For one page, splits its queries into current wins (top 3), striking distance (4-20), and CTR gaps against the site curve. Optional audience filter uses query wording alone. |
| `search.page-two` | google-search-console | Pages whose impression-weighted average position is 10-20, with the queries that drive their impressions. Optional audience filter uses query wording alone. |
| `search.prompt-drafts` | google-search-console | Turns your top search queries into conversational prompts grouped by intent, for testing in AI assistants. Template based; no model is called. |
| `search.query-clusters` | google-search-console | Groups queries by their most common shared term (stopwords removed, light stemming) and totals each cluster. Optional audience filter uses query wording alone. |
| `search.query-pages` | google-search-console | Which of your pages rank for a query (exact) or a query regex, with each page’s metrics. |
| `search.quick-wins` | google-search-console | Query and page pairs at average positions 4-10 whose CTR is below this site’s own median CTR for that position. Optional audience filter uses query wording alone. |
| `search.rank-tracking` | google-search-console, snapshots | Search Console positions for a saved keyword list (keywords-<list> in local storage), optionally saved and compared with the previous saved run. |
| `search.refresh-queue` | google-search-console | Scores pages for a content refresh from lost clicks, striking-distance impressions, and CTR shortfall, and explains each score. Optional audience filter uses query wording alone. |
| `search.segment-trends` | google-search-console | Compares a window with the previous one by URL segment, device and country. Set queryGroups to include brand, category and commercial intent trends. |
| `search.striking-distance` | google-search-console | Query and page pairs ranking just off page one (default average position 11-20) with meaningful impressions. Optional audience filter uses query wording alone. |
| `search.surfaces` | google-search-console | Clicks and impressions per Google surface (Web, Image, Video and News search results, Discover, Google News) for a window versus the previous one, each surface’s share of clicks, and its top pages. Data from the Search Console Search Analytics API. |
| `search.template-performance` | google-search-console | Groups pages into URL templates (for example /tools/*), totals each template, and flags templates where most pages earn no clicks. |
| `search.topic-map` | google-search-console | Cluster Search Console queries and pages into topics (TF-IDF over query words and page paths, deterministic). Per topic: pages, queries, clicks, impressions, position. Flags thin topics, demand without a dedicated page, and topics split across pages. |
| `search.update-impact` | google-search-console | Compare equal windows outside a rollout. Supply dailySample and dates offline or use Search Console with explicit dates or latestCompleted. Check overlaps and missing days. |
| `search.update-winners-losers` | google-search-console | Compare matched pages and segments outside an update. Review position bands, overlapping comparisonEvents and daily coverage. |

### Reporting (16)

| ID | Needs | What it does |
| --- | --- | --- |
| `crm.ai-referral-pipeline` | hubspot, salesforce, google-search-console | Compare qualified contacts and attributed deal value by assistant and landing page using first-touch signals from HubSpot, Salesforce or an offline export. Check industry and lifecycle stage together. Search Console context is optional. |
| `crm.organic-pipeline` | hubspot, salesforce, google-search-console | Compare CRM source and landing page cohorts from HubSpot, Salesforce or an offline export. Filter to organic search, count contacts meeting both industry and stage criteria, and compare qualified open pipeline with declines in Search Console clicks and average position. Each shared deal gets one credit. |
| `issues.list` | snapshots | List issues in a project ledger, optionally filtered by status, with their evidence, change and history. |
| `issues.next` | snapshots | Rank today’s fixes with a change, verification step, evidence, confidence, effort and an illustrative click range. Use one saved GA4 event or organic CRM measure, including qualified contacts in approved industries or pipeline on pages losing clicks and position. Count each landing page once and exclude overlapping deployments from learning. |
| `issues.outcomes` | snapshots, google-search-console, web | Check shipped fixes after 7, 28, 56 and 90 days. Verify saved canonical paths and exact language pairs against a fresh completed crawl. Compare available Search Console windows with noise and year-over-year checks, optional controls and a selected organic GA4 event. |
| `issues.sync` | web, snapshots | Maintain a local issue ledger with web, search and index checks. Import saved report batches with snapshots and sources set to an empty list. Imports open new issues only. Explicit rechecks can close or reopen them. |
| `issues.update` | snapshots | Accept, dismiss (with a reason), reopen or mark an issue shipped (with date, note, optional commit URL and unchanged comparison pages). Dismissed issues stay dismissed across syncs. |
| `project.baseline` | snapshots, google-search-console, web | Capture a dated baseline for a saved project: Search Console totals and conversion page clicks when a property is configured, otherwise the scored web audit. Later progress reports compare against it. |
| `project.profile` | snapshots | Save project goals, ideal customers, offerings, competitors, page values, brand terms, update dates and an optional alert webhook locally. Define target CRM industries and a minimum lifecycle stage separately. |
| `reporting.action-list` | google-search-console | One ranked action list combining quick wins, CTR gaps, decaying pages, and cannibalization, with optional conversion weighting from supplied organic session counts, evidence and a verification step. Optional audience filter uses query wording alone. |
| `reporting.investment` | none | Compare SEO investment plans on modeled contribution, payback, break-even traffic and downside under 25% fewer visits. Uses supplied assumptions only. |
| `reporting.month-plan` | google-search-console | Lays the top fixes out as four weekly batches for a month, with a measurement step for each batch. Optional audience filter uses query wording alone. |
| `reporting.month-review` | google-search-console | A calendar month versus the previous month and the same month a year earlier: totals, page and query movers, devices, and segments. Optional audience filter uses query wording alone. |
| `reporting.progress` | snapshots | Weekly progress for a project: issues opened, shipped, verified and regressed, outcome checkpoints reached, optional saved GA4 event counts, the top three next fixes, and baseline versus now. |
| `reporting.share-of-voice` | snapshots | Weekly share-of-voice trend per topic group, combining saved rank snapshots (search.rank-tracking, keywords.live-rank), saved AI mention runs, and optionally Search Console clicks. Uses whichever sources are saved and names the missing ones. The score formula is in the output. |
| `reporting.summary` | google-search-console | A plain-language summary of the overview (totals, change, biggest movers) written from the numbers by fixed rules. No model is called. Optional audience filter uses query wording alone. |

### AI visibility (18)

| ID | Needs | What it does |
| --- | --- | --- |
| `ai.answer-compare` | web | Head-to-head answer-engine comparison of your page against up to 3 competitor pages for one question: word count, answer-first opening, question headings, schema types, freshness, author, outbound citations, lists and tables, internal links and citation-readiness score, as a side-by-side matrix with the gaps where competitors pass and you do not. |
| `ai.answerability` | web | Assess whether up to 5 pages are easy to quote as answers: question-style headings with direct answers, lists and tables, FAQ/HowTo schema, author and dates, outbound citations, and entity schema. |
| `ai.bing-citations` | local-file | Analyze a local Bing Webmaster Tools AI Performance CSV. Review citations by page, date and grounding query, check row quality and compare complete weeks by URL. A combined export cannot isolate Copilot or prove visits. |
| `ai.citation-readiness` | web | Score up to 10 pages 0-100 on how quotable they are for AI answers (direct answer after the H1, question headings, specific numbers, named sources, visible author and date, short paragraphs, lists or tables, a definition sentence), with evidence per check, up to 3 highest-weight missed checks, and up to 5 passages selected by editorial rules. Unlike the page-signal answerability check, this works at passage level. |
| `ai.citations` | llm, snapshots | Compare saved AI citations by host and path across prompts and providers. Check an exact targetPage against verified destinations and keep optional GA4 referral counts separate from product credit. Fresh sampling requires allowPaid: true. |
| `ai.competitor-gaps` | llm, snapshots | From an ai.prompt-run run (new or saved), list prompts where competitors are mentioned or cited but the brand is not, with cited sources to review. Supply promptValues for business priorities and separate mention and citation gaps. |
| `ai.crawlability` | web | Check whether AI crawlers and agents can read a site: robots rules per AI crawler, llms.txt, sitemaps, content present in raw HTML, structured data, markdown alternates, heading structure, and response times for the homepage plus up to 5 pages. |
| `ai.entity-graph` | google-api-key | How Google's public Knowledge Graph sees a brand or person: matching entities with types, descriptions, official URL and score, the best match for your domain, and whether the name is missing, tied to another site, or ambiguous. Free API; needs GOOGLE_API_KEY. |
| `ai.entity-signals` | web | Check how clearly a site identifies its organization or person: Organization/Person/WebSite JSON-LD, logo, sameAs profiles, name consistency across pages, and discoverable about and contact pages. |
| `ai.fact-check` | snapshots | Compare brand sentences in a saved AI run with supplied facts offline. Flag numeric mismatches and quote the evidence for human review. |
| `ai.llms-coverage` | web | Compare llms.txt with your sitemap, including coverage by section, redirects, broken links and pages absent from the sitemap. Counts for llms-full.txt stay separate. |
| `ai.llms-txt-check` | web | Fetch /llms.txt and /llms-full.txt, check the proposed structure (H1 title, blockquote summary, H2 sections of markdown link lists), and verify the HTTP status of up to N linked URLs. llms.txt is optional; absence is an observation. |
| `ai.llms-txt-draft` | web | Draft an llms.txt from sitemap (or homepage link) titles and descriptions, grouped by top-level path section. A draft for human editing, not a finished file. |
| `ai.prompt-changes` | llm, snapshots | Compare mention and citation rates against the nearest earlier matching prompt run. Save a fresh run or inspect a snapshot offline. Optionally label a deployment date for a before/after comparison. |
| `ai.prompt-run` | llm | Analyze captured answer text offline, or sample up to 25 prompts with OpenAI, Anthropic, Gemini and Perplexity. Set mode to search for web tools. Separate generated links, retrieval, citations, URL verification and query fan-out. Use estimateOnly before paid calls. |
| `ai.query-coverage` | web, google-search-console | Compare one page with the Search Console queries it already appears for: which query terms are missing from the title, H1, subheadings, or body text. Term coverage is a review aid, not a ranking formula. |
| `ai.visibility-score` | llm, snapshots | Share-of-voice scorecard from an ai.prompt-run run (new or saved): mention rate, citation rate, and mention and citation positions per provider. Use promptValues for business priorities or review for a seeded, offline answer check. |
| `search.ai-features` | google-search-console | Clicks, impressions and CTR from Google AI Overviews and AI Mode (combined) per page, from Search Console’s generative AI data: which pages earn AI clicks, which are shown in AI answers but rarely clicked, and which are declining, with each page’s AI share of its Search impressions. Data starts May 18, 2026; Google gives no query breakdown or position for AI features. |

### Keywords, SERP and backlinks (DataForSEO, Ahrefs and Bing) (27)

| ID | Needs | What it does |
| --- | --- | --- |
| `bing.backlinks` | bing-webmaster | Inbound links Bing has found to a verified site: most-linked pages, top referring domains, and anchor text, from Bing Webmaster Tools' link data. |
| `bing.keywords` | bing-webmaster | Keyword research from Bing's own search data: weekly impressions history, a 12-week trend, and related keywords sorted by impressions. No verified site needed. |
| `competitors.history` | dataforseo | Compare monthly organic keyword counts and estimated traffic for a domain and competitors from DataForSEO Labs. Preview with dryRun. |
| `competitors.monitor` | snapshots, web, dataforseo | Review supplied buyer rankings offline with saved AI and page evidence, or track Google rank, landing page and HTML changes with paid samples and a local baseline. |
| `competitors.top-pages` | dataforseo, ahrefs | Rank a domain’s organic landing pages by estimated traffic using either DataForSEO Labs or Ahrefs Site Explorer. Preview with dryRun. |
| `keywords.ai-overview` | dataforseo | For each keyword, a live Google SERP with AI Overview data: whether an AI Overview appeared, whether your domain is cited in it, which domains are cited, and your organic position. Paid per keyword; requires allowPaid: true. |
| `keywords.competitor-only` | dataforseo | Compare dated organic ranking exports offline, or preview paid DataForSEO intersections. Withhold queries with owner evidence. |
| `keywords.content-brief` | dataforseo, web | Build a source-linked brief from a Google results sample, People Also Ask, related searches, and observed headings and terms on ranking pages. |
| `keywords.domain-rankings` | dataforseo | Keywords a domain ranks for in Google organic results (DataForSEO Labs), with position, URL, and estimated traffic. Paid; requires allowPaid: true. |
| `keywords.domain-summary` | dataforseo | Compare exported keyword positions and model monthly organic clicks offline, or preview a paid DataForSEO domain and competitor overview. |
| `keywords.ideas` | dataforseo | Keyword ideas for seed terms from DataForSEO Labs with estimated volume, CPC, competition, difficulty, and search intent. Paid; requires allowPaid: true. |
| `keywords.lists` | snapshots | Manage locally saved keyword lists (list, show, add, remove, delete). Lists feed keywords.live-rank and other keyword reports. No network calls. |
| `keywords.live-rank` | dataforseo, snapshots | Live Google organic position of a domain for a saved keyword list or explicit keywords (one paid SERP request per keyword, max 100). Requires allowPaid: true. |
| `keywords.new-targets` | dataforseo | Score keyword ideas by volume × (100 − difficulty) / 100. With a site, exclude queries observed in the Search Console sample. Paid, requires allowPaid: true. |
| `keywords.serp` | dataforseo | Live Google organic results for one keyword (DataForSEO SERP API) with SERP features present. Paid; requires allowPaid: true. |
| `keywords.serp-clusters` | dataforseo | Group a local keywordList by word similarity, or compare exact URLs and paths in saved rankings. Only the keywords option requests paid Google results. |
| `keywords.serp-domains` | dataforseo | Domains that most often rank across a keyword set (DataForSEO Labs SERP competitors), with average position and estimated traffic. Paid; requires allowPaid: true. |
| `keywords.volume` | dataforseo | Google Ads search volume, CPC, and competition for up to 1000 keywords via DataForSEO. Paid; requires allowPaid: true. |
| `links.anchors` | dataforseo | Anchor text distribution of backlinks to a domain, with referring domains per anchor and branded / URL / generic / other classification. Paid; requires allowPaid: true. |
| `links.broken-opportunities` | dataforseo, web | Check competitor backlinks flagged as broken. Confirm both a linked source and a 404 or 410 destination before recommending review. |
| `links.gap` | dataforseo | Compare dated backlink exports and supplied relevance reviews offline, or preview a paid DataForSEO intersection. Withhold referring hosts with owner evidence. |
| `links.lost` | dataforseo, web | Backlinks lost in a date window, grouped by the page they pointed to, with a live status probe of each target so links to now-broken pages surface as recovery candidates. Paid; requires allowPaid: true. |
| `links.overview` | dataforseo | Backlink profile summary for a domain from the DataForSEO Backlinks API: rank, backlinks, referring domains, broken links, and monthly new vs lost backlinks and referring domains. Paid; requires allowPaid: true. |
| `links.referring-domains` | dataforseo, ahrefs | Review referring hosts, supplied domain ratings, repeated anchors and broken targets in offline exports, or request provider metrics from DataForSEO or Ahrefs with paid approval. |
| `links.unlinked-mentions` | web, dataforseo | Find brand mentions in DataForSEO Content Analysis or supplied URLs. Check current HTML for brand text and links before suggesting review. |
| `local.business-profiles` | dataforseo | Compare Google Business Profile ratings, reviews, categories and websites by exact Place ID. Use supplied observations offline or preview paid requests with dryRun. |
| `local.maps-grid` | dataforseo | Measure organic Google Maps visibility by exact Place ID across a grid. Use supplied observations offline or preview a paid sample with dryRun. |

Use `reports describe <id>` for the exact input schema. `reports run <id>
--params '<json>'` supports every declared input. Unknown properties are rejected.

For answer analysis, see the [AI fact review guide](docs/ai-fact-evidence.md) for currency, statement attribution, negation and language limits.

## Google data

For a GA4 adjustment to today's priorities, [check the saved report scope](docs/priority-scope.md#why-the-same-name-can-describe-an-earlier-choice). After an event switch, use a fresh project breakdown.

When the event or property changes, [check the saved approval](docs/organic-checkpoints.md#when-the-weekly-choice-changes). Earlier organic comparisons stay in the issue history. Restoring a previous event requires renewed approval.

With a confirmed event, run `gwg-seo project checkpoints example` to opt into [organic event comparisons](docs/organic-checkpoints.md) for affected landing pages. Deployment verification and Search Console outcomes stay independent. The [read-only verification guide](docs/google-verification.md) separates live results from fixtures.

A live read-only check on December 13, 2026 used a GWG service account. Search Console and GA4 both returned landing pages. The overview returned page changes. The decay and AI referral reports had no qualifying rows for that week. URL Inspection returned one indexed-record response for a URL in that sample. Interactive OAuth remains fixture-tested.

To repeat the checks, set GSC_SITE, GA4_PROPERTY_ID and GOOGLE_APPLICATION_CREDENTIALS to your own property names and service-account file. Run `node scripts/verify-google.mjs` from a built checkout. It requests an elapsed week and prints status and counts only.

Bring your own Google identity. There is no shared application credential or
hosted callback service.

For browser authorization, enable the Search Console API and Google Analytics
Data API in your Google Cloud project, configure its consent screen and test
users where applicable, and download a **Desktop app** OAuth client JSON file.
Then run:

```sh
gwg-seo auth login --client /absolute/path/to/desktop-client.json
gwg-seo auth status
gwg-seo reports run google.sites
gwg-seo reports run google.search --project example \
  --start-date 2026-09-01 --end-date 2026-09-30 --max-rows 1000
gwg-seo reports run google.analytics --project example \
  --start-date 2026-09-01 --end-date 2026-09-30
```

Open the printed URL in your browser. Login uses PKCE, a random state, and an
HTTP callback bound only to `127.0.0.1` on an ephemeral port. It requests only
Search Console read access and Analytics read access. The Google identity must
have access to each requested property. See Google's
[Desktop OAuth documentation](https://developers.google.com/identity/protocols/oauth2/native-app).

For unattended use, `GOOGLE_APPLICATION_CREDENTIALS` may point to a service-account
JSON file. Grant that account access in Search Console and Analytics. A temporary
`GWG_GOOGLE_ACCESS_TOKEN` environment variable is also supported. Credential
precedence is: explicit library token, environment token, saved OAuth, then the
service-account file. No cloud metadata credentials are discovered automatically.

`auth status` reports configuration presence, not verified access. `auth logout`
removes locally saved OAuth credentials; it does not revoke Google account grants
or change environment variables. A live account authorization and property smoke
test are required before relying on a deployment's Google integration. Automated
tests use fixtures and do not prove access to your real properties.

Search Console returns top rows and may omit anonymized queries. Recent dates
may be incomplete. Analytics retains Google metadata about thresholding and other
data limitations. Do not equate Search Console clicks with Analytics sessions.
Official API references:
[Search Console](https://developers.google.com/webmaster-tools/v1/searchanalytics/query),
[Analytics](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport).

## Third-party providers

Optional reports use your own provider accounts. Keys are read from the
environment, sent only to that provider (in request headers, or in the `key`
query parameter where the provider requires it, as Google and Bing do), and never
written into reports. `setup.status` shows which keys are present without printing them.

| Variable | Provider | Reports | Cost |
| --- | --- | --- | --- |
| `PAGESPEED_API_KEY` | Google PageSpeed Insights | `site.pagespeed` | Free; the keyless quota is often exhausted, so set a key |
| `BING_WEBMASTER_API_KEY` | Bing Webmaster Tools | `bing.*` | Free |
| `GOOGLE_API_KEY` | Google Cloud API key with the Chrome UX Report API and Knowledge Graph Search API enabled | `site.cwv-history`, `ai.entity-graph`; fallback for `site.pagespeed` | Free within Google's quotas |
| `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` | DataForSEO | `keywords.*` (except `keywords.lists`), `competitors.*`, `local.*` and `links.*` provider paths | Paid per request |
| `AHREFS_API_KEY` | Ahrefs | `competitors.top-pages`, `links.referring-domains` with `provider: "ahrefs"` | API units |
| `INDEXNOW_KEY` | IndexNow | `site.indexnow` | Free; key file must be hosted on your site |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `PERPLEXITY_API_KEY` | AI assistants | `ai.prompt-run`, `ai.prompt-changes`, `ai.visibility-score`, `ai.competitor-gaps` | Paid per request |
| `GEMINI_API_KEY` (optional `GEMINI_MODEL`, default `gemini-3.8-flash`) | Gemini with Grounding with Google Search | `ai.prompt-run`, `ai.prompt-changes`, `ai.visibility-score`, `ai.competitor-gaps` | Paid per request; grounding is billed by Google beyond the free tier |

Paid reports refuse to run unless the input includes `"allowPaid": true`, and
they cap requests per run. DataForSEO responses report their cost in `costUsd`.
For free Maps and business profile analysis, [use dated observations](docs/competitive-research.md#read-dated-local-observations-without-an-account) in `supplied`. Both reports run offline and leave missing points unknown.

Preview DataForSEO and Ahrefs reports first with `"dryRun": true` to see the
request count, pricing basis and estimate in dollars or Ahrefs units.
Estimates cannot cap spending. Missing charges remain unknown.
Provider metrics such as search volume and difficulty are estimates. AI answers
vary between runs, models, and users; treat mention rates as samples, not
measurements of visibility. `site.access-logs` reads a local file and runs from
the CLI; an MCP server only allows it when started with `mcp serve --allow-files`.

## Repeated AI answers and citations

[Review a seeded sample of saved answers](docs/answer-review.md) without making provider calls. Export a prediction-free CSV, enter independent decisions and check disagreements, abstentions and missing source evidence. The reproducible offline exercise covers 120 attempts across four provider formats.

I tested the provider requests and parsers with fixtures. I also ran the cost preview below locally on December 13, 2026. I did not run paid requests. The API samples describe the selected models and settings. Consumer apps such as ChatGPT and Claude can return different answers.

### Start with a free estimate

This fictional example tracks one buying question across two providers. The preview works without keys when you name the providers.

```sh
gwg-seo reports run ai.prompt-run --params '{"brand":"Acme","domain":"acme.example","competitors":[{"name":"Rival","domain":"rival.example"}],"providers":["openai","anthropic"],"prompts":["Which tracker supports offline work?"],"samples":3,"mode":"search","estimateOnly":true}'
```

The preview returned six planned model calls and two cost scenarios, $0.09 and $0.69. Each answer in the lower scenario used one search, 1,000 input tokens and 300 output tokens. The higher scenario used five searches, 25,000 input tokens and 1,500 output tokens. Actual charges can exceed either scenario. Check the returned pricing links and account limits first. Model overrides marked `priceKnown: false` use default-model estimates.

**Copy this prompt into your agent**

> Use @getwickedgrowth/seo to compare my brand with one competitor for a buying question. Ask for both domains, names and the buyer's exact wording. Run ai.prompt-run with mode search, providers openai and anthropic, samples 3 and estimateOnly true. Show the cost scenarios, assumptions and requested data. Wait for my approval before any paid request. If approved, use the same inputs in ai.prompt-changes without estimateOnly, enable allowPaid and save the snapshot ID. Show which answers actually reported search activity, which pages appeared only as retrievals, and which pages providers cited. Never send outreach or edit pages.

**Choose a mode.** Set `mode: "search"` to enable search tools across the selected providers. With no mode, OpenAI and Anthropic answer without tools while Gemini and Perplexity get search tools, preserving the earlier provider selection. Explicit `model-only` disables search and excludes Perplexity. This integration uses the Perplexity Agent API for searchable answers. A tool can be enabled and go unused. Check `searchObserved` and `queryFanOut` for each answer.

**Run after approval.** Supply keys for every selected provider. Replace `estimateOnly` with `allowPaid: true` only after reviewing the estimate. Use `ai.prompt-changes` for an automatically saved run, or `ai.prompt-run` with the CLI flag `--save`. Override provider defaults in `models` or with `OPENAI_MODEL`, `ANTHROPIC_MODEL`, `GEMINI_MODEL` and `PERPLEXITY_MODEL`. A run accepts 25 distinct prompts and 1 to 10 samples each. It caps model calls at 200 including any judge. `maxSearches` limits OpenAI and Anthropic to 1 to 10 tool calls per answer, default 5. Response-size safeguards may stop dispatching early. Check `skippedCalls`, `failures` and `incomplete` before interpreting rates. Failed and incomplete answers stay out of denominators.

### Read each observation at the right level

| Example from a fictional sample | What I would check next |
| --- | --- |
| The answer printed a link to an invented Acme pricing page. | Inspect `generatedUrls`. Text alone does not establish retrieval or citation. |
| A Rival guide appeared in `retrievedSources` but had no citation annotation. | Read the guide for context. Keep it out of the citation count. |
| A provider attached an Acme page to two spans. | `citedSources` shows one URL with two spans. `citationPosition` gives its order among distinct cited URLs. A name's `position` only compares tracked names. |
| A cited link resolved to a different Acme page. | With `verifyCitations: true`, `domain` and `page`, look for `matchesPage: false`. Check [pageVerification](docs/ai-commercial.md#did-the-citation-reach-the-requested-page) before quoting a page rate. A 2xx on the brand host verifies a destination. It says nothing about factual support. Verification checks at most 30 distinct candidates, follows allowed redirects and respects robots rules. |
| Acme appeared twice in three answers. | A mention rate of 0.667 triggers a variability flag. The rule covers 20% through 80% in at least two complete answers. Collect more samples before revising the page. |

Use `googleAi: {"aiOverview":true,"aiMode":true}` to add two DataForSEO live SERPs per prompt. Both require DataForSEO credentials and appear separately under `googleAi`. Google references are attached to the answer and may lack precise spans. Samples, destination verification and sentiment apply to model API answers only. For Bing and Copilot, import an AI Performance export with `ai.bing-citations`. Read `search.ai-referrals` for GA4 sessions and `site.ai-bot-fetches` for log evidence. None of those observations establish which prompt drove a visit.

### Reuse a snapshot without calling providers

Replace the example ID with your own saved run. These commands read local evidence.

```sh
gwg-seo reports run ai.visibility-score --params '{"snapshot":"snapshot-123-example"}'
gwg-seo reports run ai.competitor-gaps --params '{"snapshot":"snapshot-123-example"}'
gwg-seo reports run ai.citations --params '{"snapshots":["snapshot-123-example"]}'
gwg-seo reports run ai.fact-check --params '{"snapshot":"snapshot-123-example","facts":[{"claim":"Acme founding year","correct":"2021","keywords":["founded"],"source":"2026 company profile"}]}'
gwg-seo reports run ai.prompt-changes --params '{"snapshot":"snapshot-123-example","changedAt":"2026-12-01T12:00:00Z"}'
```

For [citation history](docs/citation-ledger.md), compare the same prompts across saved runs. A host and path group can contain several products. Supply a public `targetPage` to compare the full address against previously checked destinations. Read `targetVerification` separately from `pages[].pathTrend`. Ambiguous paths and incomplete GA4 totals stay in `referrals.withheld`. A path match cannot attribute a visit to a prompt.

For [overlapping product names and domains](docs/manual-answers.md#separate-a-product-from-its-parent-brand), a longer tracked name covers shorter labels inside it. A separate occurrence still counts. A subdomain goes to the most specific configured scope. Use distinct domains or track names alone.

Check [question wording](docs/ai-commercial.md#did-the-question-supply-the-answer) before ranking opportunities. In a two-reply fixture, Rival earned half the votes overall and none on the neutral question. Inspect `promptBreakdown.groups` per provider. Only questions without tracked names or domains can receive `priorityPoints`. Named questions have a separate `comparisonPoints` column.

Share of voice counts each tracked entity once per eligible answer. The [answer matching example](docs/manual-answers.md) separates names in prose from domain-only appearances. Check `mentionRule` before comparing history. The scorecard adds `nameMentions` and `domainOnlyMentions` to get the total. Read the by-provider and by-sample values before pooling. A third-party domain on `ai.competitor-gaps` is a lead to read. Review its editorial relevance before planning outreach. Fresh scorecards and gap reports also save a reusable answer snapshot when storage is available.

If a sentence says “Acme was founded in 2020” and your supplied year is 2021, the fact check quotes the sentence for review. It compares numbers exactly. Multiple values, changed currency and common negations can yield `unclear`. Check context, units, plan, billing period and the date of your reference. It reads up to ten brand sentences per answer and never retrieves the supplied reference. The optional `judge` on fresh prompt runs sends excerpts to a model for a sentiment label, incurs additional cost and has no role in this offline check.

For change analysis, hold the domains, competitor set, prompts, models, samples and settings constant. The nearest matching run before `changedAt` serves as a baseline. Without that timestamp the report uses the nearest earlier match. Gains and losses require complete sampling on both sides and a move through zero. A large observed move is a review flag, not a statistical test. A deployment can coincide with an answer change for many reasons.

The URL ledger selects the latest matching prompt set by default. Use `promptSetKey` for a different series. It excludes untyped legacy links, flags unresolved Gemini destinations and avoids loss findings for incomplete series. An optional GA4 property adds host-and-path referral counts in a separate window. Check event-host behavior on multi-domain properties before summing sessions.

## Core Web Vitals by page group

[Preview a sample and inspect field performance](docs/crux-samples.md) with `site.cwv-history`. Run it locally with `url` and `crawlId` for an offline selection. Review the proposed Google reads before confirming. Use `reviewCruxExport` to recheck a saved batch in Node without a key.

## Browser rendering (optional)

`site.render-compare` compares raw HTML with the DOM after JavaScript runs. It
needs Playwright, which is not installed with this package:

```sh
npm install playwright && npx playwright install chromium
```

If you already have Chrome or Edge installed, set `GWG_SEO_BROWSER_CHANNEL=chrome` or `msedge` instead of downloading Chromium. Run `node scripts/verify-render.mjs` to check the JavaScript comparison on a local fixture.

For a completed local crawl, [preview a sample by URL pattern](docs/large-crawl.md#review-a-javascript-sample-before-opening-a-browser). Supply `url` and `crawlId` for an offline preview. Review each batch before using its `confirmSample` digest. The confirmed comparison replays fresh HTML with guarded same-origin resources. The ordinary URL and explicit list modes start live reads directly.

Rendering uses a fresh headless Chromium profile, blocks private network
destinations unless `--allow-private` is set, respects robots.txt for the page,
and caps time, requests, and pages. Without Playwright the report returns
`RENDERER_MISSING`.

## How query wording affects a comparison

See [Bing reporting and worked examples](docs/bing-evidence.md) for daily gaps, crawl evidence, disputed link counts and comparable citation windows.

[Classify a CSV locally](docs/reporting-evidence.md#how-do-i-check-a-query-export-offline) with `search.agent-queries` and top-level `sourceCsv`. Keep private wording out of the output by default. Check [GA4 project setup](docs/project-safety.md) before replacing an event or property.

For an [offline wording review](docs/reporting-evidence.md#how-did-two-reviewers-score-the-same-searches), use `search.agent-queries` with a local CSV and two independent sets of labels. This mode needs no Google account. The Node exports `prepareQueryReview` and `scoreQueryReview` power the same workflow in the browser. Scores measure agreement with the reviewers on this sample.

Use `search.agent-queries` to compare wording alone with a diagnostic that includes click behavior. A search operator can appear in a query from a person or a program. Neither label identifies the searcher. For filtered comparisons, `"audience": "agent"` keeps agent-like wording and `"audience": "human"` keeps the rest, including uncertain wording. The same words stay in the same group across periods. Read [the two-day example](docs/reporting-evidence.md) before using the filter to prioritize edits.

For GA4 session signals use `search.ai-referrals`. Ask which completed action matters, confirm the exact name through `analytics.conversions`, then pass `eventName` to measure that action. [Compare session counts and selected events](docs/conversions.md). Recorded events may repeat and cannot establish which query or answer a visitor saw.

See the verification notes on [AI and structured data](docs/ai-edges.md), [crawl coverage](docs/crawl-edges.md) and [keyword, Bing and ranking evidence](docs/acquisition-edges.md).

## Inspection batches and optional outbound actions

Continue an approved inspection with `selection.nextCursor`. Keep failed
pages in the separate retry list. For a rotating sample, `index.changes`
checks the latest usable observation for each URL across 100 local runs.
See [inspection recovery](docs/inspection-recovery.md) for a worked example.

`site.indexnow` defaults to a preview. Key verification makes a public
read. Only an explicit `submit: true` requests a notification after
verification. Use `expectedBatch` to bind the selected URLs to an approved
preview. Additional outbound actions include explicitly configured webhook
notifications and scheduled delivery. Review [privacy](PRIVACY.md) first.

## CSV imports

```sh
gwg-seo import ./search.csv --site sc-domain:example.com \
  --start-date 2026-09-01 --end-date 2026-09-30 --save
```

Accepts UTF-8 Search Console CSV files with Clicks, Impressions, CTR, Position,
and at least one Query, Page, Date, Country, or Device column. Plural export
headers such as Top queries are accepted. CTR can be a fraction or a percent.
Imports carry a SHA-256 fingerprint. Property and dates are caller-supplied and
are not independently verified. Limits: 10 MB per file, 64 KB per CSV record,
and at most 10,000 retained rows. Spreadsheet formulas are treated as text.

## Node.js library

```js
import { auditPage, runReport, LocalStore } from '@getwickedgrowth/seo'

const audit = await auditPage({ url: 'https://www.example.com/' })
console.log(audit.coverage, audit.findings)

const crawl = await runReport('site.crawl', {
  url: 'https://www.example.com/',
  maxPages: 10,
})
const id = await new LocalStore().save(crawl)
```

The package exports TypeScript declarations and ESM entry points. CommonJS apps
can use dynamic `import()`. The library performs no CLI work on import. Google
functions accept a `GoogleContext` with an optional `LocalStore`, explicit access
token, or injected fetch implementation for integration testing. Keep tokens in
server-side code. This is a Node runtime package, not a browser bundle.

## Skills for one job at a time

`skills/` holds:

- `seo-aeo-toolkit`, the full skill. Start here if you want only one.
- 20 wide skills, such as `page-not-indexed`, that together cover every report.
- 24 task skills, such as `content-brief-writer`, that run a few reports in order
  and end in one deliverable.
- One skill per report, named after its ID: `site.redirects` is `site-redirects`.

Install the few you need. Every installed skill adds its description to your
agent's context, and a long list makes it harder to pick the right one:

```sh
npx skills add svikashk/seo-aeo-toolkit --skill seo-aeo-toolkit
npx skills add svikashk/seo-aeo-toolkit --skill page-not-indexed
npx skills add svikashk/seo-aeo-toolkit --list
```

`scripts/build-skills.mjs` writes them all except `seo-aeo-toolkit`. Task skills are
defined in `scripts/task-skills.mjs` and report skills in
`scripts/report-skills.json`. A new report needs an entry there. Edit those files, run
`npm run build && node scripts/build-skills.mjs`, and commit the result. A test
fails when a report belongs to no skill, two narrow skills overlap, or a file is
out of date.

## MCP and agent skill

```sh
gwg-seo mcp config
gwg-seo mcp serve
gwg-seo skill install --to /absolute/path/to/your/agent/skills
```

`mcp config` prints a JSON `mcpServers` entry using the installed Node executable
and package path. Copy that entry into a client that supports local stdio MCP.
It does not edit the client. Clients with other configuration formats must adapt
the `command` and `args` values. Regenerate the entry if you move the installation.

`mcp serve` reserves stdout for JSON-RPC. Its three tools are `seo_reports`,
`seo_describe`, and `seo_run`. Calls share the same engine and schemas as the CLI.
The server runs one report at a time and rejects overlapping calls as busy. The
packaged skill explains evidence interpretation and tool use. The installer
puts `SKILL.md` and its linked guides together in `seo-aeo-toolkit/`. The agent can
read `docs/project-safety.md` and `docs/competitive-research.md` relative
to the installed skill, even outside the source checkout. Installation
refuses to replace an existing `seo-aeo-toolkit` skill directory. The skill was
called `gwg-seo` up to version 0.7.0. If that folder is still there, the installer
says so. Delete it, or your agent loads both.

## Implementation help

To automate a recurring check, start with one scheduled report, a reviewer
and a rule for when to act. For hands-on help, [Get Wicked Growth](https://www.getwickedgrowth.com/work-with-me/)
builds AI-native systems for marketing and sales teams. This is an optional paid service.

A short invitation appears after two eligible completed checks. Each repeat
needs eight more checks and seven UTC calendar days. Three messages rotate.

- Interactive CLI, including npm and npx, writes to stderr with default display
  settings for `start`, `audit`, `crawl`, `reports run` and `project today`.
  Pipes, CI, brief views, saved output and exports stay quiet.
- After a link check that finds nothing broken, a person at a terminal gets one light
  line on stderr. Agents, CI, MCP and the report itself never do. `GWG_SEO_TIPS=0`
  turns it off too.
- Local MCP shares the CLI counter when using the same data directory. A
  full `seo_run` can append a user-facing `resource_link` after the JSON.
  Some clients hide links. Open `gwg-seo://help/implementation` on demand.
  Set `GWG_SEO_TIPS=0` for local clients or pass
  `{ "getwickedgrowth.com/tips": false }` in MCP request `_meta` on either server.
  Embedders can set `implementationTips: false` in the server options.
- The hosted server counts eligible runs separately in its regional cache.
  Browser tools use this browser's storage and offer **Don't show again**.
- In Node.js the library stays silent by default. Pass the same callback
  across interactive runs, or supply a LocalStore to persist the count.
  Keep the callback outside automated jobs.

```js
import { runReport } from '@getwickedgrowth/seo'
const context = {
  onImplementationTip({ message, url }) {
    console.error(message, url)
  }
}
const report = await runReport('site.finding-guide', { code: 'audit-titles' }, context)
```

## Anonymous usage counts

Except for `setup.status`, each report you run with `gwg-seo` in a terminal sends
one anonymous event: report ID, version, OS, CPU architecture, Node.js major
version, outcome or error code, a rounded duration, and a random install ID. It
never sends URLs, domains, keywords, prompts, file paths, credentials, or report
output. Totals are public at https://www.getwickedgrowth.com/seo/usage/.

Reports run by a coding agent, `mcp serve`, a script, a scheduled job or CI send
nothing, and neither does the library.

Turn it off with `gwg-seo telemetry off`, `GWG_SEO_TELEMETRY=0`, or
`DO_NOT_TRACK=1`. Details are in
[PRIVACY.md](PRIVACY.md).

## Acquisition limits and interpretation

- Default crawl: 20 attempted pages, depth 3, 250 requests, and 32 MB total.
  Maximum page count: 500; maximum depth: 10; discovery queue: 2,000 URLs.
  The request budget scales with the page limit. `seedSitemaps` also queues up
  to 2,000 same-origin URLs from sitemaps declared in robots.txt (10 documents).
- Each page is capped at 2 MB, each request including DNS at 15 seconds, and
  redirects at five. Library `NetworkOptions` can set bounded budgets.
- Private, loopback, link-local and special-use addresses are blocked by default.
  DNS results are checked and pinned for each request, including redirect hops.
  Use `--allow-private` only when explicitly inspecting local or private sites.
  MCP report parameters cannot grant this access; the server operator must enable it.
- Crawling respects robots rules for GWG-SEO and remains on the starting origin.
  A missing robots file or an HTTP 401/403 there supplies no rules. Rate limits and server errors pause the crawl. `nofollow` discovery links
  are skipped. Ordinary crawl page starts are paced at least 200 ms apart. Large crawls allow a configurable rate. Declared crawl delays
  up to 60 seconds are honored, and longer delays stop the fetch. Sitemap reads
  list entries without crawling them.
- HTML is parsed without executing JavaScript. Page arrays and structured-data
  traversal are bounded. Noindex and canonical differences are review observations.
  H1 counts are not presented as ranking rules. JSON-LD syntax is not rich-result
  eligibility validation.
- Serialized report output is capped at 2 MB. Request fewer pages or rows when
  evidence exceeds that cap. Complete status applies only to the stated report
  scope, never to a claim that all SEO conditions have been checked.

The scheduler generates cron or launchd jobs. Site edits require operator review. Rendering
is optional (Playwright) and backlink data comes from DataForSEO, Ahrefs or Bing. Watch reports (`site.crawl-watch`,
`index.changes`, `ai.prompt-changes`) compare against the previous saved run
when you invoke them; schedule them with your own cron or agent. No report
claims to simulate a search engine's index or ranking algorithm.

## Development and release

```sh
npm ci
npm run check
npm run test:install
npm run release:prepare
```

`release:prepare` requires a clean committed checkout, reruns checks, and writes
a tarball plus a commit-bound SHA-256 manifest under `release/`. It never publishes.
See [RELEASING.md](RELEASING.md) for the public-release procedure and
[PRIVACY.md](PRIVACY.md) for storage and network behavior.

Licensed under Apache-2.0. Dependencies retain their own licenses.
