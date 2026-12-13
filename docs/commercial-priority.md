# Which organic growth task should I work on today?

Start with the decision. If sales needs more conversations, count completed demo requests. If people submit twice, the event count will exceed the number of leads. Choose qualified contacts if the CRM tracks those leads reliably. When sales cycles are long, look at qualified open pipeline and flag immature cohorts. A signed deal measures credited value. Cash collection and incremental return require separate evidence.

## Choose a measure

With a local project and an issue ledger from `issues.sync`, run the following command in a terminal.

```sh
gwg-seo project today example --format markdown
```

The first choice keeps the original ranking. Without a terminal or actionable work, the command skips the menu. It never reads a CRM automatically.

**GA4.** With authorized Analytics access, choose 2 to set up a missing event on a configured property, or run `gwg-seo project conversions example` separately. See [when evidence can change the ranking](priority-scope.md). Confirm the property, inspect the event list and pick the exact event that fires on success. Complete a test submission in an approved test environment. Check that validation failures, refreshes and duplicate clicks do not record another success. Confirm the local selection. In the daily menu, choose 2 only after confirming this property measures a single origin. The tool asks permission to read a 28-day report and save a local snapshot. The breakdown includes landing paths and session sources across channels. Only Organic Search rows contribute to priority.

**HubSpot or Salesforce.** Choose the cohort and lifecycle stage with the sales team. Check that the first landing page, original source, stage and deal associations are populated. For Salesforce, verify the field mappings and opportunity contact roles using [CRM setup](crm.md). With authorized access run the organic pipeline report for the same 28 days as the ledger. The CLI prints the saved ID on stderr. Choose 3, 4 or 5 and paste that ID. The menu uses the existing aggregate. It makes no CRM writes.

```sh
# Example for an authorized HubSpot cohort. Replace both dates before running.
gwg-seo reports run crm.organic-pipeline --start-date 2026-11-13 --end-date 2026-12-10 --params '{"provider":"hubspot","organicOnly":true,"qualifiedStage":"sql"}' --save
gwg-seo project today example --format markdown
```

Choose one measure per comparison. A contact can have more than one associated opportunity. Never add the counts or amounts across funnel stages. The CRM window selects contacts by creation date. Stage and deal state reflect the observation time. Check the snapshot timestamp and sales lag before prioritizing newer cohorts.

## Match industry and stage

Say you sell to software companies and only want leads that sales accepted. Check which field actually contains the industry. Is the contact field populated, or does that value exist only on a company record? Confirm the exact stored value and the minimum stage with the sales team. The text under `idealCustomers` describes your audience and never creates a filter.

1. Choose 6 in `gwg-seo project today example`. Supply one or more industry values and a minimum stage. Review the list and site before saving. Press Enter at the snapshot prompt to stop here. Saving the rule persists even if you skip the comparison.
2. Use an approved local export or an authorized HubSpot read. For the example below replace the dates with the dates the menu printed. Use 28 days ending three to seven days ago and match the traffic window exactly. Only run a live read after approval. The CLI writes an aggregate snapshot locally.
3. Choose 6 again and paste the saved snapshot ID. Confirm its scope. To skip, press Enter. Inspect the change in rank and the count of excluded tasks under `commercial.excluded.fit`.

```sh
gwg-seo reports run crm.organic-pipeline --params '{"provider":"hubspot","customerFitProject":"example","organicOnly":true,"startDate":"2026-11-13","endDate":"2026-12-10"}' --save
gwg-seo reports run issues.next --project example --params '{"commercial":{"metric":"qualified-icp","snapshot":"snapshot-1797123456789-abcd1234"}}'
```

Replace the sample ID in the second command. This reads a saved comparison directly without a menu. If the rule changed, capture a fresh cohort before comparing. Leave assistant referrals in their own report. They cannot stand in for organic search.

I tested five fictional contacts with Software and a minimum stage of SQL. Pricing had one opportunity and one customer in Software, so it counted two. The guide had a Software lead and a Retail SQL, so it counted zero. The demo page had an SQL with a missing industry, so it kept its original position. Pricing moved ahead of the guide. Reordering requires at least two measured pages and one positive observation. A missing deal amount alone cannot establish or disprove contact fit.

Reproduce after building with `node --test test/fit-setup.test.mjs test/fit-priority.test.mjs test/crm-fit-counts.test.mjs test/crm-compare-scope.test.mjs`. These tests use synthetic records and simulated responses.

## Review pipeline on declining pages

Choose **7** if the question is which entry pages deserve investigation because both clicks and average position got worse. Choose **4** if the question is where qualified open deals entered, regardless of what changed in search. These measures can point to different pages.

