# What should I fix today?

If the goal is qualified leads from a specific market, [set the exact industry values and stage](commercial-priority.md#match-industry-and-stage) before comparing priorities. I tested a page with an unresolved industry and kept its position unchanged. That comparison helps choose a task. It does not measure the effect of shipping it.

I ran a local store, a four-page HTTP site and a simulated Search Console property through the same reporting functions the scheduler calls. I gave the pricing page a higher value than the guide. The pricing page had 100 clicks and 2,000 impressions in its 28-day window. The simulated index inspection reported an issue. The recommendation named that page, explained the score and showed which observation to recheck.

I also removed the guide from a follow-up crawl by reducing the sample to one page. The earlier description issue stayed pending. When I restored the larger sample, the tracker saw the fixed guide and verified the check.

Those are local test results. The Google responses were fixtures. I did not connect a live property, install an operating-system job, deploy a site or send a real webhook.

## 01 / Set the business context

Replace the example URL and property with your own. Omit `--site` for a public web audit without Google access.

```sh
gwg-seo project add example --url https://www.example.com/ --site sc-domain:example.com
gwg-seo reports run project.profile --project example --params '{"action":"set","goals":["Qualified demo requests"],"idealCustomers":["Revenue operations directors"],"offerings":[{"name":"Pipeline reporting","priority":50,"pages":["/product/*"]}],"conversionPages":[{"match":"/pricing","label":"Pricing","value":400}],"highValuePages":[{"match":"/demo","value":200}],"competitors":["rival.example"],"brandTerms":["Example"]}'
gwg-seo reports run project.baseline --project example
```

Use one unit for all the values. A relative priority of 400 for pricing and 200 for a demo tells the ranker how you compare the two pages. The values do not establish revenue or conversion probability. Enter a dated update in `updateDates` only when you know it applies. A date inside a measurement window adds a caveat.

The profile merges the fields you supply. Arrays replace the corresponding arrays. Pass an empty array to clear a field. Exact paths and full URLs on the project origin qualify for index monitoring. A wildcard such as `/product/*` affects ranking only. The default inspection set holds the first 100 distinct eligible URLs.

The baseline defaults to 28 days ending three days ago. The tracker checks daily coverage before accepting site totals. A missing search baseline can fall back to an audit score. Read `data.baseline.search` and `data.baseline.audit` to see which evidence was captured. Use a fresh baseline when the property changes. Progress requires exactly one row per requested date. When the current period overlaps or precedes the baseline, you can inspect both totals but percentage changes stay blank. Audit comparisons need a later sync with the same project URL, resolved start URL and page limit. Capture a fresh baseline if an older record lacks these settings. Check the sampled pages before attributing a score change to a fix.

**Copy this prompt**

> Use @getwickedgrowth/seo to inspect project.profile for my saved project. Ask for missing buyer, offering and conversion-page priorities in one unit. Show me the proposed profile before saving it. Run project.baseline with authorized data. Give me the window, coverage and conversion pages. Leave missing measurements unknown and keep notifications off.

## 02 / Find one change worth making

```sh
gwg-seo reports run issues.sync --project example
gwg-seo reports run issues.list --project example --params '{"status":["open","accepted","regressed"]}'
gwg-seo reports run issues.next --project example --format markdown
```

Sync runs a small `site.seo-audit`. With a Search Console property it also runs `reporting.action-list` and, when exact pages are configured, `index.inspect`. Supply `sources` to restrict the run. Pass `snapshots` to add findings from other saved reports. Historical snapshots can introduce new issues only. They cannot verify or reopen an existing issue.

An issue ID combines the source, finding code and reported URL. Some audit findings cover a sample of pages under one ID. Read the affected URLs and the evidence before assigning a sitewide task. Page checks can list more affected addresses in `checks[].affectedUrls` than the short observation shows. Sync uses the structured list where available. An older snapshot may only have examples, so check the saved scope before relying on it.

I ran two fictional pages through the crawler using in-memory responses. The first audit saw a missing description on `/guide,one`. I changed the homepage links so the second crawl reached only `/guide-two`, which had the same problem. The ledger kept both URLs. When I supplied a good description for the second guide, the issue stayed open. A later crawl reached both guides with complete descriptions and the issue moved to `resolved-observed`.

Open and accepted issues retain earlier affected URLs as later warnings arrive. Once you record a shipment, its URL list stays fixed for outcome comparisons. If the same check warns on a different page, inspect `issues.sync` output under `data.outsideShipment`. Each row lists the related issue ID, check code and additional URLs. A warning on a different URL alone cannot establish a regression or a failed deployment. Review those pages separately before deciding whether the same change applies. The report groups the check under one issue ID and does not create a second ticket for those additional URLs.

### How a page gets to the top

Run `gwg-seo project today example` to choose the base ranking, a confirmed GA4 event or a saved organic CRM measure. See [daily commercial priorities](commercial-priority.md) for the exact matching rules and worked examples. The weekly schedule keeps the base ranking.

`issues.next` returns one recommendation and two alternatives by default. Set `alternates` between 0 and 10. Each entry includes the evidence, change, verification step, effort, score, confidence weight and explanation.

The priority score is impact times confidence divided by effort. Impact starts with clicks plus one percent of impressions plus one. Family, page value, severity and historical outcomes multiply that starting number. Higher profile values receive a larger multiplier, up to three. An error multiplies impact by 1.5. Effort is a fixed weight from one to five. The family weights, confidence values and illustrative click ranges are assumptions. Read the returned formula before using them. They are neither estimated revenue nor probabilities of success.

In the fixture, 100 clicks and 2,000 impressions yielded a starting number of 121. The index-status factor was 0.55. With a maximum-value page, error severity and no prior outcomes, impact was 299.48 after rounding. At 0.9 confidence and effort two, the score was 134.77. A lower score can still merit immediate attention if your rankings depend on business constraints the profile does not capture.

| Observation | Next step |
| --- | --- |
| A high-value page has an index warning | Check the last Google crawl and the live response. Confirm whether the page should be indexed. |
| A title opportunity disappears from the ranked list | Inspect the original query and page. The action list has a cutoff and cannot verify deployment. |
| A crawl drops a page where you changed the description | Raise `maxPages` up to 50, check internal links and inspect the original page. |
| Search Console omits an affected URL | Inspect the property, canonical, time window and row cap. The ranking uses fallback weights where traffic is missing. |
| Multiple causes remain plausible | Record one scoped change and the supporting evidence. Note other deployments before interpreting the next window. |

**Copy this prompt**

> Use @getwickedgrowth/seo to run issues.sync, issues.list and issues.next for my project. Pick one action and explain why it beats the next two. Quote the issue ID, URLs, measurement dates, business priority, measured traffic, confidence assumptions and evidence. Treat click scenarios as hypothetical. Flag omitted data. Show a verification plan before making edits. Leave paid providers, webhooks and production untouched.

### When a measurement should stay out of the ranking

I tested four recorded changes on one fictional page. The search series improved after deployment. The weekly report kept eight dated checkpoints for the four issues at days 7 and 28. I could not isolate any one change, so the ranker used zero wins from those measurements. A different page with a separate deployment can still contribute evidence.

Both `issues.next` and `reporting.progress` expose `learning.eligible`, `excludedOverlap`, `excludedScope` and `excludedUpdate`. The ranker checks the most recent usable search observation per verified issue. If the affected URLs changed or another logged deployment touched a measured path between the beginning of the earlier window and the end of the later one, it withholds that outcome. This includes deployment day, earlier shipments of the same issue and dismissed work. The overlap check groups path aliases conservatively on the same origin. It leaves exact Search Console measurements intact.

A listed search update can also exclude a window, even when recorded after the measurement. When using a seasonal adjustment the check includes the comparison 364 days earlier. A disputed window stays out of the calculation even if a shorter checkpoint was clean. The ledger cannot detect an unrecorded edit. Review the release history before treating an association as evidence for the next decision.

### Track one saved canonical path or language pair

Start with a completed local `site.crawl-large`. Replace the crawl ID with its actual value. Choose the relevant batch below. Each `--save` writes a local report and prints a snapshot ID to standard error.

```sh
gwg-seo reports run site.hreflang --params '{"crawlId":"REPLACE_WITH_LARGE_ID","returnStatus":"missing","problemsOnly":true}' --save
gwg-seo reports run site.canonicals --params '{"crawlId":"REPLACE_WITH_LARGE_ID","problemsOnly":true}' --save
gwg-seo reports run issues.list --project example
```

Check the project, origin and affected URLs. Replace `snapshot-example` with a returned ID. Only run the sync after approving a local write. The empty source list skips fresh audit, index and traffic reads. Omit it for the normal checks. Leave notifications off. A mismatched snapshot is skipped as a unit. Each import covers only the saved rows. Follow `nextOffset` with the original filters for another batch.

```sh
gwg-seo reports run issues.sync --project example --params '{"sources":[],"snapshots":["snapshot-example"]}'
```

Keep the issue ID, channel, source, language and destination together. A French sitemap repair can leave the HTML broken. A canonical check follows the original source to its declared destination. Record shipment only after the approved fix reaches that site.

After the UTC checkpoint day ends, start another crawl from the exact start URL. Wait for completion. From day 10, preview the seven-day check with its new ID. Add `ids` to limit the review to specific shipments. This example disables GA4. Configured Search Console and other shipped checks may still use the network.

```sh
gwg-seo reports run issues.outcomes --project example --params '{"verificationCrawlId":"REPLACE_WITH_LARGE_ID","record":false,"outcomeGoal":null}'
```

The weekly job looks for the newest matching completed crawl. Neither path starts a large crawl. Inspect the capture date before allowing a recorded run. A removed alternate, incomplete path or early capture leaves the issue pending. A later capture can cover several elapsed windows. It only shows the state at capture time. It cannot prove when the fix went live, which canonical Google chose or whether sales changed.

Run `GWG_SEO_TELEMETRY=0 node scripts/benchmark/technical-loop.mjs` in a built checkout. The five fictional pages simulate two canonical loop members and two language returns. Day 59 catches the loop again and a missing French return. The Canadian French declaration disappeared, so its day 56 check waits. The day 92 capture supplies evidence for that retry and day 90 together. The resulting 16 checkpoints include repeated observations.

## 03 / Record decisions and deployment

Substitute an ID returned by `issues.list`. Accepting work records an intention. Shipping records what actually happened. Neither action deploys code.

```sh
gwg-seo reports run issues.update --project example --params '{"id":"abc123def456","action":"accept","reason":"Pricing is the highest priority conversion page."}'
gwg-seo reports run issues.update --project example --params '{"id":"abc123def456","action":"ship","date":"2026-11-01","note":"Removed the unintended noindex after reviewing the deployed page."}'
```

Use an actual deployment date in YYYY-MM-DD form. Include a public or access-controlled commit URL if helpful. Do not include credentials. To suppress an intentional exception, use `action: "dismiss"` with a reason. Use `action: "reopen"` before shipping a dismissed issue. A new shipment archives earlier checkpoints in `previousShipments`.

A passing sample with residual exceptions cannot verify a fix. The aggregate audit can award full points when nine of ten pages pass. Verification requires the same start URL, an observed check with no remaining exceptions and HTTP 200 for every tracked URL. The audit can change its other sampled URLs as long as it still covers the original targets and returns a complete sample for review.

| What changed | Why the issue stays pending | What to check |
| --- | --- | --- |
| A sampled request failed or returned an unusable response | The result cannot establish a clean sample. | Compare attempted, returned and usable counts under `data.sample` in the audit. Inspect `data.failures` and rerun. |
| A page hit a parser limit | A truncated robots directive can hide a later noindex. | Read `pages[].truncated` and the full response. Check both long directives and excess meta tags. |
| A page lost every image or JSON-LD block | A different page can still earn a passing alt or schema grade. | Confirm the intended image or JSON-LD still appears on the affected page. If you deliberately removed it, record that decision. |
| A check shows `skip`, or an original URL fell outside the crawl | The tracker lacks a repeat observation. | Restore access and check the original URLs. Raise `maxPages` to at most 50. If the set cannot fit, verify it separately and document your decision. |

A failed or truncated sample can leave a checkpoint at `not-checked` with `retry: true`. A later usable run replaces the pending checkpoint. A fresh warning on a complete tracked page can still establish that the same problem persists. Redirect-chain findings identify final URLs, so check the original redirect separately. The tracker cannot certify that chain from the destination alone.

For index findings the tracker requires a usable inspection with a crawl date after the shipment day. A missing Search Console property keeps the checkpoint pending. Reconnect the matching property before rerunning. A fresh inspection verifies Google's reported index state. It cannot verify the source of a code change.

**Copy this prompt**

> Use @getwickedgrowth/seo issues.list to find the exact issue I describe. Read its history and check whether I dismissed it earlier. Ask for the decision and, if shipped, the real deployment date and evidence. Apply only that decision via issues.update. Give me the next checkpoint dates. Do not infer a shipment from its absence in another report.

## 04 / Measure the change

```sh
gwg-seo reports run issues.outcomes --project example --params '{"record":false}'
gwg-seo reports run issues.outcomes --project example
gwg-seo reports run reporting.progress --project example --format markdown
```

Previewing with `record: false` still performs read checks. The second command saves new checkpoints. Each before and after window has equal length and excludes deployment day. For the November 1 fixture, the three-day reporting lag produced this timeline.

| Day | Before window | After window | First eligible run |
| --- | --- | --- | --- |
| 7 | Oct 25 to Oct 31 | Nov 2 to Nov 8 | Nov 11, 2026 |
| 28 | Oct 4 to Oct 31 | Nov 2 to Nov 29 | Dec 2, 2026 |
| 56 | Sep 6 to Oct 31 | Nov 2 to Dec 27 | Dec 30, 2026 |
| 90 | Aug 3 to Oct 31 | Nov 2 to Jan 30 | Feb 2, 2027 |

At day 28 the simulated pricing page rose from 100 to 200 clicks. The measured relative change was 100%. In the year-earlier fixture traffic was flat, so the adjusted change remained 100 percentage points. When I omitted the after row, the checkpoint stayed pending with a search note. The next successful check replaced the pending checkpoint. Rerunning completed windows produced no duplicates.

Both windows need at least 100 impressions by default. If either has at least 20 clicks, the tracker uses clicks. Otherwise it uses impressions. A zero denominator yields insufficient evidence. A change of at least 15% in either direction triggers an improved or worse verdict. Override `minImpressions`, `minClicks` or `thresholdPct` when the default assumptions do not fit your property.

The seasonal comparison uses the same weekdays 364 days earlier. It subtracts last year's percentage change from this year's. Older windows can fall outside Search Console retention. Read the availability note before interpreting a comparison. A simultaneous Google update, pricing campaign or tracking change can explain part of the result. Traffic gains alone never verify deployment.

### What if similar pages gained more?

For a release you have confirmed, choose comparison pages before reading the results. Look for pages with comparable traffic, similar trends and the same buyer intent. Exclude pages that use the edited navigation or template. The register cannot see changes that nobody recorded. Omit the option when you cannot justify an unchanged group.

Use an issue ID from `issues.list`, the actual release date and URLs from the project's Search Console property. The command writes to the local issue ledger. Here the affected page was /plans/team. The URLs and date are fictional.

```sh
gwg-seo reports run issues.update --project example --params '{"id":"<issue-id>","action":"ship","date":"2026-11-05","controlUrls":["https://www.example.com/guides/compare","https://www.example.com/guides/costs"]}'
gwg-seo reports run issues.outcomes --project example --params '{"record":false,"outcomeGoal":null}'
```

Supply one to ten distinct absolute URLs on the project origin without credentials, query strings or fragments. Use the exact address including its final slash. Matching ignores trailing slashes and equivalent encodings only for overlap checks. The ledger keeps the selection with that shipment. Repeating the same dated entry cannot add or swap pages. A later shipment archives the original group and results. Choose the next group separately.

I used a fictional 28-day example to check the calculation. Each row had 2,000 impressions per period. I excluded release day and used October 8 to November 4 and November 6 to December 3.

| Page | Earlier clicks | Later clicks | Change |
| --- | ---: | ---: | ---: |
| Team plan | 100 | 120 | +20% |
| Comparison guide | 120 | 174 | +45% |
| Cost guide | 80 | 106 | +32.5% |
| Both guides | 200 | 280 | +40% |

The plan gained 20 clicks. The two guides rose 40% together. I subtracted 40 from 20 and got **−20 percentage points**. This describes how the plan performed against the guides. I would look for differences in the queries that grew before proposing another change.

Read `search.changePct` and `search.verdict` for the affected pages. Read `search.control.changePct` for pooled comparison growth and `search.control.differencePts` for the difference. The comparison uses the same metric, dates and thresholds as the affected pages. At the default threshold, +15 points or higher means improved, −15 or lower means worse and anything between means no clear change. Pool the counts before dividing. A simple mean of the two growth rates gives the wrong answer. The seasonal comparison remains separate.

Use `comparePageGroups(before, after, controlBefore, controlAfter)` in Node for already matched groups. Each argument contains clicks and impressions. This low-level function returns `changePct` for the affected pages and `controlChangePct` for the comparison group. Verify complete rows, equal windows and group independence before calling it. The monthly browser exercise uses the same calculation.

| If the comparison is unavailable | Next check |
| --- | --- |
| A page is missing or repeated, or the export hit a cap | Check the property and exact addresses. An explicit zero can be measured. Missing rows stay unknown. |
| The baseline is zero or too small | Wait for the next checkpoint and inspect the counts. Never choose a new group to improve the result. |
| Someone recorded a change to a comparison page | Check the deployment history. The ledger checks both windows and release day, including archived shipments and late entries. A recorded conflict invalidates that comparison for learning. |
| The raw result survived but the control rows were incomplete | Inspect `search.control.retry`. For a retryable result preview with `record:false` and `recheckControls:true`. Look at `controlUpdates`. The saved thresholds, original target totals and first observation time stay fixed. If the affected totals differ on the new read the comparison stays unknown. |

I replayed five declining pages with two unchanged comparison pages using `node scripts/benchmark/fix-loop.mjs` after building the checkout. It used a temporary store, an in-memory site and simulated Search Console reads. Across four weekly job dates I verified 20 checkpoints. Skipping a comparison row withheld five differences. Repeating each run added no duplicates. When one missing heading returned, the ledger raised an alert and removed that issue from learning. Shared controls and nested periods mean these measurements overlap. The replay tested the workflow and establishes no real search lift.

Calibration uses at most one eligible checkpoint per currently verified issue. It takes the latest deployed, measured checkpoint with sufficient data and no listed update conflict. For a shipment with a comparison group it uses only the available control verdict. It excludes the issue if that comparison is unavailable. For other shipments it prefers the year-over-year verdict and falls back to the raw verdict. For a family with N outcomes, the multiplier is 1 plus half the difference between improvements and declines divided by N plus 3, bounded between 0.75 and 1.25. One improvement gives 1.125. Four nested windows on one issue still contribute one observation.

**Copy this prompt**

> Use @getwickedgrowth/seo to preview issues.outcomes with record false. Show each due day, coverage, deployment observation, affected URLs, before and after dates, metric, raw change, seasonal comparison and caveats. Explain the control pages, their coverage and any percentage-point difference. Ask before retrying missing controls. Separate missing evidence from a failed fix. Save the measurements for the authorized project, run reporting.progress and show whether the recommendation from issues.next changed. Avoid claiming causality.

## 05 / Review the schedule and notifications

```sh
gwg-seo schedule --project example
```

This previews launchd files on macOS or crontab lines elsewhere. Review the executable, store root, local time and permissions. Installation requires a separate `--install` action. The daily job checks index status for exact conversion and high-value URLs when a Google property is available. The weekly job syncs the ledger, checks due outcomes and prepares a progress summary. If you miss a date, the next run checks outstanding windows. A later verification describes the site at recheck time.

A Google-selected canonical can change between passing inspections. I kept those [daily reviews](scheduled-evidence.md) separate from the error ledger. Read them with issues.list and canonicalReviews set to true. A webhook can carry only canonical review IDs and codes alongside an empty issue alerts array.

Manual webhooks require `notify: true` on `issues.sync` or `reporting.progress`. Scheduled notifications default to off. Enable them separately through `project.profile` with `scheduledNotifications: true` after reviewing the endpoint and data recipients. A changed endpoint resets that permission unless explicitly granted again. Set `webhookUrl` to null to remove the destination. The report hides the URL. The local profile still stores it, so restrict access to the storage directory and backups.

Alerts can disclose page paths and issue codes. Weekly JSON also includes activity, baseline totals, priorities and scores. Query strings and fragments are removed from outbound page links. Use only an authorized HTTPS destination. The sender refuses redirects and retries a transient failure once. A failed notification leaves the local ledger intact.

**Copy this prompt**

> Use @getwickedgrowth/seo to preview the schedule for my saved project. Check that the jobs use my intended storage directory and that exact conversion pages have a Search Console property. Describe the daily and weekly steps. Show whether scheduled delivery is enabled without printing a webhook URL. Do not install jobs, change settings or send notifications.

## Reproduce the fixture checks

From the repository root, run `npm run build`, then `node --test test/outcomes.test.mjs`. The tests use temporary storage, a loopback HTTP server, a local webhook receiver, injected dates and simulated Google responses. The scheduler runs in-process. No live Google account, external endpoint or installed system job is required.

## Organic event comparisons

Use [the checkpoint guide](organic-checkpoints.md) to compare a confirmed GA4 event before and after a shipment. This is optional and independent of the search verdict.
