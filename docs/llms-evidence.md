# Verifying llms.txt and its links

An llms.txt file is optional. These reports inspect public HTTP responses. They cannot show which assistants read a file, cited a page or generated traffic. Use verified access logs, answer samples and analytics for those separate questions.

## Check the short file before counting links

Run `ai.llms-txt-check` with a public URL on the intended origin. The origin determines the root files even when you supply a path. The checker requests `/llms.txt` and `/llms-full.txt` with a 4,000,000-byte limit per file. It evaluates the structure of the short file only. Start with `maxLinks: 0` if you want to review the listed destinations before allowing requests to external sites. The default checks 20 unique destinations and the maximum is 50.

| File state | Evidence | `present` | Action |
| --- | --- | --- | --- |
| `text` | HTTP 200 with nonempty text and an accepted or missing media type | `true` | Inspect the first line and section links. A text error page can pass this check. |
| `html` | HTTP 200 with an HTML media type or recognizable opening markup | `false` | Inspect the headers and response body. A fallback route may have served the homepage. |
| `empty` | HTTP 200 with an empty or whitespace-only body | `false` | Check the generated file and any stale cached response. |
| `absent` | HTTP 404 or 410 | `false` | Confirm the hostname and whether the publisher intended to provide a file. |
| `unknown` | Access refusal, other unsuccessful status, unsupported media, unreadable content or no response | `null` | Resolve the access or transport issue before assuming the file is missing. |

The markup check samples the first 1,500 characters after trimming. It cannot recognize every HTML fragment or error page. Accepted text types are `text/plain`, `text/markdown`, `text/x-markdown` and `application/markdown`. An HTTP 200 response with no content takes precedence over an HTML header. The short file produces separate findings for `llms-txt-absent`, `llms-txt-html` and `llms-txt-empty`. An unknown short file leaves the checker unavailable.

Each sampled link has a separate `state`. Final HTTP 404 and 410 responses count as `dead`. HTTP 2xx counts as `ok` for transport only. All other outcomes remain `unknown`. A status of zero means the tool recorded no usable HTTP status. Look at the local error code and check the request budget, robots policy or network. A URL outside the sample has no row.

## Compare against a sitemap

`ai.llms-coverage` needs a readable short file. It combines recognized links from both root files and retains the first 5,000 per file. It compares internal destinations against up to 2,000 same-origin URLs from up to ten sitemap documents. The comparison keys ignore query strings, common Markdown and HTML endings, a leading www and trailing slashes. Inspect the first retained spelling of each URL when a link fails. A sitemap match can still point to a broken Markdown edition.

In a fictional inventory, three matched keys out of ten sitemap keys yield `data.coverage` of 0.3. If one sitemap fails, the report retains observed counts, marks `sitemapComplete` false, withholds `llms-not-in-sitemap` findings and returns a null overall fraction. No observed URLs after a failed read yields null counts. A readable, empty sitemap can yield zero counts. Both lack a denominator for a percentage.

An optional full file returning 404 or 410 lets the comparison proceed with the short file alone. A 503 or an unusable HTTP 200 response leaves `linksComplete` false. The report suppresses section gap findings and the overall fraction when either inventory is incomplete. The `sections` rows describe only observed URLs. A checked destination that times out leaves the inventory comparison intact. The default samples 30 internal destinations. Set `maxLinks` from zero to 100 independently of the inventory limits.

## Inspect access and draft a replacement

`ai.crawlability` evaluates crawler rules at the supplied starting URL. A robots refusal can leave crawler permission unknown even where the crawler implementation proceeds with an empty ruleset. A declared sitemap establishes discovery only. Otherwise the report checks the fallback XML at `/sitemap.xml`. It flags a missing sitemap only when declarations could be evaluated, none were present and the fallback returned 404 or 410. An unavailable policy, blocked fallback or HTML fallback cannot establish absence.

`ai.llms-txt-draft` uses metadata and links only from an HTTP 200 HTML starting page. It can still use separate sitemap entries when that page fails. In that case the hostname supplies the title and an optional explicit summary supplies the introduction. The report removes the origin root and starting URL from the sitemap candidate list before falling back to links in the starting HTML. Failed candidates use a slot within `maxPages`. With no usable entries, the draft text is empty. Check `failures` and coverage reasons before increasing the page limit. Review every generated URL and description before publishing anything.

The offline status matrix in `test/ai.test.mjs` exercises the reports with mocked responses. It provides no live site or assistant measurements.
