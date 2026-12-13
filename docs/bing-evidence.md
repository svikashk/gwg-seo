# How much did Bing actually observe?

I used four checks to answer different questions about a site. Search impressions, a crawler visit, a backlink and an AI citation each have their own evidence. I kept the page address and reporting dates next to each observation.

## 01 / Match the periods before you compare performance

Use a verified property that you have permission to read. Set BING_WEBMASTER_API_KEY privately for the three live reports. Replace the examples with that property's exact address. Keep the key out of command arguments and chat.

```sh
gwg-seo reports run bing.overview --params '{"siteUrl":"https://books.example/","maxRows":10}' --format json
gwg-seo reports run bing.index-check --params '{"siteUrl":"https://books.example/","urls":["https://books.example/guide"]}' --format json
gwg-seo reports run bing.backlinks --params '{"siteUrl":"https://books.example/","maxPages":1,"topTargets":2,"linkPages":1,"checkTargets":true}' --format json
```

Read evidenceCoverage for each overview method. Received counts input records, used counts usable source observations, and shown counts output rows after grouping and display limits. Two weekly rows for the same search can contribute to one result.

| Status | What I check next |
| --- | --- |
| observed | Check the dates and property. A usable response covers its own sample. |
| partial | Inspect duplicate dates, invalid rows, missing measures and display limits. |
| empty | The provider returned an empty list. Check the chosen property and scope. |
| missing | The response supplied no data payload. Retry the read before using totals. |
| invalid | Check the returned fields and dates. If all methods fail, the command returns an error. |
| failed | Check connectivity and site access. Retain evidence from other methods. |

Compare window.traffic, window.queries, window.pages and window.crawl separately. Missing days count holes inside the usable daily range. Weekly rows have no daily gap count. In a fictional example I supplied one click on November 29 and seven on December 1. The intervening day had no impression count. Eight observed clicks survived. The missing day remained unknown. Summing top queries over another window cannot reconstruct that missing date.

## 02 / Identify the strongest URL evidence

The index check assigns each distinct requested URL to one group. A valid last crawl wins over discovery. A discovery date without a crawl takes precedence over status alone. An empty record and a failed request have different recovery steps. Check the URL spelling and property in the first case. Retry the second. A returned status without a crawl date cannot establish how recently it happened.

A URL with a crawl 90 UTC days ago receives a review flag. An HTTP 404 can flag the same URL a second time. Count affected URLs separately from findings. The indexed field stays null in every case. Confirm inclusion independently before recommending an indexing fix.

## 03 / Decide whether a link deserves recovery work

I replayed two count pages from a fictional bindery. Both showed seven links to a book. The archive had 30 on one page and 24 on the other. The report retained seven once and withheld the archive from the sum, the detail requests and the status checks. I inspected repetitions to find both source rows. Provider page numbers start at zero. Record numbers within each page start at one. The first 20 repeated records appear in that list.

Read evidenceCoverage.counts first. An identical repeat or a stopped read makes the sample partial. A disputed target makes it ambiguous. An explicit zero for a URL is a measurement. An empty list or missing payload yields a null observedInboundLinks. A malformed list can instead fail the read. siteInboundLinks stays null because a result set cannot establish every link to the site.

The summary counts recorded destination rows, usable source rows and distinct referring hosts in the sample. An empty sample yields zero rows. Check observedReferringDomains for whether there is any host evidence. I would compare a dated export in links.referring-domains if a Bing list came back empty. Keep that export's source separate.

A failed detail request leaves its destination count intact. Inspect targets[].detailStatus, pagesRead and reportedPages. An omitted anchor is unknown. A supplied empty string is a blank anchor. Both count toward the number of source records. A recovery finding needs a positive, undisputed count and a Bing HTTP 404 or 410. Confirm the live status, the source link and the replacement's relevance before proposing a redirect.

Microsoft documents separate methods for [destination counts](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi.getlinkcounts?view=bing-webmaster-dotnet) and [source details](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi.geturllinks?view=bing-webmaster-dotnet).

## 04 / Test a weekly citation decline locally

This example requires no credentials. I made two complete weeks of fictional page counts. The leading page stayed flat. The second lost 77 citations.

```sh
node --input-type=module <<'JS' | gwg-seo reports run ai.bing-citations --params-stdin --format csv
const rows = ['Date,Page,Citations']
for (let i=1; i<=14; i++) {
  const day = '2026-11-' + String(i).padStart(2, '0')
  rows.push(day + ',/popular,12', day + ',/loss,' + (i<=7 ? 11 : 0))
}
console.log(JSON.stringify({ csv: rows.join('\n'), limit: 1 }))
JS
```

I found /popular at the top with 168 citations. The separate change ranking put /loss first. The CSV preserved both. A blank count outside the page ranking means that the full-period count fell outside the display limit. Change the limit to two to see both complete rows.

Remove one explicit zero for /loss. The file still covers every date because /popular has a record on that day. The later week for /loss now has six dates. Its change stays unknown. Use pageWeeks.comparable and pageWeeks.incomplete before assigning work. The weekly comparison looks at the last 14 calendar dates ending on the last usable date. A missing count column yields row frequencies only. A reported zero is distinct from an unavailable citation total.

Use one page, date, citation count and optional grounding query column. A repeated page, date and query in a counted export excludes all observations for that combination, even if counts match. Inspect rowEvidence.examples for the original record and the repeat. Remove actual duplicate exports or separate underlying dimensions before rerunning. The report withholds the trend for ambiguous, clipped or malformed data. Unrecognized dates can contribute to page totals. A Week or Period header cannot establish daily coverage.

A combined Microsoft export cannot attribute a citation to a particular assistant or show a visit. Keep saved answers, verified source content and referral conversions separate. See [Microsoft's AI Performance overview](https://blogs.bing.com/webmaster/2026/2/Introducing-AI-Performance-in-Bing-Webmaster-Tools-Public-Preview/).

## Prompt to copy

Use @getwickedgrowth/seo locally. Ask for my verified site and the exact URLs I can authorize. Confirm read access, then compare bing.overview windows and show missing days alongside observed totals. Run bing.index-check only on approved addresses. In bing.backlinks keep counts, sampled details and disputes separate. If I provide an authorized AI Performance export, run ai.bing-citations on it locally. Cite one matching source record or URL pair for each proposed check. Leave unknowns visible. Do not infer inclusion, an assistant's identity, revenue or the cause of a decline. Make no changes.
