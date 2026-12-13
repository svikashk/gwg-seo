# What changed in a weekly or monthly review?

I ran the comparison with a fictional pump supplier. An analyst had saved the position of “AI” as 16 in both weeks. In the first week a single matching search answer mentioned the supplier and cited its manual. The second week had no matching answer. The rank component held at 0.25. The combined index went from 62.5 to 25 because the AI component disappeared. I kept the ranking and held the alert.

## Repeat the comparison

Use a store with saved search.rank-tracking or keywords.live-rank reports and, optionally, AI prompt runs. The following command reads local snapshots only. Replace the example host and topic.

    gwg-seo reports run reporting.share-of-voice --params '{"domain":"pumps.example","weeks":4,"groups":[{"name":"Planning","keywords":["AI","line sizing"]}]}' --format json

The reader scans the newest 300 snapshot entries, groups saved times into UTC weeks starting Monday and takes the latest rank per keyword per week. Missing or shallow results stay unknown. A position below the top 20 scores zero. A missing domain from a saved live results page can establish zero only with at least 20 organic results. Search Console averages may span overlapping dates.

Use separate stores for different projects. Supply the domain to select one host from a mixed store. Supply site for an authorized Search Console read, including the exact property for saved Search Console rank rows. Clicks cover only matching returned queries, capped at 10,000 rows across dates and queries. A missing match returns null. An observed zero returns zero. If a request fails, retry after checking coverage and quota. Saved observations remain available.

The AI component requires provider citation metadata for every matching answer. A source attributed by the provider still requires verification before you treat it as a checked link. Neither a mention nor a citation proves a visit. Evaluate referral sessions and the chosen conversion separately.

A drop of ten points can raise an alert only for the last two adjacent observations with matching inputs. Check comparableToPrevious, the provider, prompt, model, sample count and ranking source. Scores use only available components. One answer is too little evidence for a change in strategy.

## Check month length

I held daily clicks at ten. January 2026 returned 310 and February returned 280. Reporting.month-review showed a loss of 30 clicks alongside dailyAverages of ten for both months. On a missing date the affected daily average became null. Review the calendar before investigating a drop.

The tests in test/reporting-scope.test.mjs exercise both cases with fictional providers. Run npm run build and then node --test test/reporting-scope.test.mjs.

## Prompt to copy

Use @getwickedgrowth/seo with local snapshots. Ask which domain and topic to inspect. Run reporting.share-of-voice for the last four weeks without site or any paid calls. Show both latest points, sample counts, missing sources and comparability. Explain what the evidence supports and which observation to collect next. If the samples changed, withhold any claim of a decline.

## What happens when Search Console cuts off a result?

I replayed seven fictional query and page pairs at position six with 100 impressions each. They earned 10, 9, 1, 0, 0, 0 and 0 clicks. The first three pairs produced a 9% median. The full set produced a zero median. An apparent eight-click opportunity depended entirely on the cutoff.

When the read is incomplete, check sampleOnly in search.quick-wins, search.ctr-gaps, search.cannibalization and search.agent-queries. Review the returned rows, then shorten the period or increase maxRows. Those samples do not create findings. The action list and month plan withhold recommendations derived from an incomplete query mix even if the landing page has a high conversion rate. A loss on a matched page can still appear. With an incomplete query mix, the refresh queue ranks only matched losses and leaves both query-derived components empty. Complete reads can still exclude anonymized queries.

## Can the same query change groups when clicks change?

I replayed two fictional days with a query using a search operator. It had 100 impressions each day. Clicks fell from ten to zero. Its wording scored three points. Adding the first day's clicks subtracted two points, moving the diagnostic label from agent-like to uncertain. Using that label to compare clicks could hide the decline.

```sh
gwg-seo reports run search.agent-queries --params '{"site":"sc-domain:example.com","startDate":"2026-11-06","endDate":"2026-11-06"}' --format json
gwg-seo reports run search.overview --params '{"site":"sc-domain:example.com","startDate":"2026-11-07","endDate":"2026-11-07","audience":"agent"}' --format json
```

I checked wordingOnly alongside the diagnostic score. The default wording-only filter kept the example in the same group on both days and showed the ten-click loss. A second query with five clicks each day stayed in the other group. The filter is consistent across windows, dimensions, the action list and the month plan. Query strings can still enter or leave the returned sample.

- The default all keeps all reported rows. The human option keeps human-like and uncertain wording. The agent option keeps only wording that reaches the default agent threshold. None identifies a visitor.
- The diagnostic can use custom thresholds. Its wordingOnly.changedByClickSignals count uses default thresholds on both sides to isolate the effect of adding clicks.
- Check audienceFilter.byRead for the specific window and dimensions. Do not add overlapping reads. Regrouping by date or page requires query text and omits anonymous searches. When those inputs are incomplete, grouped totals are withheld.
- Compare earlier saved snapshots only with matching audience rules, search surface and thresholds. Rebuild a baseline if a snapshot predates the wording-only filter.
- In a branded split, the native classification and a brand-term fallback use different units. Check totalsBasis. A clipped query-pair fallback cannot support a change estimate.

## How do I check a query export offline?

I replayed this fictional CSV in the browser and the local package. The first term had an operator that scored three points from wording alone. Ten clicks on 100 impressions lowered the score to one. That moved it into the uncertain group. The repeated row counted once, leaving 200 impressions and 15 clicks.

```csv
Query,Clicks,Impressions
site:kiln.example glazes,10,100
kiln,5,100
site:kiln.example glazes,10,100
```

Save the example as `queries.csv`. Run this locally in a project with the package installed. The command keeps private search text out of command history.

```sh
node --input-type=module -e 'import {readFileSync} from "node:fs"; console.log(JSON.stringify({sourceCsv:readFileSync("queries.csv","utf8"),limit:1}))' | npx --no-install gwg-seo reports run search.agent-queries --params-stdin --format json
```

