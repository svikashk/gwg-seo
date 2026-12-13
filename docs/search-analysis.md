# Decide what to fix after a search traffic drop

Start with the page that lost clicks. Check which queries changed, whether
demand followed last year's pattern and how much that landing page matters
to your business. A drop of 80 clicks can warrant less work than a drop of 20
if the second page consistently attracts people who start a trial.

The numbers here come from synthetic fixtures in `test/search-diagnostics.test.mjs`,
`test/search-coverage.test.mjs` and `test/search-events.test.mjs`.
No example claims a customer result. Use a verified Search Console property and
replace the example dates and URLs before running the commands. From a built
checkout you can substitute `node dist/cli.js` for `gwg-seo`. Use `gwg-seo auth login`
with an authorized account first. Keep tokens and personal data out of prompts.

## Establish whether clicks actually fell

```sh
gwg-seo reports run search.overview --params '{"site":"sc-domain:shop.example"}'
gwg-seo reports run search.daily-anomalies --params '{"site":"sc-domain:shop.example","metric":"clicks","lookback":14}'
gwg-seo reports run search.surfaces --params '{"site":"sc-domain:shop.example","surfaces":["web","image","discover"]}'
```

The [Search Analytics API](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)
can omit dates, anonymize queries and return only top rows. Search dates follow
Pacific time. Most daily reports end three days before the current UTC date by
default. Check the date range in the result, `coverage.reasons` and `daysObserved`.
On the overview and surface reports, an incomplete daily series suppresses the
window change. The displayed sums describe only the rows returned.

For example, over seven days Web returned 630 clicks, Images 84 and Discover
60 across just six dates in a synthetic sample. Web supplied 630 of the 774
observed clicks (81.4%). On the six shared dates, Web supplied 540 of 672
(80.4%). Use `commonDays` for that comparison. A missing day has no measured
value. A returned row with zero clicks still counts as observed. Multimodal
results may overlap with Web and stay outside both denominators.

Inspect `gaps.current` and `gaps.previous` for the number of omitted dates and
up to seven examples. If a surface fails, preserve results for the others and
retry the missing request before comparing shares. No shared dates means no
matched total. Check `topPagesAvailable` and `topPagesAtLimit` separately.
A page breakdown can fail or hit a limit even when the daily totals are complete.

| Observation | Next check |
| --- | --- |
| Two consecutive dates have no row | Check property access, reporting lag, server logs and index coverage. A `traffic-data-gap` finding means the values are unknown. |
| Clicks hit zero on an observed row | Inspect impressions on the same dates. Stable impressions point toward CTR or result layout. Falling impressions merit an indexing and ranking check. |
| A page appears only in the previous window | Verify it with an exact URL filter. A cap, canonical change or privacy filtering can hide the page. The decay analysis excludes unmatched pages. |
| A search appearance disappeared from the table | Check `unobserved`. A measured loss requires both rows and at least a 50% decline from 100 previous impressions by default. |
| Only hourly results fell | Check `hoursWithData` and repeat on settled daily data. The hourly report drops unfinished hours even without offsets. Inspect `repeatedHours` and `missingHours`. Ambiguous Pacific clock hours contribute to neither totals nor averages. Gaps in either comparison window prevent a trend. |

The daily report looks back 14 calendar days by default and requires at least
half that many observed days. It scores a point as 0.6745 times its distance
from the median, divided by median absolute deviation. A score with absolute
value at least 3.5 triggers review. With zero deviation it instead divides
the distance by the square root of the larger of one and the median. This is
a count heuristic. In the fixture, seven 100-click days followed by an observed
zero produced −10. The next two missing dates produced one separate gap and
no additional traffic drops.

## Separate exposure, click-through rate and seasonality

```sh
gwg-seo reports run search.decay --params '{"site":"sc-domain:shop.example","startDate":"2026-11-01","endDate":"2026-11-07","yearAgo":true}'
gwg-seo reports run search.page-queries --params '{"site":"sc-domain:shop.example","page":"https://shop.example/locks","minImpressions":20}'
```

