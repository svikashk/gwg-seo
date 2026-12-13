# Which pages should I profile first?

I used a completed crawl of four public web.dev pages on December 13, 2026. I asked the Chrome UX Report History API for five weekly phone observations per URL. The most recent period in that response ended on December 5. The returned field measurements described real Chrome experiences. They did not identify a slow component.

| Page | LCP p75 | INP p75 | CLS p75 |
| --- | ---: | ---: | ---: |
| /learn/javascript | 2,903 ms | 296 ms | 0.24 |
| /learn/css | 3,559 ms | 305 ms | 0.21 |
| /learn/html | 3,175 ms | 264 ms | 0.23 |
| / | 3,011 ms | 212 ms | 0.01 |

All three learning pages sat outside the good band for each Core Web Vital. The homepage had a much smaller layout shift. I would record the CSS lesson first for loading and interactions, then the JavaScript lesson for shifts. I would inspect which components the lessons share before changing any shared code. I cannot infer the experience of every visitor from four page percentiles.

## Preview the selection offline

Use the original start URL and ID of a [completed large crawl](large-crawl.md). Replace the placeholders with your local values. The sample mode needs both inputs. Passing only a URL or origin starts the original single-target Google read.

```sh
gwg-seo reports run site.cwv-history --params '{"url":"https://www.example.com/","crawlId":"REPLACE_WITH_LARGE_ID","maxPages":4,"formFactor":"PHONE","collectionPeriodCount":5}' --format json
```

Check `data.sample.selected` locally. The sampler replaces the final segment with an asterisk and visits larger path groups first. It picks one page per group before repeating, ordered by a stable hash inside each group. It excludes query strings. Inspect paths for identifiers or private data. Only use public URLs you have permission to share with Google. A common URL pattern can span different layouts.

Use `data.sample.maxRequests` to check the quota impact. Google documents [CrUX History rate limits and collection periods](https://developer.chrome.com/docs/crux/history-api/). The API is free and shares a project limit with the daily API. The default sample covers up to five pages. The maximum is 25. Check `nextTemplateOffset` for more groups. Pass that value as `templateOffset` in a new preview until it returns null. Each batch needs its own review.

## Measure the exact batch

Set GOOGLE_API_KEY locally for an enabled CrUX project. Keep the preview inputs unchanged and use its 64-character `data.sample.digest` as `confirmSample`. A digest for a browser render cannot authorize this operation. Pick a fresh output filename.

```sh
gwg-seo reports run site.cwv-history --params '{"url":"https://www.example.com/","crawlId":"REPLACE_WITH_LARGE_ID","maxPages":4,"formFactor":"PHONE","collectionPeriodCount":5,"confirmSample":"REPLACE_WITH_PREVIEW_DIGEST"}' --format json > phone-sample.json
```

The runner sends one request per attempted URL. It checks device and target identity, keeps the original series and never retries using origin data. It stops starting calls after three minutes or a permission or quota error. Each in-flight call has its own timeout. A 404 from the field-data API indicates no matching field record. It says nothing about the page's HTTP status. For example, the GWG homepage served HTML successfully and had no page record for the pooled device query in my test.

| Reading | Decision |
| --- | --- |
| Three measured vitals for the latest end date | Use the worst of the three bands. A measured CLS of zero counts. |
| INP missing or page series ended earlier | Leave the assessment insufficient. A slow measured LCP can still merit investigation. |
| Unavailable | Check URL and device. Keep any separate origin result outside the page counts. |
| Failed or unattempted | Read the reason before repeating. A rerun can use quota for already measured pages. |
| No comparable baseline | Keep trend unknown. A later period needs a reading four weekly steps and 28 days earlier for comparison. |

The analysis compares the newest dated period returned in the batch, even if it ended before this week. Each period spans 28 days. Adjacent periods overlap. `analysis.groups` counts URLs by status. `analysis.checks` orders metrics by affected page count, then poor page count. Ties retain group order and LCP, INP, CLS order. The example URL has the highest measured p75 for that metric in its group. This technical triage has no traffic or revenue weights.

## Reuse a result without spending quota

Load the full measured JSON in the local comparison on the Core Web Vitals checker. The browser recalculates groups from the saved series. An imported file cannot establish its own authenticity. Keep the original JSON for later review. CSV contains one row per page, and HTML and Markdown include the first checks. The library can review the same file without a key.

```js
import { readFile } from 'node:fs/promises'
import { reviewCruxExport } from '@getwickedgrowth/seo'
const result = reviewCruxExport(JSON.parse(await readFile('phone-sample.json', 'utf8')))
console.log(result.end, result.groups, result.checks)
```
