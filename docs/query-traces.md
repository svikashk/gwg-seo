# Which searches did the assistant disclose?

Start with one question. If a provider returned a search phrase twice in a single reply, you have one observation of that phrase. If it returned the phrase in two separate replies to the same question, you have evidence of reuse. You still need to check the retrieved pages and citations separately.

## Replay a saved run without provider calls

Use your local snapshot ID from an existing `ai.prompt-run` or `ai.prompt-changes`. Keep the original JSON private. The scorecard can use the saved run even if you no longer have a provider key.

```sh
gwg-seo reports run ai.visibility-score --params '{"snapshot":"snapshot-123-example"}'
gwg-seo reports run ai.prompt-changes --params '{"snapshot":"snapshot-123-example"}'
```

For the same analysis on a local file, save the full original report as `run.json`. Run this where the development package is installed. The helper accepts the report's inner data. It uses no network and the following script prints counts only.

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs'
import { analyzeQueryTrace } from '@getwickedgrowth/seo'
const report = JSON.parse(readFileSync('run.json', 'utf8'))
const {summary, groups} = analyzeQueryTrace(report.data)
console.table([summary])
console.table(groups.map(({provider, observed, disclosed, limited, repeatedQueries}, group) =>
  ({group, provider, observed, disclosed, limited, repeatedQueries})))
JS
```

## A calendar comparison with eight planned attempts

In this fictional test I scheduled four replies per provider to “Which calendars support offline teams?” I kept one timeout. I left one attempt empty.

| Provider | Received | Failed | Missing | Observed search | Disclosed queries | Repeated phrases |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| OpenAI | 3 | 1 | 0 | 3 | 2 replies | 1 |
| Anthropic | 3 | 0 | 1 | 1 | 1 reply | 0 |

OpenAI returned “team calendar” and “calendar pricing” in reply one. The same reply also contained “team  calendar” with extra whitespace. Reply two returned “team calendar”. The third showed search activity but supplied no wording. I counted two distinct phrases and one repeat. I could investigate whether the pages in the two replies addressed the same product need. I could not say how often the assistant searched for pricing.

Anthropic disclosed “team calendar” in one limited trace. The second reply was incomplete and the third lacked confirmed search activity. I counted one disclosure. The match with OpenAI did not establish reuse by Anthropic. Altogether three of four complete replies with observed search disclosed wording. Dividing by eight would answer a different question about the entire schedule.

## Read the evidence

- `data.fanOut.groups` separates each provider and exact question. With a full schedule, planned attempts equal received replies plus failures plus missing attempts. Without one, planned and missing are unknown. Resolve unassigned failures before interpreting missing slots. Google surface rows and judge failures stay separate.
- Received replies are classified once. Inspect incomplete, manual, model-only and unconfirmed replies before looking at observed searches. Observed searches include both disclosed and undisclosed replies. Search-call counts can differ from both.
- A phrase counts once per reply after trimming and collapsing whitespace. Case and punctuation matter. The summary pools unique phrases across groups but sums repeat counts within groups. A phrase repeated in two groups contributes two repeats. Use the original sample numbers. A duplicate slot cannot establish a second observation.
- Each group links up to three examples to the original answer run. Read `data.answers[answerIndex].queryFanOut[queryIndex]` with zero-based indexes. The scorecard and gap report point into their source run. Check all answers before interpreting a missing phrase.
- The analyzer accepts up to 500 attempts and up to ten samples per question and provider. The provider adapter retains up to 30 distinct phrases of up to 300 UTF-16 units per answer. Omitted or malformed disclosures can leave a limited trace. Older records could truncate at 300 units. Those boundary phrases are excluded from comparisons. A legacy list of 30 may also have lost entries.
- In `ai.prompt-changes`, check `rates[].queryOverlap`. If the first set was “team calendar” and “pricing” and the second was “team calendar” and “offline setup”, the sets shared one phrase and each contained one unmatched phrase. A null result means the comparison lacked matching, complete, consistently configured samples with usable disclosures. Even a measured change cannot attribute a result to your deployment.

## Share counts carefully

Full reports, snapshots, HTML and Markdown can include questions, search strings, page addresses and answer excerpts. CLI CSV can include prompts and repeats the group totals on answer rows. Never sum those totals across rows. Use the summary for the run. The brief redacts the query list but can still include prompts. Inspect any export before sharing it.

## Copy into your agent

> Use @getwickedgrowth/seo to analyze my saved ai.prompt-run. Ask for its local snapshot ID if missing. Make no provider calls. Use ai.visibility-score to reconcile attempts, failures, missing replies, observed search and disclosed wording for each provider and question. Count repeat phrases only across separate replies in that group. Show sample references and counts without quoting prompts or queries. Check ai.prompt-changes for a matched prior run. Flag limited traces and withhold unsupported comparisons. Recommend one page to inspect only if the saved source evidence identifies it.