The example page fell from 100 clicks on 1,000 impressions to 40 on 800.
CTR went from 10% to 5%. The report uses the mean of those rates, 7.5%, to
translate 200 fewer impressions into a loss of 15 clicks. The remaining 45
came from the CTR change across an average of 900 impressions. These parts
reconcile to the 60-click decline before rounding. The calculation cannot tell
whether lower CTR came from a snippet, ranking changes or a shift in queries.
Check the exact queries and devices before rewriting.

`yearAgo` compares both windows with the matching weekdays 364 days earlier.
In this fixture last year's previous window had 100 clicks and its next window
had 50. Multiplying this year's baseline of 100 by 50/100 gives 50 expected
clicks under the same pattern. Actual clicks came in 10 below that benchmark,
a residual of −20%. **Do not add the 10 to the 60.** The residual is another
view of the same loss.

A missing page, zero prior-year baseline or failed historical read can leave
`seasonal` null. The report skips historical windows starting more than 480
days ago to limit retention bias. A single year can include launches, holidays
on different weekdays and ranking changes of its own. Inspect the four
observations before using the multiplier.

## See which customers and products may be affected

```sh
gwg-seo reports run search.segment-trends --params '{"site":"sc-domain:shop.example","queryGroups":{"brandTerms":["Acme"],"categories":[{"name":"Bike security","terms":["bike locks"]},{"name":"Other locks","terms":["locks"]}],"commercialTerms":["pricing","buy","compare","best"]}}'
```

The optional `queryGroups` section adds two query reads. The example
“ACME bike-locks pricing” matches the brand, the first category and commercial
intent. “Acmeology locks” misses the whole brand term and matches the second
category. Matching lowercases phrases and collapses punctuation and whitespace.
Category order matters. Brand, category and intent are separate views and
their counts overlap. The results include matched changes, current and previous
samples, the applied rules and example queries.

Use `search.branded-split` when you want Google's own classification.
Supply `brandTerms` for properties without classification rows. A commercial
word is a clue to the question someone asked. Identifying a particular buyer
or a qualified lead requires separate evidence.

## Check a Google rollout against the data

```sh
gwg-seo reports run search.update-impact --params '{"site":"sc-domain:shop.example","latestCompleted":true,"days":14}'
gwg-seo reports run search.update-winners-losers --params '{"site":"sc-domain:shop.example","updateDate":"2026-11-10","updateEndDate":"2026-11-12","days":7}'
```

