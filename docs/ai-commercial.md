# Prioritize AI search work from saved answers

Check [query disclosures](query-traces.md) before interpreting a change in search wording. Keep answer counts, search calls, sources and citations separate.

Use `ai.visibility-score` to inspect how often providers mentioned or cited each tracked company. Use `ai.competitor-gaps` to choose a prompt to investigate and find sources worth reading. After a site update, use `ai.prompt-changes` to compare repeat samples around the deployment.

The examples below use fictional answers from `test/ai-commercial.test.mjs`. The automated tests used injected provider responses and temporary snapshots. They incurred no provider charges.

## Start with the evidence

Use an existing `ai.prompt-run` or `ai.prompt-changes` snapshot. Replace `snapshot-123-example` below with its ID. Snapshot analysis makes no provider requests. If you have no baseline, you can [analyze your own captured text locally](manual-answers.md). This path measures mentions only. For new provider calls, estimate the cost first.

```sh
gwg-seo reports run ai.prompt-run --params '{"brand":"Acme","domain":"acme.example","competitors":[{"name":"Rival","domain":"rival.example"}],"prompts":["Explain project tracking.","Compare project tracking vendors for procurement."],"providers":["openai"],"samples":2,"mode":"search","estimateOnly":true}'
```

The estimate describes the planned requests and price assumptions. It cannot cap the bill. A fresh run needs separate approval, credentials and `allowPaid: true`. After approval, use `--save` with `ai.prompt-run` or use `ai.prompt-changes` with local snapshot storage. Keep customer names, deal records and confidential information out of provider prompts.

Check `evidenceCoverage` before treating a ranking as useful.

| Signal | Interpretation |
| --- | --- |
| `expected`, `received`, `included` | The planned prompt × provider × sample count, returned answers and eligible answers. Google SERP captures remain separate. Inspect `failures` and the original snapshot when these counts differ. |
| `incomplete` | Truncated or failed-search answers stay available for inspection. They contribute no rates or priority points. |
| `searchUnobserved` | The provider had search enabled and supplied no evidence of a performed search. These answers stay out of the calculations. |
| `modelOnly` and `modeUnknown` | Complete model-only and older untyped answers can contribute text mentions. They cannot establish retrieved or cited sources. Review provider rows separately before interpreting pooled totals. |
| `citationAnswers` | Eligible search answers with nonempty provider citation annotations and attributable domains. Empty or missing metadata and unresolved redirect domains leave citation coverage uncertain. |

A generated URL shows what the model wrote. A retrieval tells you what the provider fetched. A citation links a source to the answer. A verified citation additionally reached the tracked domain during verification. Verification alone cannot tell you whether a source supported a claim or a person visited the page. Inspect `matchesPage` for a requested URL. Use `search.ai-referrals` for analytics evidence and the CRM reports for qualified pipeline.

## Did the citation reach the requested page?

The address matters when two products live at the same path. I tested a fictional store where one answer cited `/item?id=2` and the target was `/item?id=1`. Both pages answered successfully on the same host. The brand had a verified domain citation. The first product received no credit for that answer.

Use an existing saved run first. A fresh check needs explicit approval for paid searches and destination requests. Set `domain`, a public `page` on that domain, `mode` to `search` and `verifyCitations` to true. Preview costs with `estimateOnly` first. Keep sensitive values out of the URL. The original snapshot can contain full addresses. To review an existing run offline replace the sample ID.

```sh
gwg-seo reports run ai.visibility-score --params '{"snapshot":"snapshot-1797123456789-abcd1234"}'
```

The page check uses the final address after allowed redirects. Host case and default ports normalize. Fragments stay out of the HTTP request. Scheme, host including www, nondefault port, case-sensitive path, trailing slash and query string still matter. A tracking parameter can prevent a match unless a redirect removes it. A canonical declaration alone cannot establish the same destination.

I tested five simulated search answers using a local server.

| Answer | What the check observed | How I counted it |
| --- | --- | --- |
| 1 | The other product answered successfully. | One other. |
| 2 | A direct citation and a redirect both reached the requested page. | One matched answer. |
| 3 | The other product loaded, but a second citation returned 404. | Unresolved. |
| 4 | The robots policy disallowed verification. | Unresolved. |
| 5 | Citation metadata was missing. | Unresolved. |

The report returned `expected` 5, `matched` 1, `other` 1 and `unresolved` 3. The rate stayed null. When I limited the same test to the first two complete answers the rate was 0.5. Each planned search-enabled model answer counts once. Separate Google results and model-only calls stay outside this denominator. One confirmed target is enough for a positive observation. An unmatched answer needs attributable citations and resolved brand candidates. Incomplete attempts and unsupported negatives stay unknown.

When reusing compatible saved evidence the report recomputes the page comparison locally from citation annotations, HTTP statuses and final addresses. It leaves the original file in place. A missing `pageVerification` means the run lacks a usable target or verification context. Check the original settings and dates. The check cannot authenticate an edited snapshot, confirm a factual claim or count a referral.

