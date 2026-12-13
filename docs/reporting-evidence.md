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
