# Continue a partial inspection without losing the earlier evidence

I tested these cases with simulated Search Console replies and local storage.
The examples use a fictional store. Running the Google commands with an
authorized property reads that property's data and uses its inspection quota.

## Continue the list, then retry exceptions

```sh
gwg-seo reports run index.inspect --params '{"site":"sc-domain:shop.example","urls":["https://shop.example/a","https://shop.example/b","https://shop.example/c","https://shop.example/d"],"maxUrls":2}'
```

I received a usable verdict for A and a quota error for B. The report had
four distinct addresses, two selected and two attempted. C and D belonged
to the next batch. B belonged to the retry list. I waited for quota recovery
before continuing. Running the original command without a cursor starts at A.

1. Read `data.selection`. The zero-based offset counts distinct URLs. The
   input order puts explicit URLs before sitemap entries. The report attempts
   25 per run by default and accepts up to 100. A supplied page sitemap
   contributes at most 10,000 valid locations. Split larger files and use a
   child sitemap for a sitemap index.
2. For the next authorized read, pass the returned `nextCursor` in `cursor`
   with the same property, URL list and sitemap. The cursor checks the
   property and ordered list. A changed list requires a fresh review.
   A null cursor ends that list. It does not resolve earlier failures.
3. Read `retryUrls` in the full report. Retry those exact pages separately
   when access, quota and the provider permit it. Skip the cursor and
   sitemap for that retry. A retry list can contain failed reads, absent
   verdicts or stale observations. The brief retains the count and cursor.
4. For `index.action-plan`, check how many observations were usable before
   assigning fixes. `sitemapMembership` on an inspection row can be listed,
   absent from a complete supplied file, or unknown. A membership check
   applies to that file only. A failed sitemap read can leave explicit
   pages usable without establishing membership.

## Compare rotating batches

`index.changes` uses the same selection controls and writes observations
to the local store. I used a temporary directory for the following experiment.

| Run | Pricing | Guide | Result |
| --- | --- | --- | --- |
| A | PASS | PASS | Saved two usable observations. |
| B | Missing verdict | PASS | Only the guide entered the new record. Pricing needed a retry. |
| C | FAIL with a newer crawl | PASS | Pricing compared with A. The guide compared with B. |

`previous` identifies the latest property record. Use `comparisons` for
the snapshot ID, observation time and crawl date used for each URL. Each
URL can use a different record. The history lookup stops after 100 property
snapshots or an unreadable record. An unmatched URL starts a new baseline.
A stale inspection never replaces a more recent crawl. With no prior crawl
date, a verdict difference alone cannot date a recrawl. A reported loss
needs a live test and a check of the intended index state.

## Keep notification separate from inspection

```sh
gwg-seo reports run site.indexnow --params '{"url":"https://shop.example/","urls":["https://shop.example/a","https://shop.example/b"]}'
```

Only run this example on an authorized host. A configured INDEXNOW_KEY
triggers a public read of the key file, even in a dry run. Prefer that local
environment variable over command arguments. Use an explicit list or a
sitemap with an optional valid calendar day in `since`. Preview URLs are
deduplicated and fragments removed. The verification request stays on the
key file's origin. A custom key file limits eligible URLs to its directory
under the [IndexNow protocol](https://www.indexnow.org/documentation).

Check `rejectedCount`, `urlCount` and `previewOmitted`. The preview shows
up to 50 URLs and up to 100 rejections. Review the full intended list in
the release manifest or split it into smaller previews. The key and key
location are hidden in report output. If a submission is separately
approved, pass the reviewed `batchDigest` as `expectedBatch` with the same
input. The guard checks the host and ordered eligible URLs before sending.
It does not grant permission or bind the supplied credentials. A changed
batch requires another review. Only explicit submission sends a notification.
A receipt cannot establish crawling or inclusion in search results.

## Reproduce the checks

After building, run `node --test test/index-continuity.test.mjs test/indexnow-scope.test.mjs`.
The tests simulate all web reads and endpoint responses. They verify the
retry list, stale dates, an interrupted comparison, a 100-record lookback,
scope changes and key privacy.

## Prompt to copy

> Use @getwickedgrowth/seo locally. Ask which Search Console property, URLs
> and inspection quota I approve. Confirm before writing any index history.
> Show attempted, usable and retry counts. Stop on a quota or access failure.
> Use the saved cursor only for an unchanged list within that approval.
> Cite the earlier snapshot and crawl date for each changed verdict. Treat
> missing evidence as unknown. Keep IndexNow separate and never submit URLs.
