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

Scheduled delivery requires a configured webhook and a separate `scheduledNotifications` opt-in. The destination must still match when the report prepares its notification. Issue webhooks cover recorded new errors and regressions. A daily run with no issue alerts does not send a heartbeat. Monitor the local job status as well. Weekly notifications include coverage and prior step statuses. Inspect delivery failures locally. A successful HTTP response establishes delivery only.

Logs use counts, known source statuses, issue identifiers and recovery instructions. They omit raw provider messages and report summaries. The local result includes the project name and alert file path. Authorized webhooks can include project and issue identifiers, public page paths, baseline totals and activity. The URL filter removes query strings, fragments and recognized private paths. It cannot recognize every sensitive slug. Review paths and recipients before enabling delivery. Keep the store private because the underlying ledger and alerts contain more detail.

## Reproduce the checks

Run `npm run build` followed by `node --test test/schedule-coverage.test.mjs test/outcomes.test.mjs` from the package checkout. The tests use temporary files, local fixtures and loopback HTTP. They do not install operating-system jobs or exercise live Google properties.

## Prompt to copy

> Use @getwickedgrowth/seo locally to preview the schedule for my saved project. Read the latest saved job result if I supply it. Explain which checks were complete, partial, unavailable, failed or skipped. Separate provider limits from method notes, flag pending checkpoints and tell me which inspection or date range to check next. Keep addresses, webhook credentials and customer data private. Ask before making requests, updating the ledger, sending notifications or installing any job.
