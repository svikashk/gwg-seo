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
| 3 | Unavailable evidence, or partial coverage with `--strict` | Restore the failed checks or review why coverage was partial. |

A change in the wording or count of an existing error on a URL leaves this gate green. Inspect `snapshots diff BEFORE AFTER` for detailed differences. The gate cannot detect a defect on a page outside the sample. The Node library exports `checkRegression`, `issueTicket`, `ledgerIssue` and `editContent`. The public hosted service has no local file access.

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
