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
without credentials or property details. It checks up to 500 entries for a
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
