# Review a fix, edit local content and check for regressions

A report can identify an error at a public URL. The project owner still needs to identify the source file for that URL. A URL can resolve through a CMS, a build step, a redirect or an application route. The local edit command requires an accepted issue and an explicit text replacement. It never guesses that mapping.

## From evidence to a ticket

Run these commands after setting up a project and running `issues.sync`. Replace ISSUE with an ID returned by the ledger.

```sh
gwg-seo reports run issues.next --project example
gwg-seo issue ticket ISSUE --project example --output review.md
gwg-seo reports run issues.update --project example --params '{"id":"ISSUE","action":"accept"}'
```

Read the evidence and the proposed change before accepting. The ticket records the target, observation, last seen date and verification plan. Query strings are stripped from HTTP URLs in the ticket. Check for private identifiers in paths, prose and project names before sharing.

## Approve a specific edit

In this fictional example, one pricing page lacks a title and the source file contains one opening head tag. Work in the project checkout.

```sh
params='{"file":"pages/pricing.html","from":"<head>","to":"<head><title>Pricing for teams</title>"}'
gwg-seo issue edit ISSUE --project example --params "$params"
```

Review the full path, line, old and new text, verification instructions and file hashes. If the owner approves this exact change, supply the returned digest on the same command.

```sh
gwg-seo issue edit ISSUE --project example --params "$params" --approve DIGEST
```

The digest binds the reviewed edit to the file revision and issue. It prevents stale edits. It does not establish the identity of the approver. A caller with local write access must obtain approval and protect the workspace. The CLI checks one unambiguous match in a regular UTF-8 HTML, JSON, Markdown or text file up to 2 MB. The file must sit under the working directory outside hidden directories and node_modules. Symbolic links and multiply linked files fail the check. The command validates JSON syntax, replaces the file and reads it back. It does not run a shell, commit, deploy or mark an issue shipped. Use a clean branch and keep a backup. Avoid simultaneous edits.

Build your project and inspect the diff. For generated pages, edit the source and regenerate. For a CMS, use its own preview and approval flow. Once a release actually reaches the public URL, record the real ship date with `issues.update` and run `issues.outcomes`. See [measuring outcomes](outcomes.md).

## Fail CI on new errors

Create the first snapshot on the reviewed baseline and save its printed ID. Use the same site, comparable crawl settings and a persistent private GWG_SEO_HOME in the next run. Keep private snapshots outside public build artifacts.

```sh
gwg-seo reports run site.seo-audit --params '{"url":"https://example.com/","maxPages":10}' --save
gwg-seo snapshots list
gwg-seo snapshots gate BEFORE AFTER
```

| Exit | Meaning | Next step |
| --- | --- | --- |
| 0 | No newly observed error code and URL pairs | Check sample coverage before signing off. |
| 1 | Invalid input, missing snapshot or mismatched target | Correct the IDs and scope. |
| 2 | A new error or an escalation from review to error | Read the observation and verification step. |
| 3 | Unavailable evidence, changed or unknown samples, or partial coverage with `--strict` | Restore the failed checks or review why coverage was partial. |

Suppose both audit runs returned ten pages. If one crawl replaced pricing with a new guide, the comparison returns exit 3 even with no new errors. Match the sampled URLs and weighted checks before claiming a pass. If both samples cover the same pages and the guide gains a title error already present on pricing, the gate detects the additional affected URL and returns exit 2. It uses structured affected URLs where available. A wording change alone leaves the gate green.

The sample check covers `site.crawl`, `site.seo-audit` and `index.inspect`. Other reports show `sample.status` as `not-checked`. Confirm their settings and denominator independently. A changed sample can still display observed differences for diagnosis. The gate withholds a verdict on those differences. Inspect `snapshots diff BEFORE AFTER` for detailed differences. The gate cannot detect a defect on a page outside the sample. The Node library exports `checkRegression`, `issueTicket`, `ledgerIssue` and `editContent`. The public hosted service has no local file access.

## Prompt to copy

> Use @getwickedgrowth/seo to show issues.next for my saved project. Ask for the source path of the highest-priority verified problem. Show a local Markdown ticket, evidence and acceptance check. Wait for my approval before accepting a recommendation. Preview one exact local edit, explain its scope and show the digest. Stop before applying it until I explicitly approve that preview. Never deploy or record shipment on the basis of a local edit.

## CDN exports

The same local log reader powers site.access-logs and site.ai-bot-fetches. Export one hostname per file and decompress it first. With no verify flag these reports treat user agents as claims. Verification can send crawler IP lookups to DNS providers. Obtain permission before using it.

```sh
gwg-seo reports run site.access-logs --params '{"file":"./traffic.log","maxBytes":10000000}'
```

* [CloudFront standard logs](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/standard-logs-reference.html) use tab-separated records with a #Fields header. Include date, c-ip, cs-uri-stem, sc-status and cs(User-Agent). The reader uses the declared order and optionally reads cs-uri-query.
* [Cloudflare HTTP requests](https://developers.cloudflare.com/logs/reference/log-fields/zone/http_requests/) use one JSON object per line with ClientIP, ClientRequestURI or ClientRequestPath, ClientRequestUserAgent, EdgeResponseStatus and EdgeStartTimestamp as an ISO time or Unix nanoseconds.

Malformed rows, clipped final records and lines over 65,536 characters are skipped with a coverage count. Reconcile that count with the export before reporting bot activity. A request does not prove indexing, citation or a human referral.

## Read the sample before approving a fix

Run `gwg-seo reports run site.seo-audit --params '{"url":"https://example.com/","maxPages":10}'`
on the intended public host. The score measures a sample of fetched HTML.
It cannot establish ranking impact, index inclusion or the behavior of an AI provider.

1. Inspect `data.sample`. The limit applies to attempts. Two requested paths can
   end at the same URL. Returned pages include HTML error responses. Usable
   pages returned HTTP 200. A failed request has a URL and code in `data.failures`.
   A truncated page is already among the returned pages. Its `truncated` list
   identifies which extraction limits applied.
2. Check each area's observed coverage. A failed start leaves the overall score
   null. A score of zero is a measured result. A check marked `skip` contributes
   neither earned nor possible points. No JSON-LD means the syntax check has
   nothing to parse. The coverage check can still flag missing markup.
3. Divide `data.points.earned` by `possible` and round to the nearest percent
   only when the report supplies an overall score. A warning earns half of the
   check's weight rounded down. Do not average area percentages.
4. Inspect `checks[].affectedUrls` for page-level exceptions. The human summary
   gives only a few examples. A passing title check can still have a short
   title on one of ten pages. Recheck the URL you actually fixed.
5. Confirm the same eligibility, scope and tested URLs before comparing scores.
   A robots refusal or temporary sitemap failure leaves the affected check
   unverified. A sitemap index counts child maps. A sitemap URL count does
   not establish that the pages are reachable or indexed.

The ten-page fictional example in `test/site-audit.test.mjs` earns 99 out of
110 points. Two short titles cost four, a duplicate pair costs three and one
malformed JSON-LD block costs four. The missing alt attribute on one of ten
images passes the ratio while remaining in the affected URL list. Correcting
one title raises the result to 103/110. Removing every image changes the
denominator, leaving 100/107. Check why an item disappeared before claiming
a repair or regression.

> Use @getwickedgrowth/seo to audit [approved public URL] with maxPages 10.
> Give me attempts, response counts, the skipped checks and the score fraction.
> Name the exact affected pages, including exceptions on passing checks.
> Suggest one change and a verification step on the same URLs. Leave missing
> evidence unknown. Wait for my approval before editing files or posting alerts.
