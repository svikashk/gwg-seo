# Did the scheduled check find no problems or miss the pages?

I tested the [fix and verification workflow](outcomes.md) with a temporary store, simulated Google replies and a local webhook receiver. The daily check started with a failed inspection for a pricing page. I recorded a shipment on November 3. A November 6 crawl showed a pass, which I verified on November 7. On November 9 the simulated provider returned a negative result from November 5. The ledger kept the verified status. A later reply from November 8 reproduced the problem and triggered one regression alert.

The dates describe a fixture. They show why the time Google last crawled a URL matters as much as the time a job ran. A passing inspection establishes reported index status. It cannot tell you which individual code change caused it.

## Preview before installing

Use the name of a saved project. This command previews the two job definitions without installing them.

```sh
gwg-seo schedule --project example
```

Check the local time, storage directory and log path. For daily monitoring, set a Search Console property and exact conversion or high-value pages on the project origin. A wildcard can guide ranking without identifying a specific page to inspect. Daily inspection deduplicates exact URLs from both lists, starting with conversion pages. It checks up to 200 URLs in batches of 100. A partial first batch leaves the rest pending. If the second batch fails, the first observations remain usable. Check the gap count and retry missing pages after resolving access or quota limits. Standalone index.inspect and ordinary sync requests still cover at most 100 pages.

The following commands actually run jobs. Use them only after approving the reads, local ledger updates and any enabled notifications. Weekly checks can contact the website, Google and an authorized webhook.

```sh
gwg-seo schedule run --project example --job daily
gwg-seo schedule run --project example --job weekly
```

## A passing inspection can still deserve a review

I simulated a daily run on 200 pages with two batches of 100. Five URLs lost
their passing verdict. Five others kept PASS while Google selected a different
canonical. I found five issue alerts and five separate reviews. A third run
with the same selections produced no repeat alerts. I used fictional
inspection responses, so the exercise measured local detection only.

Run this read-only command against a saved project after a daily check.

```sh
gwg-seo reports run issues.list --project example --params '{"canonicalReviews":true,"limit":500}' --format json
```

Match a review ID to its inspected URL, previousCrawl and currentCrawl.
The before and after labels identify the two selected destinations where
safe to display. For a change from /pricing to /plans, I would inspect
both pages and compare the declared canonicals, redirects, sitemap and
internal links with the launch plan. A planned consolidation may be
correct. Both verdicts passed. The review is separate from the issue
ledger and cannot count as a regression, a loss or a verified fix.

The daily job reuses the inspections already requested. It saves up to
200 exact targets for this project, origin and Search Console property.
A first dated selection sets a baseline. A newer passing observation with
a different selection creates a review. URL fragments are ignored. The
local comparison hashes full addresses, including query values. Display
labels omit the query, sensitive paths and long URLs. When hiddenDifference
is true, check Search Console to resolve identical labels. Never paste
private links into chat.

A missing canonical leaves the last selection intact. A missing response,
old crawl, future date or conflict at the same timestamp cannot prove a
change. A dated non-passing verdict ends the comparison. A later recovery
starts a fresh baseline. Check the daily summary for missing observations
and how many newer comparisons actually ran. Zero reviews without any
comparisons gives no evidence of stability.

To include a manual inspection in this history, preview the command and
confirm the reads and local changes first. An ordinary manual sync or
the weekly job leaves the daily comparison unchanged.

```sh
gwg-seo reports run issues.sync --project example --params '{"sources":["index.inspect"],"watchCanonicals":true,"notify":false}' --format json
```

Manual runs check up to 100 pages. Inspect data.canonicalWatch.reviews
and the coverage gaps. A manual run with this option advances the same
history and can consume a change before the next daily check. The read-only
list keeps up to 500 recent reviews, shows 200 by default and reports how
many older rows expired. Omit status when requesting this view. For
spreadsheet review use the list command with --format csv.

## Read a run

Start with the top-level `status`, then inspect `steps`. Each step lists its report, status, and a recovery instruction when coverage fell short. A completed report also includes counts of evidence gaps and method notes. For example, the URL Inspection quota note explains how the source works. A failed inspection limits what the report can claim.