`latestCompleted` reads the [public Google Search Status feed](https://status.search.google.com/incidents.json)
without credentials or property details. It reads up to 10,000 entries and accepts up to 500 completed ranking events. It looks for a
completed Ranking event titled as an update with at least one post-rollout day
available. It skips open events, preannouncement records and starts older than
480 days. This can miss updates. Check the returned source against the
[dashboard](https://status.search.google.com/) and inspect any overlapping
events. If the feed is unavailable, supply verified dates explicitly.

The second command uses synthetic dates. Substitute the returned `update.date`
and `update.endDate` from the first command. The same fields can be supplied as
`updateDate` and `updateEndDate` to `search.update-impact` instead of automatic
discovery. Omitting the end treats the start as a single event day.

In the fixture, the rollout occupied November 10 through 12. The seven-day
windows covered November 3 through 9 and November 13 through 19. Traffic
during rollout stayed in the daily series but did not enter either total.
Pre-rollout clicks were 700, post-rollout clicks were 350 and the finding
reported a 50% fall. A missing day suppressed that finding. The report flags
changes of at least 10% when measured against positive prior clicks. A recent
rollout can shorten both windows equally. Compare deploy logs, tracking,
seasonality and competing pages before attributing a change to Google.

### Repeat the comparison with a file

I used the fictional [rollout sample](rollout-sample.json) to compare a local calculation with the CLI and MCP. From an installed project, run this command. From the package source checkout use `docs/rollout-sample.json` as the input path.

```sh
gwg-seo reports run search.update-impact --params-stdin --format json < node_modules/@getwickedgrowth/seo/docs/rollout-sample.json
```

| What I checked | Result |
|---|---|
| November 7 to 9 | 60 clicks on 300 impressions, 20% CTR |
| November 10 to 12 | All 2,991 clicks excluded during rollout |
| November 13 to 15 | 30 clicks on 300 impressions, 10% CTR |
| Difference | 30 fewer clicks, down 50%. CTR fell 10 percentage points. |
| Catalog release, November 9 to 14 | 1 day before, 3 days during and 2 days after the selected rollout |

Both comparison periods include another release. I would inspect unchanged pages and repeat the comparison over settled weeks before deciding which pages to edit. The three-day sample deliberately demonstrates a provisional result.

Supply 1 to 10,000 unique date rows with nonnegative whole counts. An absent date stays missing. A duplicate date stops a manual import. Set `updateDate`, an optional inclusive `updateEndDate`, and `days` from 3 to 60. The maximum rollout is 120 days. Supply up to 100 other named periods as `comparisonEvents`. Leave the primary event out. Each event has an inclusive `start`, `end` and `name`. Without a calendar, `calendar.checked` is false. An empty list of overlaps then tells you nothing about concurrent events. Overlapping events may share days. Never add their durations to infer the number of distinct days affected.

The browser and offline report keep the requested length. Check `windowComparison.before.missing` and `windowComparison.after.missing`. The existing `totals` fields retain observed subtotals, while `windowComparison` withholds incomplete window totals. Raw count differences can survive zero impressions. CTR needs impressions and a percentage change needs a positive baseline. The CLI omits the traditional `totals.change` and any finding when either window has zero impressions. Only connected reads can provide device and position observations. The CSV separates calendar entries from daily rows. Filter on `kind=day` and `status=observed` before adding counts. The page CSV includes both movement directions.

For local MCP pass the JSON as the `params` object of `seo_run` with `id` set to `search.update-impact`. Keep private exports off the hosted service. The library also accepts the same observations directly.

```js
import { readFile } from 'node:fs/promises'
import { compareRollout } from '@getwickedgrowth/seo'
const sample = JSON.parse(await readFile('node_modules/@getwickedgrowth/seo/docs/rollout-sample.json', 'utf8'))
const result = compareRollout({
  start: sample.updateDate, end: sample.updateEndDate, days: sample.days,
  rows: sample.dailySample, events: sample.comparisonEvents
})
console.log(result.delta, result.overlaps)
```

### Align connected dates

Search Console uses [inclusive Pacific dates](https://developers.google.com/webmaster-tools/v1/searchanalytics/query). The connected event reports allow three days for processing from today's Pacific date. Check `shortened` before comparing the result with a previous run. At fewer than seven days per window the report marks the result provisional. Google recommends [waiting a full week after a core update](https://developers.google.com/search/docs/ranking/core-updates). Confirm actual data availability before reporting an effect.

The automatic lookup uses the other eligible completed events in the feed. Explicit dates use your supplied events only. `latestCompleted` cannot be combined with manual dates, a separate calendar or a daily sample. When using `search.update-winners-losers`, pass the dates and other events explicitly. Compare the same site, search type, actual dates, source and completeness when reviewing snapshots.

To verify a property from the source checkout, configure read-only access, set `GSC_SITE`, `GWG_UPDATE_START` and `GWG_UPDATE_END` and run `node scripts/verify-rollout.mjs`. It checks seven days per side and up to 1,000 page rows per window. It reads Search Console and repeats the calculation offline in a temporary directory. The output contains dates and coverage counts. Property names, addresses, credentials and individual page results stay out of the output.

### Check missing dates before diagnosing a device or page

In a second fixture November 7, 8 and 9 each contributed 20 clicks. Replacing
November 9 with another November 8 row worth 500 clicks still leaves three
rows. The report discards both copies of November 8 and records only 20
observed clicks. Inspect `daysObserved.before` and `missingDays.before`. The
latter lists both November 8 and 9. A returned row with zero clicks still
counts as an observation. Check the actual window boundaries on recent
events, since the available days can shorten both periods.

When `dailyComplete` is false, the impact report withholds the change,
click drivers, device comparisons and findings. Daily rows during the
rollout can still appear for context. If those are the only rows, coverage
is unavailable. A completed read of a device breakdown can omit labels.
Check `devicesOneWindowOnly` before making a device claim. A temporary
failure of one device request leaves its `deviceReadAvailable` flag false.
Daily totals can survive that failure. Check property permissions if the
request stops on an access error.

The winners report checks the property’s daily series for the selected
search type. A gap withholds the rankings, segment changes, patterns and
loss findings. It still reports the observed matched-page totals. The
property-level date check cannot verify each page on every date. For a
specific deployment, narrow the comparison to the affected URLs.

## Forecast clicks for an individual page or query

```sh
gwg-seo reports run search.forecast --params '{"site":"sc-domain:shop.example","queries":["bike lock","spare key"],"historyWeeks":8,"horizonWeeks":4}'
gwg-seo reports run search.forecast --params '{"site":"sc-domain:shop.example","pages":["https://shop.example/locks"],"historyWeeks":4,"horizonWeeks":2,"endDate":"2026-11-28"}'
```

Choose either pages or queries, up to 20. Each distinct input gets an exact
filter and one daily series. History covers 4 to 16 whole weeks and the
projection covers 1 to 13 weeks, starting the day after `endDate`. At least
four complete weeks must be available, including the final week. Missing
dates invalidate their seven-day block. Returned zero clicks remain zero.

In the query fixture the first three weeks each contained daily clicks of 1,
2, 3, 4, 5, 6 and 7. The last week added two clicks each day. The report held
that week out, predicted 28 and observed 42. Mean absolute daily error was
two. It then refit weekday medians on all four complete weeks and projected
56 clicks over two weeks. The forecast missed a recent increase in the
holdout. Check whether the increase persisted before using that baseline.

`observedWeeklyRange` is the minimum and maximum week actually observed.
It supplies no probability interval. This method assumes stable demand,
rankings and CTR, repeating weekly patterns, and no underlying growth trend.
It applies no annual uplift. Low-volume queries may lack enough daily rows.
Read `missing` and `failures` before expanding the history. Avoid summing
overlapping page and query projections.

## Choose the next action by business relevance

```sh
gwg-seo reports run reporting.action-list --params '{"site":"sc-domain:shop.example","startDate":"2026-11-01","endDate":"2026-11-07","conversions":{"goal":"trial","startDate":"2026-11-01","endDate":"2026-11-07","pages":[{"url":"https://shop.example/locks","organicSessions":100,"convertedSessions":1},{"url":"https://shop.example/keys","organicSessions":100,"convertedSessions":20}]}}'
```

Use aggregated organic landing-page sessions from one consistent analytics
definition. Count a session once if it met the named goal. Raw event counts
can exceed sessions and do not work here. Use the same reporting dates and
exact URLs as Search Console. Include at least 30 organic sessions per page
by default or specify `minSessions`. Keep names, emails and identifiers out
of the input.

In the fixture the locks page lost 80 clicks and the keys page lost 20.
The raw action list ranked locks first. Weighting the two scores by observed
session conversion rates gave 80 × 1% = 0.8 and 20 × 20% = 4. The keys page
moved first. These are prioritization scores. A Search Console click and an
analytics session have different definitions, so the scores cannot predict
incremental trials or assign a conversion to a keyword. Review the sample size
and goal quality before acting.

`reporting.month-plan` accepts the same observations. Actions with missing
or thin conversion data follow eligible actions, ranked by raw click score.
A split across pages has no measured click gap by itself and receives zero
priority points. The refresh queue takes the larger of clicks lost and CTR
shortfall. Striking-distance impressions break ties. Review overlapping
actions together before assigning work.

### Verify a deployed change on a fixed list of pages

```sh
gwg-seo reports run search.before-after --params '{"site":"sc-domain:shop.example","changeDate":"2026-11-23","days":14,"urls":["https://shop.example/integrations/inventory/","https://shop.example/integrations/dispatch/"]}'
```

The report excludes the change day and sends escaped page filters to Google
before the row limit. A supplied `pageRegex` and `urls` list both apply when
present. Each filter batch gets a daily read across both windows and two
page reads. The report uses up to 32 batches and stops on both sides when
either page budget runs out. Keep the URL list small and use public addresses
without credentials. Compare `filterBatches.checked` with the requested count.

Only pages with a unique row on both sides enter the matched totals.
`oneWindowOnly` lists up to 500 pages with usable evidence on just one side.
`unseenUrls` lists requested pages absent from the checked batches.
`uncheckedUrls` identifies skipped batches. Never treat these missing pages
as having lost all their clicks. If `matchedPages` is zero, there is no
comparable sample. A daily gap in a checked batch withholds the page deltas
and combined change. The displayed dates must be present across every
checked batch. Run a single URL separately to investigate a sparse cohort.

For both page reports, `rowsAtLimit` means a page read reached its cap.
Matched rows can still be compared when their daily scope is complete.
Their changes describe that sample only. Automatic loser findings stay
off at the cap. For example, if the first page went from 50 clicks to a
reported zero and a second page had 31 clicks only in the first period,
the matched decline is 50 clicks. Counting 81 lost clicks would invent a
zero on that second page. Narrow the selection or raise `maxRows` and
check again after 7, 28, 56 and 90 days where data permits.

For these three release comparisons, an empty cohort has null totals.
A returned row with zero clicks remains a measured zero. Without impressions,
the total CTR and position are unknown. The 10% impact threshold uses the
underlying click counts. Losing 299 clicks out of 3,000 rounds to 10.0% on
display but falls short of 300 clicks, so it produces no finding.

## How much of the query list did I see?

I compared a fictional review query with one and two returned landing pages. The guide had 120 impressions at position 14. The tours page added 900 at position 2. Together they averaged (120 × 14 + 900 × 2) / 1,020, or 3.41. The guide was the only page in the capped read. The tours page led by impressions in the larger read. I withheld the weak community finding in the first case because the other pages could reverse it. The full example fell below the threshold of a reported position greater than ten.

Check `coverage.status`, `sampleOnly`, `observedRows` and `hidden` in JSON, the agent brief and CSV. On an empty read the result is unavailable. With observed input and no qualifying rows the result can be complete. A complete response still reflects the queries the property disclosed. The first 5,000 rows are requested by default. Use up to 10,000 with `maxRows`. That input cap differs from `limit`, the number of entries to display.

| Report | What can still be used in a sample? | What does hidden count? |
| --- | --- | --- |
| `search.quick-wins` and `search.ctr-gaps` | Inspect the observed median. Missing pairs can shift it, so automatic findings wait for a complete read. | Qualifying pairs beyond the displayed list. |
| `search.cannibalization` | Review the observed URLs. Missing pages change the denominator for impression shares. | Qualifying queries beyond the displayed list. |
| `search.query-clusters` | Check shared terms. Another query can change which word is most frequent and move a query into another group. | Eligible groups beyond the displayed list. Each group previews up to ten queries. |
| `search.forum-queries` | Review wording and the leading observed URL. Withhold automatic weak community findings until the read has no gaps. | Matching query groups beyond the displayed list. |
| `search.striking-distance` | An exact query and page pair can still meet the thresholds. Verify other landing pages before choosing a target. | Eligible pairs beyond the displayed list. |
| `search.local-queries` | Review supplied and inferred place labels separately. The words give no visitor location. | Matching queries beyond the displayed list. |
| `search.prompt-drafts` | Edit a wording template. Intent counts use the displayed drafts only. | Observed query rows that received no draft due to the display limit. |

I tried a fictional export with ten query and page pairs. I limited the provider read to eight pairs and found four quick wins. The four CSV rows each showed `sampleOnly=true`, `observedRows=8` and `hidden=0`. A second read returned all ten pairs, but I chose to display one result. That CSV showed `sampleOnly=false`, `observedRows=10` and `hidden=4`. I could expand the second list by changing `limit`. Only a larger provider read could address the missing inputs in the first. When no rows qualify, the CSV carries a summary row with `shown=0`.

To replay the two-page example offline, run `node --test test/query-scope.test.mjs` in a built checkout. For keyword lists, consult the [local recovery guide](local-recovery.md) before using an incomplete inventory. Rank tracking and share of voice check the saved terms before reading Google.

## Should I act on the topic map?

I checked a fictional bike shop with one query, “how to adjust a bike seat”. The first page earned 120 impressions at position 14. It would qualify for a thin topic flag on its own. The second page earned 900 impressions at position 2. The weighted position across both was 3.41. The shares were 11.8% and 88.2%, so the pair also fell short of the two 20% shares needed to flag a split.

| What I saw | My next check |
| --- | --- |
| `sampleOnly=true` in `search.topic-map` | I kept the observed rows for review. I treated the empty flags and null summary counts as withheld judgments. I inspected incomplete pairs and checked the read cap before proposing work. |
| `omittedQueries` above zero | I raised `maxQueries` within the 3,000 limit or narrowed the window. A larger `limit` only displays more groups. |
| `summary.unclustered` above zero | I checked the original wording. A query can lose all its meaningful terms after stopword removal. |
| Unknown page fit on an opaque path | I opened the page. A URL like /p/123 supplies no useful words for the fit check. Share and position can still support a separate observation. |
| `hidden` above zero | I increased the display limit. Summary counts cover every clustered topic. Findings cover displayed topics, up to 300 findings. Each topic shows up to ten queries and ten pages. |

In `search.faq-brief`, I used a second fictional example. I gave one page two different questions with 210 and 110 impressions, and a second page one question with 90. With `pages=1` and `questionsPerPage=1`, I saw one question with 210 impressions. The page total was 320. One page was hidden and one question was hidden on the displayed page. I left `unanswered` unknown because I had not requested a page fetch.

Read `observedRows` as usable query and page pairs. The FAQ CSV keeps one row per displayed page with its eligible and hidden question counts. `hiddenQuestionsOnShownPages` repeats the overall hidden question count for those pages. Do not sum that column. A checked page counts only displayed misses. A failed or clipped check can leave the count unknown. Confirm a real answer by reading the text before changing a page. The same fixture test above covers both reports.

## Copy this prompt into an agent

```text
Use @getwickedgrowth/seo for [verified property] and [date range]. Start with
search.overview, search.daily-anomalies and search.decay with yearAgo true.
Check query categories and buying intent via search.segment-trends for [terms].
For a suspected rollout, run search.update-impact with latestCompleted true,
cite the source, and exclude the full rollout in search.update-winners-losers.
Run search.forecast separately for [pages] and [queries]. Show missing dates,
the holdout error and assumptions. If I supply same-window organic session
aggregates, use reporting.action-list with conversions for [goal]. Cite the
observed URLs, date windows and metrics behind one next action. Explain what
would change that recommendation and how to verify it after deployment. Never
infer zero traffic from missing rows or claim keyword-level attribution. Do
not edit the site, contact anyone or use paid providers.
```

Run `node --test test/search-diagnostics.test.mjs` after building to reproduce
the fixture checks. They exercise the reporting code with simulated Google
responses, including failures. Live property access and the production API
responses require a separate authorized check.