## Read the scorecard

```sh
gwg-seo reports run ai.visibility-score --params '{"snapshot":"snapshot-123-example"}'
```

In the four-answer fixture, Acme appeared in two answers. Only one answer cited its domain. The brand’s mention rate was 0.5 and its domain citation rate was 0.25. The first Acme citation appeared first in that answer, so `averageCitationPosition` was 1. The number refers to the order of distinct cited URLs in the provider evidence. Mention position separately describes the order of tracked names in the text.

A second fixture had one Acme citation in two answers. The other answer had no citation annotations. The scorecard showed `observedCitations: 1`, `citationAnswers: 1` and `citationRate: null`. You can report one observed citation. You cannot infer that the other answer contained zero citations. The same rule applies when a provider omits all retrieval metadata. If verification lacks an attributable citation set, the verification fields stay null.

A third fixture requested three answers. One returned without evidence of a search, one search answer mentioned Acme and one call failed. Acme appeared in the sole eligible answer. The scorecard showed a rate of 1 with an included count of 1. The incomplete group received no priority score. Repeat the missing samples before proposing an edit.

### Copy this scorecard prompt

> Use @getwickedgrowth/seo to run ai.visibility-score on my existing snapshot ID. Ask for the ID if missing. Report expected, received and eligible answers by provider where available. Separate text mentions, attributable citations and verified destinations. Show each rate with its denominator and identify withheld rates. Treat model-only observations separately from search. Do not run fresh provider calls, spend money or assume referral traffic.

## Decide which prompt to investigate

Assign relative business priority before reviewing the results. For example, use a higher weight for prompts that match questions on qualified sales calls. Use a consistent scale and keep a record of why you chose it. The report accepts up to 25 distinct exact prompt texts with numeric values from 0 through 1,000,000,000. It trims outer whitespace, preserves case and rejects duplicate or unknown prompts. An explicit zero remains zero. A missing weight stays null. The report never sends these weights to model providers or adds them to the reusable answer snapshot. A saved analysis can include them.

```sh
gwg-seo reports run ai.competitor-gaps --params '{"snapshot":"snapshot-123-example","promptValues":[{"prompt":"Explain project tracking.","value":4},{"prompt":"Compare project tracking vendors for procurement.","value":100}]}'
```

### Did the question supply the answer?

I scored two fictional replies with 100 points per question. The combined scorecard gave each company half the votes. Only one question let the assistant introduce either company without a cue.

| Question | Reply | Group | Discovery points | Comparison points |
| --- | --- | --- | ---: | ---: |
| Which scheduler handles shared calendars? | Try Acme. | neutral | 0 | unknown |
| What are the best alternatives to Rival? | Rival is one option. Try a local calendar instead. | competitor | unknown | 100 |

I kept the second reply for comparison. The answer repeated Rival without recommending a specific alternative. Before changing a page, I would ask which scheduler handles the same shared calendars and collect repeated answers. One reply cannot establish a stable lead.

Read `promptBreakdown.questions` for the tracked names detected in each question. Groups cover neither name, your brand, a competitor, or both. Configured domains count too. Neutral means no literal tracked match. An alias, an untracked company or a loaded question can still influence the answer. Compare providers separately in `promptBreakdown.groups`. Three eligible replies out of four planned leave the group share unknown. Four eligible replies without a single tracked mention give a mention rate of zero and no share denominator.

Neutral pairs appear first in `commercial.opportunities` and can receive `priorityPoints`. Named pairs receive only `comparisonPoints`. A zero is a measured result or a supplied zero weight. A null can indicate missing samples, no weight or an inapplicable column. The overall scorecard continues to include eligible answers from every group. Use `neutralAnswers` and `namedAnswers` to check a publisher's exposure before considering outreach.

### Calculate points for a neutral question

Both reports accept `promptValues` and return `commercial.opportunities`. Rescore the same snapshot to compare business priorities without paying for another run.

| Fixture prompt | Competitor-only text mentions | Competitor-only domain citations | Supplied value | Priority points |
| --- | ---: | ---: | ---: | ---: |
| Compare project tracking vendors for procurement. | 0 of 2 | 1 of 2 | 100 | 50 |
| Explain project tracking. | 2 of 2 | 1 of 2 | 4 | 4 |

In the first row both answers mentioned Acme. One cited Rival’s pricing and an independent comparison, and the other cited Acme’s guide. A list of missing brand mentions would overlook this prompt. Read the competitor pricing source alongside Acme’s page. Check whether each page supplies the same plan restrictions, purchase terms and evidence before suggesting an edit.

For each prompt and provider, the tool multiplies your value by the larger measurable gap rate. The first row earned `100 × max(0, 0.5) = 50`. The second earned `4 × max(1, 0.5) = 4`. Taking the larger rate keeps the same answer from accumulating two separate penalties. It also means the result can understate the combined reach of different kinds of gaps. Inspect both component rates. The calculation uses unrounded rates, displays rates to three decimal places and rounds points to four places. These unitless points estimate review priority. They carry no interpretation as expected revenue, traffic, conversion probability or causal lift.

