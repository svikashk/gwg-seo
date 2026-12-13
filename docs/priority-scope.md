# When commercial evidence can change today's SEO priority

Run `gwg-seo project today example` with a saved project and an issue ledger. Choose the original ranking to work from the ledger alone. The command skips the selection menu when there is no actionable work or no interactive terminal. See [commercial priorities](commercial-priority.md) for the CLI, Node and local MCP inputs.

## Confirm what the business counts

For GA4, use `gwg-seo project conversions example` to choose the exact event that marks success. A person can trigger the same event repeatedly. If the goal is qualified leads, a demo form submit alone cannot establish qualification. Check how the business records that stage in the CRM.

The GA4 prompt names the property, case-sensitive event, project origin and 28-day window ending three days ago. Confirm that the property covers only that origin and that paths identify distinct pages. A shared property can mix the same path on two hosts. A query parameter can distinguish two products under one path. In either case, decline the prompt.

A yes permits a GA4 read and a local save of the landing-page and session-source breakdown across channels. The ranking counts only Organic Search occurrences. If the saved event, property or project origin changes during the prompt, the command keeps the original ranking and makes no GA4 request. In the local `issues.next` report, supply a saved snapshot with the metric `organic-events` and the exact `singleOrigin` to confirm the same scope. This report makes no provider requests.

For CRM, choose qualified contacts, qualified open pipeline or closed-won value. Enter an organic-only `crm.organic-pipeline` snapshot ID. Before applying a comparison, check the terminal prompt for host, provider, contact creation dates and selected measure. For qualified measures, confirm the stage. For amounts, confirm the currency and deal credit rule. Decline if query parameters or a trailing slash change the meaning of a landing page. The CRM comparison removes both. It uses the recorded host and first landing path. Closed-won value counts credited wins regardless of qualification stage. It establishes neither cash received nor incremental sales.

## How to read the evidence

The input needs 28 consecutive dates ending three to seven days ago. The selected GA4 report and CRM contact cohort use different reporting clocks. Matching date labels does not establish a visitor-level connection.

| Result | What to check |
| --- | --- |
| `commercial.applied` is false | Read `commercial.reason`. Confirm the source, selection, dates and completeness before rerunning. A valid comparison needs two distinct matched pages and a positive maximum. |
| `commercial.excluded.scope` | A grouped issue, a sitewide sitemap or crawler rule, or a redirect chain lacks a single attributable landing page. Inspect the original finding before assigning page value. |
| `commercial.excluded.url` | Check the exact origin and URL. A relative address, another site, credentials, query strings or fragments prevent a direct match. |
| `commercial.excluded.traffic` | Refresh the issue sync and compare traffic dates. With Search Console configured or traffic on any actionable issue, each compared issue needs matching traffic dates. A project without either can compare observed commercial values against its existing nontraffic ranking. |
| `commercial.excluded.landing` | An exact comparable landing row is absent. A missing row leaves the position fixed. A zero counts only when the selected report actually recorded it. |

The GA4 report must confirm the provider row count, with matching returned rows and a requested breakdown free of sampling, grouped values, thresholding and truncation. The ranker checks the event sum against the total and the channel subtotals. Duplicate organic dimensions, uncertain channel assignments or unusable organic landing paths block weighting. Older snapshots without row-count evidence need a fresh report. A missing key-event metric alone does not invalidate a complete event count.

The CRM comparison checks contact and qualification counts across the landing rows, source and cohort. The stage counts must agree with the selected qualification rule. A contact-only comparison can still work without complete deal associations. Monetary comparisons require a single reporting currency, consistent deal counts, known amounts, resolved associations and reconciled values. Totals and individual rows round independently, so the sum may differ by up to half a cent per contributing page, rounded down to whole cents. A search-only row without recorded contacts supplies no commercial observation. These checks cannot detect contacts missing from an export that its owner marked complete.

## A worked decision

I ran the daily ranking against two fictional pages with simulated GA4 and CRM reports. The guide started ahead of pricing. The fixture returned one `Request_Demo` occurrence for the guide and ten for pricing. The largest comparable value was ten, so the guide received a multiplier of 1.1 and pricing received 2. Pricing moved to the top. When I removed the GA4 row-count evidence, the guide kept its original position. Separately, I supplied three organic contacts and two open USD 100 deals associated with qualified pricing contacts. The report showed USD 200 of qualified open pipeline for pricing. A mismatch in the cohort totals blocked the comparison.

Inspect `today.commercialEvidence` for the observed value, unit, source, dates, original rank, original score, multiplier and weighted score. Only matched positions can move. Each matched issue uses its page's value divided by the largest matched value, plus one, as its multiplier. Multiple issues on one page share the same evidence. Adding their values together would count the same observation more than once. The click scenario stays unchanged.

