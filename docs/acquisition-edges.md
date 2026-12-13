# Check a keyword opportunity before prioritizing it

## What changed in the sample?

I used fixtures with known counts. To replay the examples from the package source after installing dependencies, run the commands below. The tests use simulated responses and temporary files. They make no external requests.

```sh
npm run build
node --test test/acquisition-edges.test.mjs
```

| Report | What I observed | What to do with it |
| --- | --- | --- |
| `bing.keywords` | Five weeks contained 10, 20, 1,000,000, 30 and 60 exact impressions. I compared 30 with 90 and got a 200% increase. The trend omitted the middle week and the history retained it. | Inspect the original weeks for a promotion, seasonal peak or data issue before using the percentage. |
| `bing.query-pages` | Two case variants of Clay Class produced one page lookup. In discovery mode their combined impressions determined where the phrase ranked. | Keep terms distinct when punctuation or wording changes the search. Check actual landing pages before treating a split as a problem. |
| `bing.index-check` | The UTC day of the reported instant determined the 90-day review. A timestamp just after midnight fell on the next UTC day even with a negative offset marker. | Compare Bing crawl dates and deployment timestamps on a common calendar. Confirm index inclusion separately. |
| `keywords.lists` | I removed the final term and reopened the list from another local store instance. Its name remained with zero keywords. | Inspect the saved terms before approving a rank check. An empty list cannot support a ranking request. |
| `keywords.new-targets` | A 10,000-row exclusion sample missed a phrase with prior demand. The result marked the phrase `not-in-sample`. Running without Search Console left prior visibility `unknown`. | Check `exclusionSample.capped` and confirm the exact query and existing URLs before commissioning content. |
| `keywords.volume` | The provider returned “flower pot” for “flower-pot”. One spelling appeared in `missing` and the other in `unmatched`. A separate rejected task disclosed a charge of $0.02. | Review close variants together. Confirm the provider record before authorizing a retry. The tool sent only one request for the rejected batch. |
| `links.anchors` | With Go supplied as a brand, “Go ahead” matched and “Mango” did not. Four of 14 returned referring-domain mentions matched. One publisher can contribute to several anchors. | Read the source sentence before assigning intent. Use explicit brand terms on multi-part hosts and keep shares tied to the sample. |
| `reporting.share-of-voice` | A move from first to sixth produced a modeled change from 100 to 75. A change in reported provider, device, overlapping date ranges or a failed rank sample prevented an alert. | Check `comparableToPrevious`, `overlappingRanks` and `incompleteRanks` before attributing a decline. Old snapshots without dates or reported devices can only be compared on the metadata they contain. |

## Try the no-cost checks first

From an installed CLI, read the local keyword inventory and request a cost preview for two search terms.

```sh
gwg-seo reports run keywords.lists --params '{"action":"list"}' --format json
gwg-seo reports run keywords.volume --params '{"keywords":["flower-pot","flower pot"],"dryRun":true,"allowPaid":false}' --format json
```

The preview estimates acquisition costs. It supplies no observed demand. Confirm market, terms, task limits and expected cost before a live request. Missing charges remain unknown.