| Observation | How I would act |
| --- | --- |
| A daily step says skipped or unavailable | Check the property, access, exact targets and inspection responses. An empty alert list alone cannot show that every page passed. |
| 99 usable inspections and one missing verdict | Review the 99 observations. Check the missing URL separately. A missing verdict cannot establish deindexing. |
| A weekly sync failed but progress returned | Treat activity as historical ledger entries. The weekly webhook withholds the open count and priority list. Check the failed source before assigning work. |
| An outcome checkpoint remains pending | Review its deployment evidence and date windows. A pending observation can still contain traffic data. Rerun the outcome check after the missing evidence arrives. |
| No ledger entries exist | The weekly webhook sends null activity, open and outcome counts. A first sync may still leave an empty ledger. Inspect source coverage before drawing conclusions. |
| A later audit has the same page count but no score change value | Compare the pages and scored checks. Equal counts can hide a different set of URLs. A failed follow-up also clears the previous current score. |

A score comparison requires a later audit, matching project and resolved start URLs, the same page limit, matching sampled URLs and the same scored checks and weights. Failed, truncated or non-200 sample pages withhold the change. Earlier profiles without this evidence need a fresh baseline. A comparable change still measures a sample. It cannot establish a sitewide regression.

## Alerts and privacy

Scheduled delivery requires a configured webhook and a separate `scheduledNotifications` opt-in. The destination must still match when the report prepares its notification. Issue webhooks cover recorded new errors and regressions. When enabled, a change in canonical selection can trigger a webhook with an empty alerts array. Its separate canonicalReviews array contains only review IDs and a code. A daily run with neither reviews nor alerts sends no heartbeat. Monitor the local job status as well. Weekly notifications include coverage and prior step statuses. Inspect delivery failures locally. A successful HTTP response establishes delivery only.

Logs use counts, known source statuses, issue identifiers and recovery instructions. They omit raw provider messages and report summaries. The local result includes the project name and alert file path. Authorized webhooks can include project and issue identifiers, public page paths, baseline totals and activity. The URL filter removes query strings, fragments and recognized private paths. It cannot recognize every sensitive slug. Review paths and recipients before enabling delivery. Keep the store private because the underlying ledger and alerts contain more detail.

## Reproduce the checks

Run `npm run build` followed by `node --test test/canonical-daily.test.mjs test/schedule-coverage.test.mjs test/outcomes.test.mjs` from the package checkout. The tests use temporary files, local fixtures and loopback HTTP. They do not install operating-system jobs or exercise live Google properties.

## Prompt to copy

> Use @getwickedgrowth/seo locally to preview the schedule for my saved project. Read the latest saved job result if I supply it. Explain which checks were complete, partial, unavailable, failed or skipped. Separate provider limits from method notes, flag pending checkpoints and tell me which inspection or date range to check next. Use issues.list with canonicalReviews true to match review IDs. Check both crawl dates before treating a selection as changed. Keep addresses, webhook credentials and customer data private. Ask before making requests, updating the ledger, sending notifications or installing any job.

## When settings change during a job

If a weekly step fails with a project change, stop and run
`gwg-seo project status example` locally. Check who changed the weekly
event or its separate organic permission. Review the issue history before
scheduling another attempt. An earlier issue may already have been saved.

I withdrew approval while a simulated 90-day follow-up was reading the
first before-and-after pair. Both requests could already be underway.
The runner discarded their results, skipped subsequent windows and withheld
the remaining weekly summary. Standalone outcome and progress calls report
`PROJECT_CHANGED`. A job records the affected step as failed, skips later steps
and includes a local recovery instruction. A notification already delivered
by a previous step cannot be recalled.

A completed deployment check can still have an unknown conversion result.
I denied the simulated GA4 request and saw one completed checkpoint alongside
one unknown organic comparison pending retry. The next authorized run recovered
the count. A missing page, suppression or a capped response can need manual
review. Pending retries are a subset of unknown comparisons. Never sum those
two counts. Job logs describe coverage and omit the event name, page path and
actual totals. Open the private project for the detailed review.
