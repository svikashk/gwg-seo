# How to verify a technical finding

Start with one public URL you have permission to check. Replace the example address. For a practice run without network access, use the fixture tests below.

```sh
gwg-seo reports run page.audit --params '{"url":"https://kiln.example/firing/"}' --format json
gwg-seo reports run site.finding-guide --params '{"code":"title-missing"}' --format json
```

## What did the server return?

I used an error response with the body `missing` in a fixture. Both `page.audit` and `site.url-batch` kept the HTTP error. Editing the title of the error template would have left the course unavailable. On the next 200 response I checked the title and canonical of the course itself.

| Observation | What to check |
| --- | --- |
| One URL includes a fragment | Check duplicateInputs before reconciling the batch with its pages and failures. |
| A 200 has noindex | Confirm the intended policy. Keep failed fetches separate. A successful response alone cannot establish search indexing. |
| The link probe receives a 404 or 410 on HEAD | Check the GET result. At the redirect limit, a final response still counts. Another redirect leaves the trace incomplete. |
| The canonical target is blocked for GWG-SEO | Check the rules for the specific search crawler separately. |
| Rendered robots markup differs | Check initial and rendered HTML, then compare xRobotsTag.raw and xRobotsTag.browser. A failed browser load or different destination cannot establish a script change. |
| A URL disappeared from an ordinary saved crawl | Read absent for a failure or a missing observation and recovered for a previous failure. Large crawls return a separate summary. |
| A retirement candidate has null impressions | Search Console supplied no matched observation. Compare the old purpose with the suggested page before adding a permanent redirect. |
| A recent event is listed in an old guide | Check publication and modification markup. Unlabelled times, nested comment dates and a current HTTP header cannot establish an editorial update. |

## What did a crawler request?

Use a local, single-host export. Keep access logs and private URLs out of prompts. Start with identity verification disabled. Before enabling verification, confirm permission for the required network lookups.

```sh
gwg-seo reports run site.access-logs --params '{"file":"./kiln.log","readFrom":"end","maxBytes":1000000,"verify":false}' --format json
gwg-seo reports run site.ai-bot-fetches --params '{"file":"./kiln.log","url":"https://kiln.example/","verify":false}' --format json
```

Check the sample boundary and dates. The default reads from the start. The end option samples the tail and skips an incomplete leading line. In a fixture with 20 crawler requests, four errors, one human request and one malformed record, the crawler error share was 4/20. Dividing by every line would understate the error rate.

For coverage, count distinct sitemap addresses with an exact path and query and a logged GET 200. A HEAD request, a different trailing slash and an error response each require separate interpretation. Exclude records explicitly attributed to a different host. Without an eligible AI request or a usable sitemap, withhold the coverage verdict. A verified requester and a successful response still cannot establish content retention, citation or referral traffic.

## Which performance number belongs to the page?

Use [CrUX History](https://developer.chrome.com/docs/crux/history-api) for field windows. Record target, device and end date. In a phone fixture CLS changed from 0.100 to 0.104. The unrounded value crossed the good threshold. Missing INP for the last period made the overall assessment insufficient even though the previous week had an INP value. Four-period regression checks flag leaving the good band or a rise of at least 20% that ends outside it.

Read the [PageSpeed response](https://developers.google.com/speed/docs/insights/v5/reference/pagespeedapi/runpagespeed) by strategy. In a separate fixture a mobile URL had a lab score of 61 and a field LCP of 4,200 ms. A failed desktop run returned an origin LCP of 4,100 ms. I kept the desktop score empty and labelled the field number with its origin. Neither run measured bookings.

## How to repeat the tests

From the source checkout after installing dependencies, run the following commands. The tests supply synthetic log files, local responses and mock provider data. No provider account is needed.

```sh
npm run build
node --test test/technical-observations.test.mjs test/search-sitemap-evidence.test.mjs test/aeo-evidence.test.mjs
```

Review coverage before summing sitemap counts. The detailed table may be limited even when totals include all returned files. The unknownCounts field tracks missing observations. A submitted count does not establish unique indexed pages.