## Why the same name can describe an earlier choice

In a fictional store I saved a full project report for `Request_Demo`. The guide had one organic occurrence and pricing had ten. The original traffic ranking put the guide first. The matched report moved pricing ahead. I changed the choice to `purchase`, then back to `Request_Demo`. The earlier file still described the original period. The ranking kept the guide first until I supplied a fresh matching report.

| What I checked | How I used it |
| --- | --- |
| `rankingScope` was `matched-project` | The project, property and selected event matched at capture. I checked the dates, complete rows, current selection and single origin before using it. |
| `no-project`, an older report without a scope, or a file from another project | I kept the earlier evidence for review. I asked permission for a fresh full read with the right project. |
| `different-selection` or `selection-changed` | I confirmed the exact case-sensitive event before trying again. Switching back still required a fresh breakdown. |
| `summary-only` or `discovery` | These views lack the landing rows needed for a ranking. I asked before reading and storing the full breakdown. |

The stored `rankingKey` ties the local project name, origin, weekly selection revision, numeric property, exact event and reporting dates together. It catches accidental reuse. It cannot authenticate edited data or establish whether a trigger still works. HTML and Markdown include the full evidence. Review those files for private landing paths before sharing. A display label change alone keeps a matching report eligible.

With authorization, use `gwg-seo reports run analytics.conversions --project example --save` and pass the new local snapshot ID to `issues.next`. The guided alternative is `gwg-seo project today example`. Confirm the property covers one origin, review the proposed dates and decline the read if those paths could belong to other sites. If the business definition changed midway through the period, wait for a comparable window. A fresh read cannot repair a broken trigger.

## Prompt to copy

> Use @getwickedgrowth/seo locally to show the original issues.next ranking. Ask which business outcome matters today. Check rankingScope before applying GA4 evidence. If the choice changed, keep the original order and ask before making a fresh read. Confirm the exact event and single origin, or the CRM cohort, qualification rule, attribution and currency. Ask before a provider read or local save. Check completeness, explain excluded issues and compare the first action before and after weighting. Give me one change and one verification step. Leave deployment and external notifications off.

## First use and stale evidence

If the project already has a GA4 property and no event, choose 2 in the daily menu. Approve discovery and the preview, then pick the exact event. Check the Organic Search count alongside the total. Describe what fired the event. Saving the choice and saving a full local comparison are separate decisions. Declining the second preserves the chosen event for future reviews and keeps today's original ranking. If the property changes during the read, restart the comparison.

For both `issues.next` and `reporting.progress`, inspect `trafficScope`. The ranking uses the newest valid 28-day window among actionable issues, ending three to seven days ago. For example, on December 13 a December 10 end takes precedence over December 9. Check `matched`, `excluded` and `missing` before explaining the top choice. A stale observation remains in the ledger. Refresh with `issues.sync` before comparing those pages.

## When the same page has conflicting traffic

I tested a fictional guide with 120 clicks in an earlier window and 20 clicks in the next one. The live sync against a simulated Search Console response found a loss of 100 clicks. Both the daily and weekly reports displayed an illustrative range. Eight days after the second window ended, both withheld the range. I also imported a historical 125-click gap alongside fresh page traffic. The report retained the old finding for review without turning it into a current estimate. Refresh the action list before relying on the gap.

New syncs record a fingerprint of the Search Console property, project origin, dates and exact set of affected URLs. The fingerprint helps detect a changed scope. It does not authenticate a locally edited record.

| What I saw | How to interpret it |
| --- | --- |
| Two issues on the same URL in one window have different search counts | Check `trafficScope.conflicting`. Both newly scoped observations are included in `excluded` and lose their traffic weight. Refresh the affected sources together. Other comparable pages remain eligible. |
| The property, origin, URL set or traffic dates changed | Run `issues.sync` again. Old measurements remain in the ledger. Only compatible traffic can support a commercial comparison when traffic is required. |
| `trafficScope.unverifiedScope` is positive | Older issues lack a scope fingerprint. Their eligible traffic still contributes to the ranking. Confirm the original property and URLs or refresh those sources. |
| A click gap exists but `expectedClicks` is null | Check for expired observations, a historical action import or missing traffic. The action and the page measurements need matching scope from a fresh sync. Split impressions alone supply no estimate. |

Review the saved project and authorize the read before running `gwg-seo reports run issues.sync --params '{"project":"example","sources":["reporting.action-list"]}'`. This refreshes search actions only. If an audit or index check on the same URL has conflicting traffic, include that source in the same sync.
