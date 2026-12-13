# What to build when another site keeps outranking you

Start with a small list of buying questions. A shop selling bike locks could
start with “best bike locks” and “lock comparisons”. A review publisher could
outrank the shop for both terms without selling a single lock. Check which pages
appear, what those pages help people decide, and which questions your page
leaves unanswered. Use your own conversion data to decide whether the work pays.

The examples use fictional domains and fixture results. Run the commands from
a source checkout after `npm run build`, or substitute the installed `gwg-seo`
command for `node dist/cli.js`. Every paid example below previews the request.
The clustering and buyer review examples run on supplied URLs without a key.

## Check the price before running research

1. Run `node dist/cli.js reports describe competitors.top-pages` to see which
   fields the installed version accepts. Run `gwg-seo reports run setup.status --params '{"localOnly":true}'`
   to check credential presence offline. Keep keys in your local environment.
2. Include `"dryRun":true` with the actual market, query list, depth and row
   limit. No paid provider is contacted. Check each entry in `data.calls`,
   including request count, billing basis and pricing link. An empty call list
   means the supplied-input path needs no provider calls.
3. Show the planned scope and estimated total to the person paying. If they
   approve that run, remove `dryRun` and set `allowPaid` to true. A true dry run
   always wins. Preview again if the inputs change. A list-price estimate
   cannot enforce an account spending limit.
4. Save the result before any retry. Review `coverage`, limitations and any
   `failures`, `skipped` or missing rows. A later rate limit can leave useful
   earlier rows intact. A failed or unreported charge can still appear on the
   provider bill. Verify the bill before retrying only the missing inputs.