Start with a local project and a synced issue ledger. Check the 28-day traffic dates in the menu. Select the same dates in the CRM report and the 28 days immediately before them in Search Console. Verify the same property, device filters, search type and URL grouping. For a local export, supply both `pages` and `previousPages` and mark a partial export with `incompleteSearch`. See [how to interpret the page comparisons](crm.md#check-the-declining-pages-before-adding-amounts).

Only run the first command after approval to read both accounts. Replace the example property and dates. A saved offline report with the same fields works too.

```sh
gwg-seo reports run crm.organic-pipeline --params '{"provider":"hubspot","organicOnly":true,"site":"https://store.example/","startDate":"2026-11-13","endDate":"2026-12-10","compareRankings":true,"currency":"USD","qualifiedStage":"sql","attribution":"first-contact"}' --save
gwg-seo project today example
```

Choose 7 and paste the local snapshot ID. Review the two windows and the credit rule. You can run the same comparison through Node or local MCP by setting `commercial.metric` to `declining-pipeline` and `commercial.snapshot` to that ID in `issues.next`. No provider is queried during ranking.

I ran this example with a fictional shop. Each page had 1,250 impressions in the current window. Pricing received credit for one shared opportunity under the first-contact rule.

| Page | Earlier to current clicks | Earlier to current position | Credited open pipeline | Decision |
| --- | --- | --- | --- | --- |
| /guide | 150 to 120 | 5 to 4 | USD 40,000 | Zero for this measure. Check demand and click-through rate. |
| /pricing | 150 to 100 | 3 to 7 | USD 12,000 | Review query mix, competing results and recent edits first. |
| /demo | Missing to 110 | Missing to 8 | USD 50,000 | Hold its rank and recover the earlier row. |

Two pricing issues shared USD 12,000. I added only their `countOnce` values. The full list counted USD 12,000 once. That amount describes credited open opportunities associated with the page. The comparison cannot predict which deals will close or measure a loss caused by the decline.

A mismatched date, click count or impression count holds the affected issue in place. Check `commercial.excluded.exposure`. The engine recomputes the page decisions and aggregate from the saved rows before weighting. A truncated landing table, unresolved deal total, inconsistent report or globally incomplete search period preserves the original order. Do not combine this measure with the same pipeline from option 4.

Reproduce with `node --test test/exposure-priority.test.mjs test/crm-exposure.test.mjs test/crm-exposure-reconcile.test.mjs` after building.

## Reuse an aggregate from CLI, Node or local MCP

For GA4, [check the choice at capture](priority-scope.md#why-the-same-name-can-describe-an-earlier-choice). An unbound, older or superseded breakdown remains readable. A fresh full report from the current project is required for the organic event adjustment.

The optional `commercial` object on `issues.next` reads a single local snapshot. The report itself never contacts a provider. Replace the sample ID, project and origin. An authorized GA4 preview can be saved with `gwg-seo reports run analytics.conversions --project example --save` after event selection.

```sh
gwg-seo reports run issues.next --project example --params '{"commercial":{"snapshot":"snapshot-1797123456789-abcd1234","metric":"organic-events","singleOrigin":"https://example.com"}}'
```

```js
import { runReport } from '@getwickedgrowth/seo'

const report = await runReport('issues.next', {
  project: 'example',
  commercial: {
    snapshot: 'snapshot-1797123456789-abcd1234',
    metric: 'qualified-open-pipeline'
  }
})
console.log(report.data.summary)
```

In local MCP, call `seo_describe` for `issues.next` and pass the same inputs to `seo_run`. Use the local server with access to the right project store. Hosted public tools cannot see your machine's private issue ledger. Other metric values include `qualified-contacts`, `qualified-icp` and `won-revenue`. The latter uses closed-won value for all attributed contacts in scope. Select the minimum qualification stage for contact or open pipeline measures.

## Check the result

1. The snapshot must cover 28 days ending three to seven days ago. Match the date labels of each issue's attached Search Console window. Time zones and channel definitions differ between systems. These are landing-page comparisons, never joins between individual visitors and queries.
2. Use only a single URL on the project origin per issue. Skip URLs with parameters or fragments. GA4 uses exact landing paths and requires the confirmed property and event. CRM uses the recorded host and the report's path convention, which removes trailing slashes and query strings. Avoid this comparison if query parameters identify different products. Missing pages keep their original positions.
3. Require at least two distinct comparable pages and a positive observation. Multiply each comparable base score by one plus the observed value divided by the largest matched value. This gives weights between 1 and 2. Sort within matched positions only. Ties preserve the original order. `commercial.applied` records whether weighting ran. Compare `commercialEvidence.baseRank` with `rank` to see whether anything moved.
4. Inspect `commercial.reason` if no weighting ran. A capped, grouped, thresholded or sampled Analytics report, unknown channels or an unavailable organic landing path can block the comparison. Incomplete contact coverage, unknown first landings, missing qualification evidence or incomplete monetary amounts can block the relevant CRM measure. Check the original report before expanding scope. Never replace an absent observation with zero.

## When two fixes share a page

In a fictional store I compared a guide title with two pricing page repairs. Ten demo requests landed on pricing and one landed on the guide. The two pricing tasks used the same ten observations. Adding the three rows would have turned eleven requests into twenty-one.

| Task | Base | Page events | Weight | Weighted score | countOnce in ranked order |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fix the pricing canonical | 30 | 10 | 2 | 60 | 10 |
| Restore the French return link | 25 | 10 | 2 | 50 | blank |
| Rewrite the guide title | 40 | 1 | 1.1 | 44 | 1 |

I used the following local calculation for the example. Pass rows in base order. Use one site, period and measure. Supply a single consistent value per path. To compare amounts in one currency, pass `true` as the second argument. Amounts allow up to two decimal places. The function accepts prepared rows. Use `issues.next` to verify snapshot scope and coverage.

```js
import { comparePagePriorities } from '@getwickedgrowth/seo'
const result = comparePagePriorities([
  { id: 'title', score: 40, landingPath: '/guide', observed: 1 },
  { id: 'canonical', score: 30, landingPath: '/pricing', observed: 10 },
  { id: 'return', score: 25, landingPath: '/pricing', observed: 10 }
])
console.log(result.uniqueObserved, result.sharedPages) // 11 1
```

In the report, `commercial.uniqueObserved` counts every matched page once across all actionable issues, including rows outside the displayed shortlist. `commercial.sharedPages` counts pages with several matched issues. A missing total is null. A measured zero remains zero. Sum `countOnce` for a complete ranked prefix in CSV. A later row on that page leaves the field blank. If you filter or combine files, regroup by snapshot, metric and landing path first. Never sum repeated `observed` values, click scenarios or scores. The first row has no special claim to the conversions.

Two contacts can also share one deal. In the CRM fixture, last-contact credit put one USD 8,000 opportunity on pricing. Both tasks used that amount for context. The matched total stayed USD 8,000. The tool asks you to confirm the cohort even when one page is the only match and the order cannot change.

Run `node --test test/shared-priority.test.mjs test/priority-exports.test.mjs test/overlap-learning.test.mjs` in a built checkout to replay these checks with local data.

## Does the first choice depend on the bonus?

I compared three rankings over the full actionable ledger, even when I asked for just the first task. I kept the base score, landing observations and unmatched positions fixed. The standard bonus multiplies the score by `1 + observed / maximum`. The half bonus uses `1 + 0.5 × observed / maximum`. Both sorts use scores rounded to four decimal places and preserve the original order at a tie.

In the fictional exercise, I changed the pricing count to three and kept the guide at one. The guide led at half bonus with 46.6667 points against 45. Pricing led at standard bonus with 60 against 53.3333. The choice depends on the size of the bonus. I would verify whether the three events represented distinct qualified requests before making an expensive change.

Check `commercial.decision` on `issues.next` or `decision` on `comparePagePriorities`. Compare `baseId`, `halfId` and `selectedId`. The field `moved` counts tasks that changed positions between the base and standard rankings. A task outside the shortlist can lead at half bonus. Increase `alternates` up to ten, or look up its ID in the ledger. Inspect `halfRank` and `halfScore` in the CSV or on the issue row.

| Status | Interpretation |
| --- | --- |
| `changed-first` | The standard bonus changed the first task. Check `sensitive` to see whether reducing the bonus also changed the winner. |
| `same-first` | The original leader kept first place under the standard rule. Other positions may have changed. |
| `first-unmatched` | The first task lacked comparable evidence. Its position stayed fixed. Sensitivity is unknown even if two other pages changed places. |
| `no-comparison` | No bonus ran. The half-bonus results and sensitivity are null. Inspect the reason and missing inputs. |

A false sensitivity result covers one alternative weighting. It cannot establish optimality or incremental revenue. Use the selected business measure consistently.

Run `node scripts/benchmark/decision-loop.mjs` in a built checkout. The seven offline cases include 300 paid events excluded from the organic comparison, conflicting open and closed values, a missing deal and a missing landing. Each case checks the same decision with and without visible alternates. The exercise uses fictional inputs and verifies that the original ranking survives unchanged.

## Worked examples using fictional data

**Demo requests.** A guide scored 40 and recorded one event. A pricing page scored 30 and recorded ten. Their weights were 1.1 and 2, producing 44 and 60. The pricing page moved up. A page in second place with no comparable record stayed second. A hundred paid events on the guide had no effect. The event counts could include repeat submissions.

**Qualified deals.** Two organic contacts shared one USD 8,000 opportunity. Assigning first-contact credit to the guide can give it a different priority than assigning last-contact credit to pricing. Keep the attribution model fixed between reviews. Verify the role and the landing evidence before moving the task. The entire USD 8,000 is associated context. The recommendation makes no prediction of revenue gained or lost.

**Missing evidence.** A multi-domain property combined two sites with the path /demo. Decline the single-origin confirmation. Keep the base ranking and obtain a scoped report. A different event, wrong dates or missing CRM permissions also give no grounds to invent a business value.

## Prompt to copy

> Use @getwickedgrowth/seo locally. Ask which completed action matters today. Show me the existing issues.next ranking first. If I choose GA4, confirm the exact saved event and single origin. If I choose CRM, ask for the organic cohort, qualification stage, attribution method and currency. Ask before any provider read or local save. Use one approved snapshot and show dates, coverage and the base versus weighted ranks. Compare commercial.decision at half and standard bonus. Identify missing scope and any change of leader. Count a shared landing page once. Compare commercial.uniqueObserved with the displayed countOnce cells and call out excludedOverlap. Explain one concrete change and how to verify it. Keep unmatched pages in place. Do not claim the change will cause sales or deploy anything.