A pair requires all planned sample numbers. A citation gap rate also requires domains for every tracked entity and attributable citation evidence across the entire pair. When only the mention gap is measurable, the priority uses that rate alone. Within each section, rows without supplied weights follow scored rows, ordered by the strongest measurable gap rate. Read `mode`, `complete` and `citationAnswers` before comparing rows. A complete single sample can still be highly variable.

### Compare a parent domain with a product subdomain

I simulated a response that named Acme but cited only `docs.pro.acme.example`. I configured Acme on `acme.example` and Acme Pro on `pro.acme.example`. The citation went to Acme Pro. A 35-point question earned 35 discovery points from the citation gap even though the text mentioned Acme. Verification skipped the competitor address. If an Acme link redirects to the tracked product host, inspect the original annotation and leave the parent destination unverified.

In `ai.citations`, a rival subdomain stays out of the parent page list and the GA4 referral join. Check the tracked definitions before comparing weeks. A different name, host or matching rule can change eligibility. A mixed week or uncertain older name match cannot establish a drop. Review [the four-reply example](manual-answers.md#separate-a-product-from-its-parent-brand) to see why.

### Investigate publishers without overstating the evidence

The original `gaps` list focuses on individual answers that omitted the brand in text and had no observed brand citation. Read `citationEvidenceAvailable` before interpreting those omissions. The commercial table also detects cases where the brand appeared in text yet only competitors received domain citations.

`citedSources` covers either kind of gap. In the fixture, one answer linked to two articles on `reviews.example`. Two other answers cited that publisher once each. Its total was three answers. A retrieved result without an annotation and a URL written only in model text both stayed out. Tracked domains and their subdomains are excluded. Supply every company domain before assuming a source is independent.

The list retains up to 50 domains and three examples per domain. Each example identifies the prompt, provider, sample and first citation position. Direct URLs omit queries and fragments and are withheld if longer than 512 characters. Redirect destinations can rely on provider labels. Check the original citation and actual publisher manually. A domain appearing in the same answer as a rival does not prove that its article recommended the rival. Confirm relevance, editorial accuracy and ownership before considering outreach. These reports never contact a publisher.

### Copy this opportunity prompt

> Use @getwickedgrowth/seo to run ai.competitor-gaps on my saved snapshot. Use only my exact prompt texts and supplied promptValues. Leave missing values unweighted. Separate named comparisons from neutral questions. If no complete neutral pair has positive priorityPoints, say so. Otherwise show the highest-priority complete neutral prompt/provider pair, both gap rates, the calculation and one evidence reference. Distinguish competitor-only citations from missing brand mentions. Give me one verification step and flag uncertain attribution. Do not contact publishers, make edits or start paid calls.

## Check movement around a website update

```sh
gwg-seo reports run ai.prompt-changes --params '{"snapshot":"snapshot-123-example","changedAt":"2026-03-02T00:00:00Z"}'
```

The fixture had a March 1 baseline, a March 2 deployment, a March 3 run and a selected March 4 run. The comparison used March 1 because it was the nearest matching saved run strictly before the deployment. Both earlier answers mentioned Acme and neither later answer did. The mention-rate change was −1. The later answers had no citation annotations, so the report withheld the citation delta and reported no citation loss.

The report scans up to 500 recent snapshot IDs. It recomputes rates from raw evidence to avoid carrying forward older missing-data assumptions. `promptSetKey` keeps distinct configurations apart. Each compared prompt/provider pair must have its full sample count and a matching returned model and mode. If a model version changes or samples are missing, `comparable` becomes false and deltas remain null. Entirely missing pairs appear in `changes.missingPairs`. A gain or loss crosses zero in comparable groups. A large-move flag requires at least three answers per period, two stable groups and an absolute mention-rate change of at least 0.5. A group with a mention rate from 0.2 to 0.8 inclusive is unstable when it contains two or more samples.

The timestamps describe saved runs. Verify that the sampling windows actually fell on opposite sides of deployment. Review changes to source pages, model behavior and other launches before drawing conclusions. This before/after comparison cannot isolate a deployment’s effect or establish statistical significance.

### Copy this change-review prompt

> Use @getwickedgrowth/seo to run ai.prompt-changes offline with my selected snapshot and deployment timestamp. Show both snapshot times, whether the comparison brackets the release, sample counts and model consistency. Separate mention and citation changes and explain each withheld delta. Identify missing pairs and propose the next verification. Avoid causal claims and make no paid calls.

## Reproduce the examples

```sh
npm run build
node --test test/ai-commercial.test.mjs
```

The local suite covers weighted and unweighted prompts, duplicate and unknown weights, paid-call gates, distinct publisher counts, absent search or citation evidence, incomplete schedules, verification uncertainty and changes around a deployment.