| Provider | Credentials | How to read the cost |
| --- | --- | --- |
| DataForSEO | `DATAFORSEO_LOGIN` and `DATAFORSEO_PASSWORD` | Compare `estimatedUsdMax` with reported `costUsd`. [Live organic searches](https://dataforseo.com/pricing/google-serp/google-organic-serp-api) bill by results page. The preview budgets five times the base rate for possible search operators, including punctuation and uninspected saved terms. |
| Ahrefs | `AHREFS_API_KEY` with access to the requested endpoint | Compare `estimatedAhrefsUnitsMax` with reported `ahrefsUnits`. The preview uses selected fields, maximum rows and the [minimum units per request](https://docs.ahrefs.com/api/docs/limits-consumption.md). Account terms determine the dollar value. |

A missing amount is unknown. For example, the Ahrefs test returned 67 units
from the top-pages response header. The next referring-domains response
omitted that header, so the second amount remained null. Adding zero to 67
would understate the potential bill.

## Find the competitors that matter

```sh
node dist/cli.js reports run keywords.domain-summary --params '{"domain":"our.example","dryRun":true}'
node dist/cli.js reports run keywords.serp-domains --params '{"keywords":["best bike locks","lock comparisons"],"dryRun":true}'
node dist/cli.js reports run keywords.competitor-only --params '{"domain":"our.example","competitors":["other.example"],"dryRun":true}'
node dist/cli.js reports run competitors.history --params '{"target":"our.example","competitors":["other.example"],"startDate":"2025-01-01","endDate":"2025-03-31","dryRun":true}'
node dist/cli.js reports run competitors.top-pages --params '{"target":"other.example","limit":10,"dryRun":true}'
node dist/cli.js reports run competitors.top-pages --params '{"target":"other.example","provider":"ahrefs","country":"us","date":"2025-03-31","limit":10,"dryRun":true}'
```

Use the domain summary to find sites with shared keywords. Use SERP domains
to narrow that list to the buying questions you chose. Label publishers,
marketplaces and product competitors separately. Inspect competitor-only
terms before assigning a writer. An unrelated product line can explain a gap.

`competitors.history` compares monthly estimated organic traffic and ranking
keyword counts for up to 20 rivals and a target over at most five years from
October 2020 onward. The example previews one [historical Labs request](https://dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api)
for two domains, estimated at $0.1224 at the bundled rates. In the fixture,
the January estimate was 10 and March was 8. The difference was −2. February
was absent and the rival had no returned series. We could say the estimate
fell between available months. We could draw no conclusion about February,
the rival's performance, or changes in actual customer visits.

Use `competitors.top-pages` to investigate which URLs deserve attention.
Request up to 200 rows. DataForSEO accepts `locationCode` and `languageCode`.
[Ahrefs top pages](https://docs.ahrefs.com/en/api/reference/site-explorer/get-top-pages)
accepts `country` and `date` through this report. Choose one provider and
market for a comparison. A provider estimate of 200 and seven ranking
keywords makes a good inspection candidate. Validate the content and audience
before counting on any of that traffic.

## Decide how many pages to write

**Start with the question your file can answer.** A list of phrases and monthly volume estimates supports a wording comparison. An ordered list of organic result URLs supports a ranking comparison. The free [keyword clustering tool](https://www.getwickedgrowth.com/seo/tools/keyword-clustering-tool/) runs both locally with the same functions as this development package.

### Group wording first

```sh
gwg-seo reports run keywords.serp-clusters --params '{"keywordList":[{"query":"desk lamps","volume":120},{"query":"DESK LAMPS","volume":120},{"query":"desk lamp","volume":0},{"query":"reading lamp"}],"similarity":0.3}'
```

In this fictional example four rows produce three distinct keywords. The duplicate “desk lamps” contributes 120 once. The singular has a measured zero. The reading lamp has no known volume. I can report a subtotal of 120 across two keywords. The total for all three stays unknown. Neither figure measures visits.

Use up to 5,000 rows from the same period and market. The tool trims and collapses whitespace, lowercases labels and normalizes Unicode to NFC. A known value fills a blank duplicate. Resolve conflicting numbers at the source. Use whole nonnegative volumes or leave them null. Do not treat Search Console impressions as search volume. Very long labels can exceed the 2 MB report limit. For a larger local file use the Node helper directly to preserve a single vocabulary and grouping pass.

The word model uses TF-IDF with English stopwords and stemming. It visits the highest known volumes first and groups terms with the nearest cluster that meets the cosine similarity threshold. The browser offers 0.2, 0.3 and 0.4. The report accepts 0.1 through 0.95. A term without usable words stays on its own for manual review. Look at the actual member queries before writing a brief. The first query gives the cluster its label. It does not determine your page title.

CSV includes every distinct keyword. Sum the individual volume column only. Group totals repeat on each member row. A blank volume is unknown. Use the full JSON when you need membership, coverage and method notes together.

### Check the ranking evidence

```sh
node dist/cli.js reports run keywords.serp-clusters --params '{"threshold":2,"rankings":[{"keyword":"bike locks","urls":["https://a.example/locks","https://b.example/guide"]},{"keyword":"best bike locks","urls":["https://www.a.example/locks/?src=test","https://b.example/guide"]},{"keyword":"replace lock key","urls":["https://b.example/guide","https://c.example/keys"]}]}'
node dist/cli.js reports run keywords.serp-clusters --params '{"keywords":["bike locks","best bike locks","replace lock key"],"threshold":3,"dryRun":true}'
node dist/cli.js reports run keywords.content-brief --params '{"keyword":"best bike locks","pages":3,"dryRun":true}'
```

In the first ranking example the first two queries share two host and path keys. One is an exact match. “Replace lock key” shares one key and stays ungrouped. Run the first command again with `"match":"exact"` beside `"threshold":2`. No pair now qualifies. Inspect the first URL on each list before deciding whether a redirect, a tracking parameter or a change in product explains the difference.

| Choice | What counts as one result | When to check it |
| --- | --- | --- |
| `path` (CLI default for compatibility) | Host and path, ignoring www, scheme, port, trailing slash, query and fragment | Tracking parameters might obscure a genuine match. |
| `exact` (browser default) | Parsed URL including scheme, host, nondefault port, trailing slash, query and parameter order. Fragments are ignored. | Product or location parameters might identify different pages. |

Supply two to 30 distinct keywords and one to ten URLs per keyword. Keep the same country, device and observation date. Use organic results in order. A threshold of three requires three distinct matches with the primary keyword. Two members can qualify without matching each other. A short list cannot disprove shared intent. Review the pair rows and the actual addresses before deciding whether one page could serve both queries.

Read `pairs[].exactPositions` and `pathPositions` as pairs of one-based positions in the retained lists. A repeated URL counts once at its first occurrence. Position pairs refer to the left and right lists. They cannot establish an absolute placement among ads or other search features. The CSV retains both sets of positions and each assigned primary. Inspect JSON for the actual URLs and any skipped or failed requests. Treat those files as private.

The Node library exposes `clusterKeywordList(keywordList, similarity)` and `analyzeSerpOverlap(rankings, threshold, match)`. The CLI and local MCP use the same functions. Keep the inputs separate. Only the `keywords` array selects live paid acquisition. Preview and obtain approval first. If an acquisition fails, keep successful comparisons and inspect reported costs before retrying.

> Use @getwickedgrowth/seo to run keywords.serp-clusters offline. Ask whether I have a list of keywords or saved organic rankings. For a keywordList, preserve measured zeros and show missing volumes separately. For rankings, compare exact URLs and paths at a minimum of three matches. Identify a pair whose decision changes and show the corresponding positions if one exists. Explain what I should inspect before changing a page. Keep private data local and make no provider calls.

Read a brief alongside the actual [organic results and search features](https://docs.dataforseo.com/v3/serp/google/organic/live/advanced/).
The brief samples the first ten organic positions and checks up to five pages
by default. Set `pages` from zero through ten. In the local fixture the first
two pages both used “Weather resistance” and robots.txt blocked the third.
Use that observation to plan a water-exposure comparison with a documented
method. A heading seen twice gives no evidence about any lock's performance.

The question “Which lock?” came with an answer URL in the fixture. The
related search “lock guide” had no such source. Keep those separate. People
Also Ask entries can lack an answer URL, and returned AI Overview references
still require verification. The intent label uses English word patterns.
Review it manually, especially for other languages.

## Pick one query using your own search results

I used two fictional observations to choose which page to inspect first.
Both rivals beat the shop on some terms. The shop cared more about shoppers
comparing two products than readers browsing a category.

```sh
node dist/cli.js reports run competitors.monitor --params '{"target":"our.example","competitors":["other.example","review.example"],"keywords":["best bike locks","lock comparisons"],"review":{"source":"Fictional Google results","date":"2025-08-30","market":"US en desktop","queries":[{"keyword":"best bike locks","priority":2,"results":[{"position":1,"url":"https://review.example/list"},{"position":4,"url":"https://our.example/locks"}]},{"keyword":"lock comparisons","priority":5,"results":[{"position":2,"url":"https://other.example/table"},{"position":3,"url":"https://review.example/guide"},{"position":6,"url":"https://our.example/compare"}]}]}}' --format json
```

I got two different answers to two useful questions.

* Which rival showed up most often? In `data.frequency`, review.example
  appeared for both queries. The shop also appeared twice. A subdomain
  or a second result from the same site adds no extra count.
* Where would I start? `data.next` pointed at `/data/rows/1`. For “lock
  comparisons”, other.example held position 2 and our page held position 6.
  A priority of 5 beat 2. Ties go to the leading rival with the better
  position, then alphabetical query order. Priorities come from you.
  The report has no evidence about the searchers' identities or revenue.

Remove the shop's second result and repeat. Only the first query now
qualifies. Remove both shop results and `next` becomes null. An omitted page
has no known position. A keyword with no observations stays out of the
denominator. Supply up to 30 keywords and the first ten organic positions
per keyword, all from one date and market. Omit personal details, URL
parameters and fragments. Exclude pages that need those parameters to
identify their content. Partial lists get a coverage warning.

### Test one explanation against page and answer evidence

1. Choose a precise question, such as “Which lock fits my bike?” Record it
   in the relevant query's `question` field. The link between that question
   and the search keyword is your judgment.
2. For a page comparison, use a previously saved `ai.answer-compare` report.
   A fresh comparison makes public web requests. With permission, supply
   the shop URL, the leading rival URL and the exact question, and use
   `--save`. Put the returned ID in `pageSnapshot` on that query. The pair
   must match the saved URLs and roles. A missing opening answer on your
   page and a direct answer on theirs suggests testing a concise answer
   with a source. Check the original HTML before editing.
3. Optionally supply `answerSnapshot` from a saved `ai.prompt-run` or
   `ai.prompt-changes` search sample for that exact question. Compare the
   snapshot dates with your ranking date. Check matched and expected
   samples. Inspect the provider annotations using the saved evidence
   pointers. A citation to a domain can refer to a different page.
   Destination checks only cover the saved brand. A successful fetch
   establishes neither accuracy nor an actual visitor.

The review makes no web or paid calls. It leaves live baselines untouched.
A missing snapshot leaves ranking evidence available. Keep paid settings,
`dryRun`, `checkPages` and market codes out of the review. Use the live
preview below separately. After an approved edit, compare the same query
and market again. Check your landing page's organic clicks and the exact
GA4 event you selected. Record other changes before interpreting a lift.

## Measure what changed after a revision

```sh
node dist/cli.js reports run competitors.monitor --params '{"target":"our.example","competitors":["other.example"],"keywords":["best bike locks","lock comparisons"],"checkPages":5,"dryRun":true}'
```

After approval, a run samples the top ten organic results for each query,
then checks up to five ranking pages by default. Set `checkPages` to zero
to skip HTML or up to 20 to inspect more URLs. Keep the same market, domains
(up to five rivals) and query list (up to 30) and repeat in the same local
store with fresh approval. Check `savedBaseline` before depending on a future diff.
Save the output separately if you need a permanent sequence of reports.

| What appeared | What to do |
| --- | --- |
| Position 4 followed by 2 | `rankGain` is +2. Compare the landing URL and inspect your own clicks for that period. |
| A query failed between those observations | The next success compares against that query's last usable sample. Check observation dates before comparing gains. |
| A URL left the sample | Recheck coverage and live rankings. The URL may still rank outside the top ten. |
| Body changed at the same URL | Compare the actual page with your archives. Dynamic boilerplate can change a text hash. An unavailable body cannot establish a change. |
| A rival repeatedly appears in the top three | Inspect those specific pages. Report the number of usable queries alongside frequency. A buyer-themed list alone cannot identify who searched. |

## Compare two exports offline

I used the two fictional files below in the browser and the local package.
Each export covers one date and one source. Paste CSV or TSV into the browser,
or use the report's `supplied.csv` field. Remove identifiers, tracking tokens
and private paths first. For real files, pipe a JSON object to
`gwg-seo reports run <id> --params-stdin`. This keeps records out of shell
arguments. The examples show the same JSON inline for inspection.

### Compare two saved exports before paying for more data

I tested the two gap reports with fictional exports. Each source contained
105 candidate keywords and 105 referring hosts. I kept 100 per source.
Forty entries occurred in both lists. I divided 40 by the 160 distinct
entries in either list and got 25% overlap. One source already showed
the owner on a key that the other treated as missing. I set it aside.
That left 159 candidates for each report. Agreement cannot establish how
much of the market either source covered.

For a smaller example, use a combined UTF-8 CSV or TSV. Put a dataset
label and the observation date on **every** row. These fictional ranking
rows use the same engine, country, language and device.

```csv
dataset,observed_on,market,keyword,url,position
Elm,2025-08-28,Google US en desktop,about,https://atlas.example/,1
Elm,2025-08-28,Google US en desktop,route planning,https://north.example/plan,4
Elm,2025-08-28,Google US en desktop,dispatch cost,https://east.example/cost,6
Bay,2025-08-28,Google US en desktop,dispatch cost,https://atlas.example/pricing,18
Bay,2025-08-28,Google US en desktop,route planning,https://east.example/plan,8
Bay,2025-08-28,Google US en desktop,fleet trial,https://north.example/trial,2
```

Save the table as ranks.csv. Check the hostnames and remove private URL
parameters and identifiers before running the following local commands.

```sh
node -e "const csv=require('node:fs').readFileSync('ranks.csv','utf8');console.log(JSON.stringify({domain:'atlas.example',competitors:['north.example','east.example'],supplied:{csv}}))" | gwg-seo reports run keywords.competitor-only --params-stdin --format json
```

Both sources put route planning in their lists. I kept fleet trial for
review and excluded dispatch cost because row 4 contained an Atlas
ranking. A position of 18 still counts as an observation. I would inspect
the existing pricing page before considering another one.

For a publisher comparison, save this fictional example as links.csv.

```csv
dataset,observed_on,source,target,anchor,rel,relevance,reviewed_on,review_note
Elm,2025-08-28,https://partner.example/list,https://atlas.example/,Atlas,follow,,,
Elm,2025-08-28,https://guide.example/apps,https://north.example/,North,follow,relevant,2025-08-29,Compares dispatch tools for fleet managers
Elm,2025-08-28,https://board.example/post,https://east.example/,East,ugc,,,
Bay,2025-08-28,https://board.example/archive,https://atlas.example/,Atlas,follow,,,
Bay,2025-08-28,https://guide.example/apps,https://east.example/,East,follow,,,
Bay,2025-08-28,https://press.example/list,https://north.example/,North,sponsored,,,
```

```sh
node -e "const csv=require('node:fs').readFileSync('links.csv','utf8');console.log(JSON.stringify({target:'atlas.example',competitors:['north.example','east.example'],supplied:{csv}}))" | gwg-seo reports run links.gap --params-stdin --format json
```

The board linked to Atlas in the second sample, so I checked the archive
before planning any outreach. The guide had one supplied relevance label.
I kept the sponsored listing unreviewed. An anchor and a link attribute
cannot establish editorial fit. The checker never contacts a publisher.

#### What to check before trusting a shortlist

- Use one to five named datasets and one to five rival hosts. Each dataset
  needs a positive owner control and at least one rival. The target column
  on links and the ranking URL must match the selected hosts. www is ignored.
  Keep subdomains separate. Remove internal and outgoing links. Use comparable
  collection settings, one date through today and organic positions only.
- Use at most 10,000 rows and two million characters. A record number
  counts data rows from one. Whitespace and case differences in queries
  collapse. Repeated pages cannot create a second competitor.
- Each dataset ranks eligible gaps by the number of rivals. Ties use best
  organic position for keywords or distinct linking pages for publishers,
  then the key. The optional minCompetitors for links applies within each
  dataset. Owner observations anywhere in the input exclude the key from
  the final rows, including observations below the other list's cutoff.
- Compare sources and overlaps first. A missing rival withholds the pair's
  Jaccard fraction. An empty union has no percentage. A label cannot prove
  the exports came from independent indexes. Duplicating a file under
  another name can create perfect agreement without adding evidence.
- The final order favors support across datasets, then rival count, then
  the key. Inspect conflicts for the owner row. The output limit applies
  after the comparison. Use JSON or evidence-csv to preserve the scope,
  source counts and exclusions alongside the candidate rows.
- To audit fit, select a defined sample before opening the links. Record
  relevant, irrelevant or uncertain in relevance, the date in reviewed_on
  and a reason of 1 to 240 characters in review_note. Leave all three cells
  empty for unchecked rows. Use a review date from observation through
  today. Conflicting labels stay disputed. The label applies to the host
  and reviewRecord points to the annotated row, which can differ from the
  example URL. The report cannot authenticate those judgments. In the
  larger exercise I supplied 20 fictional labels. Twelve positive labels
  described those 20 only. The remaining 139 were unreviewed.

Use supplied.csv without dryRun, market codes or paid approval. The offline
path makes no provider requests. For live acquisition, remove supplied and
request a separate cost preview first.

### Check link destinations before prospecting

```sh
gwg-seo reports run links.referring-domains --params '{"target":"atlas.example","supplied":{"source":"Fictional export","observedOn":"2025-08-28","csv":"source,target,anchor,rel,target_status\nhttps://list.example/tools,https://atlas.example/,Atlas,follow,410\nhttps://list.example/tools,https://north.example/,North,follow,200\nhttps://list.example/compare,https://atlas.example/,Atlas,follow,410"}}' --format json
```

I counted one referring host, three links, two source pages and one Atlas
destination. Both pages used the same label for Atlas. One host linked to
both products. That made a template review more useful than a request for
another listing. Both Atlas records reported 410. Confirm the current status,
then check for a replacement before editing any redirects.

Use `source,target,anchor,rel`. The optional `target_status` is an HTTP status
from your collection. A blank stays unknown. Only 404 and 410 qualify for
the recovery check. Conflicting status values for one URL stop the import.
The report drops outbound and same-host links. It removes URL fragments and
deduplicates identical source and target URLs with the same normalized anchor
and rel. Host grouping ignores www. Other subdomains stay distinct. Use only
competitor destinations you intend to compare. Every extra host can count
as a rival.

The repeated-anchor check requires at least two distinct source pages on
the same host linking to you with the same case-insensitive label. Neither
this observation nor a nofollow, sponsored or ugc attribute measures quality.
The supplied mode estimates no authority or spam rating. It returns up to
100 hosts by default. Change `limit` to a value between 1 and 1,000.

### Compare dated ratings without filling in missing publishers

This fictional file has two publishers. Only the first has a rating.

```csv
source,target,anchor,rel,rating_host,rating_date,ahrefs_dr
https://team.example/article,https://atlas.example/help,Guide,,team.example,2025-08-27,0
https://team.example/article,https://atlas.example/help,Guide,,,,
https://news.example/post,https://north.example/,Partner,sponsored,,,
```

Use this text as supplied.csv in the previous example. I found one duplicate
link, one host with an explicit zero and one with no observation. Inspect
`summary.ratings.own` and `summary.ratings.rivalOnly` in the data. A shared
publisher counts once in the first group. A publisher that links only to
competitors in this file counts once in the second. The second range has
two null endpoints. With no comparable value I would read the placement
before making a pitch. Add a rating for news.example on the same date and
check the range again. Its sponsored link still merits review.

Choose one column for the entire file. [Ahrefs Domain Rating](https://ahrefs.com/blog/what-is-a-good-domain-rating/)
uses 0 to 100 and [Semrush Authority Score](https://www.semrush.com/knowledge-base/en/articles/18179709-what-is-authority-score)
uses 1 to 100. Use `ahrefs_dr` or `semrush_as` respectively. Enter up to six
decimal places. Use domain measurements only. Enter the exact source hostname
in `rating_host`, ignoring www. Never assign the parent domain's value to a
subdomain. Use one `rating_date` in YYYY-MM-DD, no later than observedOn.
Leave all three fields empty for unknown hosts. An unrated file needs none
of these columns. Resolve conflicting observations even on duplicate rows.

The first rated input row appears as `suppliedRating.record` on the host,
counting data records from one. Ranges use all qualifying hosts before the
output limit. They describe only supplied values. The report neither
authenticates the measurements nor uses them to rank opportunities.
Plain CSV preserves the rating object in one cell. Use evidence-csv for
individual values or the browser download for separate rating columns.

### Estimate clicks on a comparable set of buyer terms

```sh
gwg-seo reports run keywords.domain-summary --params '{"domain":"atlas.example","supplied":{"source":"Fictional export","observedOn":"2025-08-28","csv":"keyword,url,position,monthly_volume,ctr_low_pct,ctr_high_pct\nrouting software,https://atlas.example/product,8,1000,1,2\nrouting software,https://north.example/compare,2,1000,6,9\nrouting software,https://east.example/reviews,3,1000,4,6","market":"Google US en desktop"}}' --format json
```

For “routing software” I got 10 to 20 monthly clicks for Atlas and 60 to 90
for North under the supplied assumptions. East had 40 to 60. The three
positions came from a fictional export. The volume and click rates were
scenario inputs. I used the same 1,000 searches for every row. Summing the
Atlas estimates across the two rivals would count its query twice.

Use `keyword,url,position`. Include the engine, market, language and device
in `market`. Each hostname contributes its best position per normalized
query. `rows` shows the leading rival. `competitors` compares your site with
each rival over its own shared keywords. Set `competitorLimit` from 1 to 100
(default 20). `estimateRecords` refers to the original data rows starting
with 1, owner then rival. Remove blank lines when looking up these numbers.

Model clicks only when you have a defensible range. Supply `monthly_volume`,
`ctr_low_pct` and `ctr_high_pct` for each best row. Use 2 for 2 percent.
The calculation multiplies volume by each percentage and divides by 100.
The totals sum the unrounded values and round once to two places. A tied
position or missing assumption excludes the pair. Real zeroes remain zero.
The result describes the supplied queries. It cannot measure total domain
traffic, actual visits, revenue or the chance of a sale.

Both imports take up to 10,000 single-line records and two million characters.
Keep lines within 16,000 characters and 64 fields. Use double quotes to
escape commas and double any quotes inside a quoted field. The output
budget can limit visible rows. Check coverage and totals before working
from the first screen. Omit provider selection, paid approval, live market
codes and dryRun. A separate paid preview can price fresh collection.

## Find links worth investigating

```sh
node dist/cli.js reports run links.gap --params '{"target":"our.example","competitors":["other.example","rival.example"],"minCompetitors":2,"dryRun":true}'
node dist/cli.js reports run links.referring-domains --params '{"target":"other.example","provider":"ahrefs","limit":10,"dryRun":true}'
node dist/cli.js reports run links.unlinked-mentions --params '{"target":"our.example","brand":"Bike Locks","limit":10,"dryRun":true}'
node dist/cli.js reports run links.broken-opportunities --params '{"competitor":"other.example","limit":10,"dryRun":true}'
```

Start with [referrers shared by rivals](https://docs.dataforseo.com/v3/backlinks/domain_intersection/live/).
The example requires both competitors to appear in the returned intersection.
The default is one. A higher minimum narrows the sampled rows. Check the
editorial context before prioritizing a referrer. [Ahrefs referring domains](https://docs.ahrefs.com/en/api/reference/site-explorer/get-refdomains)
provides another index for reviewing a domain's link profile.

For a free mention check, provide an array named `urls` with up to 25 public
article URLs along with `brand` and `target`. Omit `dryRun` to fetch those
pages directly. In the local test one page mentioned the brand without
linking, another already linked with nofollow, and the third blocked access.
Only the first qualified for review. Check the rendered page for tracking
redirects, scripts and brands that share the same name.

I checked the short name `AI` against fictional copy. “Paid tools” and
“studio.ai” produced no candidate. “Paid tools include AI.” returned an
excerpt around the standalone name. Matching ignores case, normalizes
equivalent Unicode spellings and collapses whitespace. Punctuation inside
a name stays literal, so `C++`, `AT&T` and `.NET` keep their symbols.
Letters, combining marks, digits and underscores touching the name block
a match. This conservative rule can miss names embedded in writing without
spaces. Inspect the original passage and alternate spellings before
concluding a publication omitted the brand. A match on an acronym can
still refer to something else.

**Copy this prompt**

> Use @getwickedgrowth/seo locally. Describe links.unlinked-mentions and run it with my brand, target domain and approved public urls array. Leave paid providers disabled. Show the exact excerpt and checked URL for each candidate. Keep linked pages, ambiguous acronyms and incomplete checks separate. Do not contact anyone.

A [backlink index](https://docs.dataforseo.com/v3/backlinks/backlinks/live/)
can retain an old error. The broken-opportunities report checks for the link
in current source HTML and an HTTP 404 or 410 at the destination. In our
fixture a 410 qualified, a recovered 200 did not, and a link missing from the
source was excluded. Open the article and identify a replacement that answers
the same question. These checks send no outreach.

## Read dated local observations without an account

Use your own permitted observations in `supplied`. The following examples use
fictional IDs and numbers. Each command makes zero requests. The separate
`dryRun` option previews calls only. Leave it out to calculate the results.

```sh
gwg-seo reports run local.maps-grid --params '{"keyword":"bike repair","placeId":"ChIJMill","latitude":42,"longitude":-73,"radiusKm":2,"supplied":{"observedOn":"2026-10-28","cells":[{"row":1,"col":1,"organic":[{"rank":3,"placeId":"ChIJMill"},{"rank":1,"placeId":"ChIJHill"}]},{"row":1,"col":2,"complete":true,"organic":[{"rank":1,"placeId":"ChIJHill"}]},{"row":2,"col":0,"organic":[{"rank":1,"placeId":"ChIJHill"}]},{"row":2,"col":2,"organic":[{"rank":7,"placeId":"ChIJMill"}]}]},"allowPaid":false}'
gwg-seo reports run local.business-profiles --params '{"placeId":"ChIJMill","competitors":["ChIJHill","ChIJTown"],"supplied":{"observedOn":"2026-10-28","profiles":[{"placeId":"ChIJMill","reviews":80,"rating":4.6},{"placeId":"ChIJHill","reviews":120,"rating":4.3}]},"allowPaid":false}'
```

Record one UTC calendar day (`observedOn`) per comparison. The date, location
and source are your assertions. The report cannot verify them. Use the exact
grid settings of your source. Zero-based rows run south and columns run east
from the northwest corner. Use distinct organic ranks within depth, never
sponsored placements. Keep unreadable IDs as null. Mark a cell `complete`
only when you transcribed the entire returned sample. An exact hit can stand
alone. Without a match, empty, incomplete or unidentified samples stay unknown.
Only the provider path fetches data. Missing cells are never filled remotely.

Of nine points, three were measured. The target appeared at 3 and 7, once
in the top three, with a mean rank of 5 when found. The eastern sample was
a miss and six points remained unknown. Rival counts include measured points
only. The next command compares two branches with a third absent. Hill had
40 more reviews and a rating 0.3 below Mill. Town stayed unknown. Omit missing
profile fields. Zero reviews is a measurement. Do not infer why a branch ranks.

To reproduce the offline checks, run `node --test test/local-observations.test.mjs`
after building. These fixtures exercise the same calculations as the CLI,
library and local MCP. No live provider result is claimed.

## Preview live local research

```sh
node dist/cli.js reports run local.maps-grid --params '{"keyword":"bike repair","placeId":"ChIJTarget","latitude":42,"longitude":-73,"radiusKm":2,"size":3,"dryRun":true}'
node dist/cli.js reports run local.business-profiles --params '{"placeId":"ChIJTarget","competitors":["ChIJOther"],"dryRun":true}'
```

Replace the fictional Place IDs with exact branch identifiers. Use a 3, 5 or
7 point side length. Radius is the approximate distance from center to edge.
Rows run north to south. The example previews nine [Maps requests](https://dataforseo.com/pricing/google-serp/google-maps-serp-api)
at $0.002 each, or $0.018 at the bundled rate. Each point defaults to depth
20 and zoom 15. Only matching organic [Maps listings](https://docs.dataforseo.com/v3/serp/google/maps/live/advanced/)
contribute to the rank.

In the fixture one point returned rank 3. Another showed the business only
as an ad, alongside a different organic listing. One point returned no usable
listings, the fourth hit a provider failure and five were skipped. Report one
appearance across two measured points, nine requested, and mean rank 3 when
found. A citywide average would obscure the missing data.

Use the IDs of frequent top-three rivals in the [public business profile](https://docs.dataforseo.com/v3/business_data/google/my_business_info/live/)
comparison. Check category, website, rating and review count for up to nine
rivals. Correct a wrong branch URL on the listing you manage. A review-count
gap alone cannot explain rankings. Missing or unmatched profiles stay unknown.

## Copy this prompt into an agent

```text
Use @getwickedgrowth/seo to compare [domain] with [competitors] for [buyer queries]
in [market]. Describe the installed reports first. Cluster any rankings I supply
locally with keywords.serp-clusters. For competitor discovery, history, top pages,
content briefs, monitoring, links or local checks, select only the reports needed
to answer my question. Preview every paid request with dryRun true. Show scope,
provider, request count, estimated dollars or units and pricing links. Wait for
my explicit approval for each paid run. Never request keys in chat. Cite the
actual query, URL, position, source and date for each observation. Show missing,
failed and skipped samples. Separate estimates from my own analytics. Recommend
one next action, explain how to verify it and specify which result would change
your recommendation. Do not contact anyone or change a page or listing.
```

## Reproduce the checks

Run `npm run build`, then `node --test test/research.test.mjs test/deep-offsite.test.mjs`.
The tests use fake provider responses and local HTTP fixtures. They cover
cost previews, refusal without approval, partial errors, source checks,
monitoring and exclusions. Live provider access, account pricing and actual
result coverage still require separately approved checks.
