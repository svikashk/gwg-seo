# Audit a partial crawl before assigning a fix

I used a local fixture with a public catalog, a second page and an unrecognized issue code. A one-page crawl returned zero matches. The two-page crawl also returned zero matches. Only the first had a warning about a URL left unvisited. I checked the coverage of the original crawl before trusting the filtered count.

## Check the inventory first

Replace the fictional start address with an authorized one. The list reads the local store. Saving a crawl makes requests and writes a snapshot.

```sh
gwg-seo reports run site.crawl-list --params '{"url":"https://kiln.example/","limit":10}' --format json
gwg-seo reports run site.crawl-list --params '{"url":"https://kiln.example/","limit":10,"large":true}' --format json
```

Read `total`, `inspected`, `skippedCount` and `skipped`. The limit applies before the readability check. A newer damaged record can hide an older usable one if the limit is one. Expand the preview. Back up the originals before attempting recovery. The large inventory lists disk-backed jobs independently. A paused job can still have work in its frontier.

A compact record larger than 2 MB fails before writing. Reduce the page or depth limit and record that change in scope, or use the disk-backed crawler. If the saved record fits but the full finding text exceeds 2 MB, the response keeps the ID and counts with a warning. Use the ID and a specific finding code to inspect affected URLs.

```sh
gwg-seo reports run site.finding-urls --params '{"snapshot":"crawl-0123456789ab-1234-a","code":"title-missing"}' --format json
```

## Check the evidence behind a missing page

| Observation | What I checked |
| --- | --- |
| A sitemap preview showed one address | I compared the total number of location elements with the retained list and invalidLocations. Validation continued beyond the preview. The single-document check fetched no child files. |
| A crawl missed one branch of the index | I checked for robots restrictions, redirect targets and the one-level child limit in ordinary discovery. The bounded crawl could still use other children. |
| A server returned no robots file | I checked the HTTP reason. An allowed result under an empty fallback policy could not confirm the intended rules. |
| A redirect suggestion tied | I inspected both destinations against the original purpose. The overlap score used path and title words. The unresolved list contained separate failure reasons. |
| Only a status probe reached the alternate | I checked returnTargetsUnobserved and included both URLs in a second run. An HTTP 200 alone provided no return annotation. |

For localized HTML pages I compared `pages[].httpAlternates` with the normalized page set and the separate XML evidence. The set includes alternate relationships carried in HTTP Link headers. The URL context is the response URL. Anchored links, incomplete headers and declarations beyond the header limit can leave gaps. Use a separate header check for PDFs. A sitemap entry without a corresponding annotated target can leave a return link unknown even if the page pair was verified.

## Reproduce the edge cases

Run `npm run build` and `node --test test/crawl-edges.test.mjs` from the source checkout after installing dependencies. Fixtures include an oversized compact record, damaged history, a denied sitemap redirect, missing mobile observations and a desktop PageSpeed quota failure. They make no live provider calls.