The first result points to source record 1. With a display limit of one, the second result is available at `offset: 1`. Keep the source unchanged until `nextOffset` is null. Use the original overall counts once across all slices. A display limit does not change the classifier.

| Input change | What I checked |
| --- | --- |
| Both click counts known | Wording alone put 50% of supplied impressions in the agent-like group. The diagnostic with click signals put 0% there. |
| First query’s clicks blank on both copies | All rows reverted to wording alone. The missing count stayed unknown. |
| Both copies show zero clicks | The score stayed at three. I kept the measured zero and the click-aware basis. |
| Same query against two different page URLs | I added the pairs for that query. A missing page metric left the query total unknown. |
| Repeated key with conflicting measurements | I checked the export dates and removed the unintended breakdown before trying again. |

Use a single period and property. Supply `Query`, `Top queries` or `Keyword`. An optional `Page` column requires full URLs. Estimated `Volume` belongs in a query-only list. Leave missing counts blank. Keep exact case, including uppercase search operators. Split exports above 10,000 records or two million characters without separating pages of the same query. Inspect original exports for clipped terms. The tool rejects queries over 4,096 characters and trailing ellipses.

The Node helper `analyzeQueryFile(sourceCsv)` returns all diagnostic rows. Use `includeQueries: true` only in a private environment to include source text. Local MCP uses the same report parameters. A calling agent may still receive a file you paste. Keep sensitive input on your own device. The file diagnostic uses no Google account. Independent scoring uses the separate `review.sourceCsv` mode below. Live data needs an authorized property and dates. Live JSON can contain the existing query previews. In a live CSV the first column identifies the first usable source record instead of a classifier rule. The rules remain in JSON as `signalCatalog`.

## How did two reviewers score the same searches?

I tested the scoring rules with a fictional kiln shop. A customer might search for `site:kiln.example glazes` to find a specific guide. The operator scored three points, enough for the agent-like group. Two fictional reviewers called it human-like. That disagreement between the model and the reviewers mattered because excluding those searches could hide demand for the guide.

### Build a private review sheet

Choose one property, search surface, language and date range. Record how you selected the queries and any export caps. If you want to measure agreement across the whole export, draw the sample before inspecting the classifier output. Preserve that sample for both reviews. A top-click subset answers a narrower question. Remove names, emails and other sensitive text locally before sharing anything. The sheet hides metrics and model predictions. It still contains the query itself.

Save your CSV or TSV as queries.csv. Use a query or Top queries column and at most 10,000 data rows. Keep each record on one line. Each input has a two million character limit. Keep CLI JSON under 10 MB and the prepared report under 2 MB. Split large exports into smaller, disjoint batches. Aggregate the matrix counts across them before computing rates.

From a project with this build installed, run the following in a new private directory containing queries.csv.

```sh
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs'
import { prepareQueryReview } from '@getwickedgrowth/seo'
const sheet = prepareQueryReview(readFileSync('queries.csv', 'utf8'))
writeFileSync('blind.csv', sheet.csv, {flag:'wx', mode:0o600})
console.log(sheet.unique, 'distinct queries from', sheet.records, 'records')
JS
```

Give separate copies of blind.csv to two authorized reviewers. Ask each to label the phrasing before seeing the other's work. Use agent for a request that reads like a task delegated to an assistant, human for an ordinary search phrase, and uncertain when either reading fits. Leave unreviewed labels empty. Keep the text column intact, including the protective `Text: ` prefix. The tool matches exact trimmed queries, preserving case and punctuation. It folds duplicates into the first source record. Reordering the sheet has no effect. Identical answers cannot prove two people worked independently.

### Score both copies

Save the completed sheets as first.csv and second.csv. The CLI reads one JSON object on standard input. Keep private files off shared chat services.

```sh
node --input-type=module <<'JS' | npx --no-install gwg-seo reports run search.agent-queries --params-stdin --format json
import { readFileSync } from 'node:fs'
const csv = name => readFileSync(name + '.csv','utf8')
console.log(JSON.stringify({review:{sourceCsv:csv('queries'),firstCsv:csv('first'),secondCsv:csv('second')}}))
JS
```

The local MCP tool seo_run accepts the same params. To prepare a private sheet through the CLI or local MCP, supply review with sourceCsv and prepare set to true, then read data.csv in the full JSON output. That mode deliberately returns raw query text. Avoid saving it to shared snapshots. For scoring, use all three strings and omit prepare. Leave site, thresholds and date flags out of both offline calls. Node's scoreQueryReview(sourceCsv, firstCsv, secondCsv) returns all scored records. The report returns the first 50 by default and accepts a limit up to 500. The limit affects only displayed rows.

### Read the denominators

In the seven-query browser sample, one record lacked a label, one included an uncertain review and one had two conflicting decisions. These exclusions apply in that order. Four matches among five decisive pairs gave 80% agreement. Only four of seven queries contributed to the scores, so coverage was 57.1%.

| Agreed wording | Predicted agent | Predicted human | Predicted uncertain |
| --- | ---: | ---: | ---: |
| Agent-like | 1 | 0 | 1 |
| Human-like | 1 | 1 | 0 |

The classifier missed one agreed request by abstaining. It also called the operator query agent-like. Agent precision and recall both came to one half. F1 divides twice the correct calls by twice the correct calls plus false positives and misses. Agent F1 was 50% and human F1 was 66.7%. A zero denominator yields null. No agreed labels means no usable score.

Inspect the original record numbers before filtering reports. If a high-value query fell into the other group, keep it in your business analysis and check the unfiltered page trend. The score describes this sample's wording. Searcher identity, crawler fetches, citations and conversions require separate evidence.
