# GWG SEO

Local website audits and search reports for the terminal, Node.js applications,
and agents with an MCP client. Reports separate observations from recommendations
and include the limits of the acquired evidence.

Requires Node.js 22.19 or newer. Website reports need no account or API key.

For command examples and output formats, see the [CLI guide](https://www.getwickedgrowth.com/seo/cli/).
To check a site in your browser, open the [SEO tools directory](https://www.getwickedgrowth.com/seo/tools/).
For a monthly review, compare two Search Console Pages exports in the
[monthly SEO report generator](https://www.getwickedgrowth.com/seo/tools/monthly-seo-report/).

## Install

Install the latest published npm release in the project where you want to use the CLI, library, or MCP server. Check the installed version before following a version-specific example. The [installation guide](https://www.getwickedgrowth.com/seo/installation/) covers the published 0.2.0 release.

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

## Build from source

For the 0.4.0 source version described below, build from this repository:

```sh
npm ci
npm run check
npm run test:install
npm pack
```

Install the resulting archive in another project:

```sh
npm install /absolute/path/to/getwickedgrowth-seo-0.4.0.tgz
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

Output files are created exclusively and will not overwrite existing files.
Snapshots remain until you remove them from the local storage directory. A
snapshot comparison identifies added and absent observations; an absent finding
is not proof of a fix when the set of acquired pages changed.

## Implemented reports

<<<<<<< HEAD
<<<<<<< HEAD
<<<<<<< HEAD
94 reports in six groups. `Needs` lists what a report uses: `web` (public
=======
>>>>>>> feat/0.5-gsc
98 reports in six groups. `Needs` lists what a report uses: `web` (public
=======
97 reports in six groups. `Needs` lists what a report uses: `web` (public
>>>>>>> feat/0.5-bing
=======
95 reports in six groups. `Needs` lists what a report uses: `web` (public
>>>>>>> feat/0.5-gapi
HTTP fetches, no key), `google-search-console` / `google-analytics` (your Google
identity), `bing-webmaster`, `dataforseo`, `llm`, `pagespeed` and `google-api-key` (your own provider
keys), `snapshots` (local storage) and `local-file` (operator-approved file reads).
`gwg-seo reports list` prints the same catalog as JSON.

### Site and crawl (29)

| ID | Needs | What it does |
| --- | --- | --- |
| `page.audit` | web | Inspect fetched HTML for titles, headings, canonicals, directives, links, images, and JSON-LD. Does not render JavaScript. |
| `setup.status` | none | Check setup: Google access and property, saved project, robots.txt and sitemap reachability, and which provider credentials are present (presence only). |
| `site.finding-urls` | web, snapshots | List the exact URLs behind one finding code, from a saved crawl snapshot or a fresh crawl. |
| `site.ai-bot-fetches` | local-file, web | From a local access log and the site sitemap: which pages each AI crawler actually fetched, pages no AI crawler fetched, recency, error statuses served to AI bots, and fetches of robots-disallowed paths. Optional IP verification. |
| `site.url-batch` | web | Audit a list of up to 100 URLs (titles, canonicals, directives, headings, images, JSON-LD) with robots and per-host pacing. Fetched HTML only. |
| `site.canonicals` | web | Find canonical chains and loops, canonicals to redirected, noindex, error, or robots-blocked URLs, protocol/host/trailing-slash mismatches, non-canonical sitemap URLs, and internal links to non-canonical URLs. |
| `site.crawl` | web | Crawl same-origin HTML links under page, depth, robots, request, and byte limits. Optionally seeds from sitemaps declared in robots.txt. Includes duplicate-title observations. |
| `site.crawl-compare` | snapshots | Compare two saved crawls: added/removed pages, status, title, canonical, and indexing changes, plus new and absent findings. Pass two IDs, or a url to compare its latest two. |
| `site.crawl-list` | snapshots | List saved crawl snapshots for a start URL, newest first. |
| `site.crawl-save` | web, snapshots | Crawl a site and save a compact local snapshot for later comparison with site.crawl-compare. |
| `site.bot-access` | web | Evaluate robots.txt for major search and AI crawlers (Googlebot, Bingbot, GPTBot, OAI-SearchBot, ClaudeBot, PerplexityBot, Google-Extended, and more) across chosen paths. |
| `site.finding-guide` | none | Explain a finding code: what it means, why it matters, how to verify it, and common false positives. Omit code to list all. |
| `site.freshness` | web | Compare visible dates, JSON-LD datePublished/dateModified, sitemap lastmod, and HTTP Last-Modified. Flags stale pages, conflicting or future dates, generated sitemap lastmod, outdated title years, and old pages with time-sensitive wording. |
| `site.hreflang` | web | Validate hreflang in HTML and sitemaps: language/region codes, self references, return links, x-default, conflicts, and targets that redirect, error, are noindex, or canonicalize elsewhere. |
| `site.indexnow` | web | Prepare an IndexNow notification for changed URLs (a list, or sitemap URLs with lastmod since a date) and verify the key file. Dry run by default; only submit: true sends it. This is the package's only write action. |
| `site.internal-links` | web | Map the internal link graph: inlinks per page, click depth, orphan sitemap URLs, dead ends, and anchor text summary. |
| `site.link-check` | web | Verify every internal and external link and image target found in a crawl. Separates broken (404/410) from redirected, erroring, and blocked or unverifiable targets. |
| `site.broken-url-redirects` | web | Find broken internal URLs (from a crawl and, optionally, Search Console pages with impressions) and suggest redirect targets among live pages. |
| `site.link-suggestions` | web, google-search-console | Suggest internal links (source page, target page, anchor text) from TF-IDF content similarity across a crawl, skipping pairs already linked. Optional Search Console demand boosts targets with impressions. Search Console is optional. |
<<<<<<< HEAD
| `site.seo-audit` | web | A scored SEO audit from one URL: crawls a small sample and checks indexing, titles, descriptions, headings, thin pages, status codes, redirects, structured data, the sitemap and search and AI crawler access, with a 0 to 100 score per area and the fixes worth the most points. |
| `site.pagespeed` | pagespeed | PageSpeed Insights lab metrics and Chrome UX Report field Core Web Vitals for up to 5 URLs, mobile and desktop. Optional PAGESPEED_API_KEY. |
=======
| `site.pagespeed` | pagespeed | PageSpeed Insights lab metrics and Chrome UX Report field Core Web Vitals for up to 5 URLs, mobile and desktop. Optional PAGESPEED_API_KEY (falls back to GOOGLE_API_KEY). |
| `site.cwv-history` | google-api-key | Field Core Web Vitals over time for an origin or URL from the Chrome UX Report History API: weekly p75 series for LCP, INP, CLS, FCP and TTFB, the latest good/needs-improvement/poor split, status against Google thresholds, and regressions. Free API; needs GOOGLE_API_KEY. |
>>>>>>> feat/0.5-gapi
| `site.template-audit` | web | Audit programmatic (templated) pages: group by URL template, detect near-duplicate text, thin pages, duplicate descriptions, and missing canonicals. |
| `site.redirects` | web | Trace redirect chains for URLs and their http/https, www/non-www, and trailing-slash variants. Flags loops, long chains, temporary redirects, and unconsolidated variants. |
| `site.render-compare` | web | Compare raw HTML with the browser-rendered DOM (optional Playwright): title, description, canonical, robots, H1, word count, internal links and JSON-LD. Flags content and links that only exist after JavaScript runs. |
| `site.robots` | web | Evaluate a URL against robots.txt for GWG-SEO and list declared sitemaps. |
| `site.schema-match` | web | Check that what your structured data claims is what readers see, for up to 10 pages: names and headlines, prices and currency, rating values and counts, FAQ questions and answers, author names, published and modified dates, and product availability. Text-based matching. |
| `site.schema-validate` | web | Check JSON-LD against Google rich-result required and recommended properties for common types (Article, FAQPage, HowTo, Product/Offer, BreadcrumbList, Organization, LocalBusiness, Person, Event, Recipe, VideoObject, SoftwareApplication, Review/AggregateRating). Presence and format checks, not eligibility. |
| `site.access-logs` | local-file | Summarize a local common/combined access log by crawler family: hits, status codes, top paths, and crawl frequency. With verify, checks claimed crawlers against published IP ranges and reverse DNS and counts spoofed requests. |
| `site.sitemap` | web | Parse a single XML sitemap or index with bounded entries. Does not fetch listed URLs. |
| `site.crawl-watch` | web, snapshots | Crawl, compare with the latest saved crawl of the same start URL (status regressions, new noindex, canonical changes, new findings), and save the new crawl. |

<<<<<<< HEAD
### Index (URL Inspection and sitemaps) (4)
=======
### Index (URL Inspection) (4)
>>>>>>> feat/0.5-bing

| ID | Needs | What it does |
| --- | --- | --- |
| `bing.index-check` | bing-webmaster | What Bing knows about up to 50 URLs on a verified site: HTTP status, last crawl and discovery dates, document size, and anchor count, with stale-crawl and error-status flags. Uses Bing Webmaster Tools. |
| `index.action-plan` | google-search-console | Inspect URLs and bucket them into concrete actions: blocked, noindex, fetch failures, canonical mismatch, crawled or discovered not indexed, unknown to Google. |
| `index.inspect` | google-search-console | Google URL Inspection for up to 100 URLs (listed or from a sitemap): verdict, coverage state, canonicals, last crawl. |
| `index.changes` | google-search-console, snapshots | Inspect URLs, save the results locally, and report verdict, coverage, and canonical changes since the previous run for the same property. |
| `search.sitemaps` | google-search-console | Every sitemap submitted in Search Console: last submitted and downloaded, pending or index, warnings, errors, and submitted URL counts by type (the API no longer returns indexed counts). Flags errors, pending sitemaps and sitemaps Google has not downloaded in 30+ days. Optional `fetchSitemaps` counts the entries each sitemap lists today. |

<<<<<<< HEAD
<<<<<<< HEAD
### Search Console, GA4 and Bing (30)
=======
### Search Console, GA4 and Bing (33)
>>>>>>> feat/0.5-gsc
=======
### Search Console, GA4 and Bing (30)
>>>>>>> feat/0.5-bing

| ID | Needs | What it does |
| --- | --- | --- |
| `bing.overview` | bing-webmaster | Bing Webmaster Tools overview for a verified site: daily clicks and impressions, top queries, top pages, crawl stats, and crawl issues. Free API; needs BING_WEBMASTER_API_KEY. |
| `bing.query-pages` | bing-webmaster | Which of your pages Bing shows for each query, with clicks, impressions, and average position per page, flagging queries split across pages. Uses Bing Webmaster Tools for a verified site. |
| `google.analytics` | google-analytics | Read GA4 organic-search landing pages with sessions, engaged sessions, and key events. |
| `google.search` | google-search-console | Read bounded Search Console rows for explicit dates and dimensions. |
| `google.sites` | google-search-console | List Search Console properties accessible to the configured Google identity. |
| `search.agent-queries` | google-search-console | Split Search Console queries into human, AI-agent and uncertain using explainable signals (length, prompt grammar, operators, enumerations, zero-click patterns). Shows what agents research and which pages they hit, plus human-only totals. |
| `search.prompt-drafts` | google-search-console | Turns your top search queries into conversational prompts grouped by intent, for testing in AI assistants. Template based; no model is called. |
| `search.ai-referrals` | google-analytics | GA4 sessions referred by AI assistants (ChatGPT, Perplexity, Claude, Gemini, Copilot and others), by assistant and landing page, versus the previous window, reconciled with GA4's own AI Assistant channel so you can see sources either side misses. |
| `search.faq-brief` | google-search-console | An FAQ brief per page from the question-shaped, long and AI-agent queries it already appears for in Search Console: de-duplicated questions with impressions, a suggested FAQ wording for each, and (optionally) whether the page already answers them in a subheading or paragraph. |
| `search.cannibalization` | google-search-console | Queries where two or more of your pages each take a meaningful share of impressions. Optional audience filter separates human from AI-agent queries. |
| `search.forum-queries` | google-search-console | Queries looking for community proof: reddit, forums, reviews, comparisons, best-of lists, alternatives, and first-hand experience. |
| `search.ctr-gaps` | google-search-console | Builds this site’s CTR-by-position curve, then lists query and page pairs whose CTR is below a fraction of it. Optional audience filter separates human from AI-agent queries. |
| `search.decay` | google-search-console | Pages losing clicks versus the previous equal window, and optionally versus the same window a year earlier. Optional audience filter separates human from AI-agent queries. |
| `search.local-queries` | google-search-console | Queries with local modifiers (near me, open now, postcodes, "in <place>", and your own place list), grouped by modifier and place. |
| `search.branded-split` | google-search-console | Branded vs non-branded clicks, impressions, CTR and position against the previous window, top non-branded queries and pages, and pages whose growth is non-branded. Uses Search Console's own branded classification (data from February 21, 2026), or your `brandTerms` when Google has none. |
| `search.surfaces` | google-search-console | Clicks and impressions per surface (Web, Image, Video, News, Discover, Google News, and multimodal when Google accepts it) against the previous window, share of clicks, and top pages. Surfaces Google rejects are marked unavailable. |
| `search.appearance` | google-search-console | Clicks, impressions and CTR by search appearance (rich result and feature types) against the previous window, top pages for the leading appearances, and appearance types that lost half or more of their impressions. |
| `search.hourly` | google-search-console | Preliminary hourly data for about the last 10 days: hour-of-day profile, daily totals, and the latest 24 hours against the same hours a week earlier. |
| `search.before-after` | google-search-console | Before and after a change date for a list of URLs or a page regex, using equal windows that exclude the change day. |
| `search.opportunities` | google-search-console | Prioritize Search Console rows with average positions 4-20 and a minimum impression threshold. No traffic forecasts. |
| `search.overview` | google-search-console | Clicks, impressions, CTR, and position for a window versus the previous equal window, with top queries, top pages, and the biggest movers. Optional audience filter separates human from AI-agent queries. |
| `search.page-queries` | google-search-console | For one page, splits its queries into current wins (top 3), striking distance (4-20), and CTR gaps against the site curve. Optional audience filter separates human from AI-agent queries. |
| `search.template-performance` | google-search-console | Groups pages into URL templates (for example /tools/*), totals each template, and flags templates where most pages earn no clicks. |
| `search.query-clusters` | google-search-console | Groups queries by their most common shared term (stopwords removed, light stemming) and totals each cluster. Optional audience filter separates human from AI-agent queries. |
| `search.quick-wins` | google-search-console | Query and page pairs at average positions 4-10 whose CTR is below this site’s own median CTR for that position. Optional audience filter separates human from AI-agent queries. |
| `search.rank-tracking` | google-search-console, snapshots | Search Console positions for a saved keyword list (keywords-<list> in local storage), optionally saved and compared with the previous saved run. |
| `search.query-pages` | google-search-console | Which of your pages rank for a query (exact) or a query regex, with each page’s metrics. |
| `search.refresh-queue` | google-search-console | Scores pages for a content refresh from lost clicks, striking-distance impressions, and CTR shortfall, and explains each score. Optional audience filter separates human from AI-agent queries. |
| `search.page-two` | google-search-console | Pages whose impression-weighted average position is 10-20, with the queries that drive their impressions. Optional audience filter separates human from AI-agent queries. |
| `search.segment-trends` | google-search-console | Compares a window with the previous one by URL segment (first directory or your regexes), device, and country. |
| `search.striking-distance` | google-search-console | Query and page pairs ranking just off page one (default average position 11-20) with meaningful impressions. Optional audience filter separates human from AI-agent queries. |
| `search.topic-map` | google-search-console | Cluster Search Console queries and pages into topics (TF-IDF over query words and page paths, deterministic). Per topic: pages, queries, clicks, impressions, position. Flags thin topics, demand without a dedicated page, and topics split across pages. |
| `search.daily-anomalies` | google-search-console | Daily clicks or impressions with anomalies flagged against a rolling median and median absolute deviation. |
| `search.update-impact` | google-search-console | Sitewide clicks, impressions, CTR, and position before and after a search update date you supply, with the daily series and devices. |
| `search.update-winners-losers` | google-search-console | Page and segment winners and losers around an update date, with patterns by segment and starting position band. |

### Reporting (5)

| ID | Needs | What it does |
| --- | --- | --- |
| `reporting.month-plan` | google-search-console | Lays the top fixes out as four weekly batches for a month, with a measurement step for each batch. |
| `reporting.month-review` | google-search-console | A calendar month versus the previous month and the same month a year earlier: totals, page and query movers, devices, and segments. Optional audience filter separates human from AI-agent queries. |
| `reporting.summary` | google-search-console | A plain-language summary of the overview (totals, change, biggest movers) written from the numbers by fixed rules. No model is called. Optional audience filter separates human from AI-agent queries. |
| `reporting.share-of-voice` | snapshots | Weekly share-of-voice trend per topic group, combining saved rank snapshots (search.rank-tracking, keywords.live-rank), saved AI mention runs, and optionally Search Console clicks. Uses whichever sources are saved and names the missing ones. The score formula is in the output. |
| `reporting.action-list` | google-search-console | One ranked action list combining quick wins, CTR gaps, decaying pages, and cannibalization, each with its evidence and a verification step. Optional audience filter separates human from AI-agent queries. |

<<<<<<< HEAD
### AI visibility (16)
=======
### AI visibility (13)
>>>>>>> feat/0.5-gapi

| ID | Needs | What it does |
| --- | --- | --- |
| `ai.crawlability` | web | Check whether AI crawlers and agents can read a site: robots rules per AI crawler, llms.txt, sitemaps, content present in raw HTML, structured data, markdown alternates, heading structure, and response times for the homepage plus up to 5 pages. |
| `ai.citations` | llm, snapshots | URL-level citation ledger from saved AI mention runs: which of your pages AI answers cite, for which prompts and providers, first/last seen and trend, plus competitor URLs cited for the same prompts. Optionally joins GA4 AI-assistant referral sessions per landing page. A fresh run needs allowPaid: true. |
| `ai.query-coverage` | web, google-search-console | Compare one page with the Search Console queries it already appears for: which query terms are missing from the title, H1, subheadings, or body text. Term coverage is a review aid, not a ranking formula. |
| `ai.entity-signals` | web | Check how clearly a site identifies its organization or person: Organization/Person/WebSite JSON-LD, logo, sameAs profiles, name consistency across pages, and discoverable about and contact pages. |
| `ai.entity-graph` | google-api-key | How Google's public Knowledge Graph sees a brand or person: matching entities with types, descriptions, official URL and score, the best match for your domain, and whether the name is missing, tied to another site, or ambiguous. Free API; needs GOOGLE_API_KEY. |
| `ai.llms-txt-draft` | web | Draft an llms.txt from sitemap (or homepage link) titles and descriptions, grouped by top-level path section. A draft for human editing, not a finished file. |
| `ai.competitor-gaps` | llm, snapshots | From an ai.prompt-run run (new or saved), list prompts where competitors are mentioned or cited but the brand is not, with the domains and URLs those answers cited as sources to review. |
| `ai.llms-txt-check` | web | Fetch /llms.txt and /llms-full.txt, check the proposed structure (H1 title, blockquote summary, H2 sections of markdown link lists), and verify the HTTP status of up to N linked URLs. llms.txt is optional; absence is an observation. |
| `ai.prompt-run` | llm | Ask OpenAI, Anthropic, Perplexity, and/or Gemini (grounded with Google Search) a set of prompts (supplied, or generated from a category and competitors) and record whether the brand, its domain, and each competitor are mentioned or cited. Paid calls on your keys; requires allowPaid: true. Max 25 prompts. |
| `ai.prompt-changes` | llm, snapshots | Run (or load) an ai.prompt-run prompt set, save it as a local snapshot, and compare it with the previous saved run of the same prompt set: gained and lost brand mentions, brand citations, and competitor mentions. |
| `search.ai-features` | google-search-console | Clicks, impressions and CTR from Google AI Overviews and AI Mode (combined) per page, from Search Console's generative AI data: which pages earn AI clicks, which are shown in AI answers but rarely clicked, and which are declining, with each page's AI share of its Search impressions. Data from May 18, 2026; no query breakdown or position. |
| `ai.answerability` | web | Assess whether up to 5 pages are easy to quote as answers: question-style headings with direct answers, lists and tables, FAQ/HowTo schema, author and dates, outbound citations, and entity schema. |
| `ai.visibility-score` | llm, snapshots | Share-of-voice scorecard from an ai.prompt-run run (new or saved): mention rate, citation rate, and average mention position per provider for the brand and each competitor. |
| `ai.citation-readiness` | web | Score up to 10 pages 0-100 on how quotable they are for AI answers, with evidence per check, the 3 highest-impact fixes, and the 5 passages most likely to be quoted. Works at passage level, unlike `ai.answerability`. |
| `ai.answer-compare` | web | Your page against up to 3 competitor pages for one question: answer-first opening, question headings, schema, freshness, author, citations, lists and tables, internal links, word count and citation-readiness score, side by side, with the gaps where competitors pass and you do not. |
| `ai.llms-coverage` | web | Compare llms.txt (and llms-full.txt) with the sitemap: share of sitemap pages linked, by section, sections with no coverage, and llms.txt links that are dead, redirect, or are not in the sitemap. |
| `ai.bing-citations` | local-file | Analyze a Bing Webmaster Tools AI Performance CSV export (Copilot and Bing AI citations; Bing has no API for it): citations by page, day and grounding query, week-over-week trend, concentration, and pages cited once. Accepts a file path or the CSV text. |

### Keywords, SERP and backlinks (DataForSEO and Bing) (18)

| ID | Needs | What it does |
| --- | --- | --- |
| `bing.backlinks` | bing-webmaster | Inbound links Bing has found to a verified site: most-linked pages, top referring domains, and anchor text, from Bing Webmaster Tools' link data. |
| `bing.keywords` | bing-webmaster | Keyword research from Bing's own search data: weekly impressions history, a 12-week trend, and related keywords sorted by impressions. No verified site needed. |
| `keywords.ai-overview` | dataforseo | For each keyword, a live Google SERP with AI Overview data: whether an AI Overview appeared, whether your domain is cited in it, which domains are cited, and your organic position. Paid per keyword; requires allowPaid: true. |
| `keywords.competitor-only` | dataforseo | Keywords one or more competitors rank for where the target domain does not rank (DataForSEO Labs domain intersection). One paid request per competitor; requires allowPaid: true. |
| `keywords.domain-summary` | dataforseo | Estimated organic and paid visibility for a domain plus its top organic competitors (DataForSEO Labs). Two paid requests; requires allowPaid: true. |
| `keywords.volume` | dataforseo | Google Ads search volume, CPC, and competition for up to 1000 keywords via DataForSEO. Paid; requires allowPaid: true. |
| `keywords.new-targets` | dataforseo, google-search-console | Keyword ideas the site does not yet receive Search Console impressions for, scored as volume × (100 − difficulty) / 100. Paid; requires allowPaid: true. site is optional. |
| `keywords.live-rank` | dataforseo, snapshots | Live Google organic position of a domain for a saved keyword list or explicit keywords (one paid SERP request per keyword, max 100). Requires allowPaid: true. |
| `keywords.domain-rankings` | dataforseo | Keywords a domain ranks for in Google organic results (DataForSEO Labs), with position, URL, and estimated traffic. Paid; requires allowPaid: true. |
| `keywords.ideas` | dataforseo | Keyword ideas for seed terms from DataForSEO Labs with estimated volume, CPC, competition, difficulty, and search intent. Paid; requires allowPaid: true. |
| `keywords.lists` | snapshots | Manage locally saved keyword lists (list, show, add, remove, delete). Lists feed keywords.live-rank and other keyword reports. No network calls. |
| `keywords.serp` | dataforseo | Live Google organic results for one keyword (DataForSEO SERP API) with SERP features present. Paid; requires allowPaid: true. |
| `keywords.serp-domains` | dataforseo | Domains that most often rank across a keyword set (DataForSEO Labs SERP competitors), with average position and estimated traffic. Paid; requires allowPaid: true. |
| `links.anchors` | dataforseo | Anchor text distribution of backlinks to a domain, with referring domains per anchor and branded / URL / generic / other classification. Paid; requires allowPaid: true. |
| `links.gap` | dataforseo | Referring domains that link to one or more competitors but not to your domain (DataForSEO domain intersection). Paid; requires allowPaid: true. |
| `links.lost` | dataforseo, web | Backlinks lost in a date window, grouped by the page they pointed to, with a live status probe of each target so links to now-broken pages surface as recovery candidates. Paid; requires allowPaid: true. |
| `links.overview` | dataforseo | Backlink profile summary for a domain from the DataForSEO Backlinks API: rank, backlinks, referring domains, broken links, and monthly new vs lost backlinks and referring domains. Paid; requires allowPaid: true. |
| `links.referring-domains` | dataforseo | Top referring domains for a domain with rank, backlink count, nofollow share, first seen, and spam score (DataForSEO Backlinks API). Paid; requires allowPaid: true. |

Use `reports describe <id>` for the exact input schema. `reports run <id>
--params '<json>'` supports every declared input. Unknown properties are rejected.

## Google data

Google integrations, including URL Inspection, remain a preview in 0.4.0. Automated fixtures verify requests,
pagination, errors, and OAuth callback handling; a live Google-account smoke test
has not been completed for this release. Verify access against your own property
before relying on these reports.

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
<<<<<<< HEAD
| `BING_WEBMASTER_API_KEY` | Bing Webmaster Tools | `bing.*` | Free |
=======
| `GOOGLE_API_KEY` | Google Cloud API key with the Chrome UX Report API and Knowledge Graph Search API enabled | `site.cwv-history`, `ai.entity-graph`; fallback for `site.pagespeed` | Free within Google's quotas |
| `BING_WEBMASTER_API_KEY` | Bing Webmaster Tools | `bing.overview` | Free |
>>>>>>> feat/0.5-gapi
| `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` | DataForSEO | `keywords.*` (except `keywords.lists`) and `links.*` | Paid per request |
| `INDEXNOW_KEY` | IndexNow | `site.indexnow` | Free; key file must be hosted on your site |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `PERPLEXITY_API_KEY` | AI assistants | `ai.prompt-run`, `ai.prompt-changes`, `ai.visibility-score`, `ai.competitor-gaps` | Paid per request |
| `GEMINI_API_KEY` (optional `GEMINI_MODEL`, default `gemini-2.5-flash`) | Gemini with Grounding with Google Search | `ai.prompt-run`, `ai.prompt-changes`, `ai.visibility-score`, `ai.competitor-gaps` | Paid per request; grounding is billed by Google beyond the free tier |

Paid reports refuse to run unless the input includes `"allowPaid": true`, and
they cap requests per run. DataForSEO responses report their cost in `costUsd`.
Provider metrics such as search volume and difficulty are estimates. AI answers
vary between runs, models, and users; treat mention rates as samples, not
measurements of visibility. `site.access-logs` reads a local file and runs from
the CLI; an MCP server only allows it when started with `mcp serve --allow-files`.

## Browser rendering (optional)

`site.render-compare` compares raw HTML with the DOM after JavaScript runs. It
needs Playwright, which is not installed with this package:

```sh
npm install playwright && npx playwright install chromium
```

Rendering uses a fresh headless Chromium profile, blocks private network
destinations unless `--allow-private` is set, respects robots.txt for the page,
and caps time, requests, and pages. Without Playwright the report returns
`RENDERER_MISSING`.

## Human vs agent search queries

A growing share of Search Console impressions comes from AI agents running
prompt-like searches that rarely click. `search.agent-queries` classifies each
query as human, agent, or uncertain with explainable signals (length, prompt
grammar, operators, enumerations, zero-click patterns). Most Search Console
analysis reports accept `"audience": "human"` or `"agent"` to analyze one side.
The classifier is a heuristic; its signals are listed in every report and the
library exports `classifyQuery` for your own use.

## The one write action

`site.indexnow` is a dry run by default. It sends URLs to IndexNow only with
`"submit": true`, after verifying the key file on your site. No other report
changes anything outside your machine.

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
packaged skill explains evidence interpretation and tool use. Its installer
refuses to replace an existing `gwg-seo` skill directory.

## Anonymous usage counts

Each report run from the `gwg-seo` command (including `mcp serve`) sends one
anonymous event: report ID, cli or mcp, version, OS, CPU architecture, Node.js
major version, outcome or error code, a rounded duration, and a random install
ID. It never sends URLs, domains, keywords, prompts, file paths, credentials, or
report output. The library API sends nothing. Totals are public at
https://www.getwickedgrowth.com/seo/usage/.

Turn it off with `gwg-seo telemetry off`, `GWG_SEO_TELEMETRY=0`, or
`DO_NOT_TRACK=1`. It is skipped when `CI` is set. Details are in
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
  It stops when robots policy cannot be established. `nofollow` discovery links
  are skipped. Page starts are paced at least 200 ms apart; declared crawl delays
  up to 60 seconds are honored, and longer delays stop the fetch. Sitemap reads
  list entries without crawling them.
- HTML is parsed without executing JavaScript. Page arrays and structured-data
  traversal are bounded. Noindex and canonical differences are review observations.
  H1 counts are not presented as ranking rules. JSON-LD syntax is not rich-result
  eligibility validation.
- Serialized report output is capped at 2 MB. Request fewer pages or rows when
  evidence exceeds that cap. Complete status applies only to the stated report
  scope, never to a claim that all SEO conditions have been checked.

Automated site edits and a built-in scheduler are not implemented. Rendering
is optional (Playwright) and backlink data comes from DataForSEO. Watch reports (`site.crawl-watch`,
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
