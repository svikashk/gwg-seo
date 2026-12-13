# Check whether the AI scorecard counted the right answers

I started with one question and two fictional Copilot replies. Both named Rival. Only one named Acme. That gave Acme one mention in two answers, and one of the three mentions across both companies. A reviewer could agree with both decisions even though the answers differed.

## 01 / Save the evidence locally

From the source checkout after `npm run build`, use the fictional exercise below. For a real review, use an authorized existing snapshot or replace the file with a sanitized private JSON download from the [AI visibility tracker](https://www.getwickedgrowth.com/seo/tools/ai-visibility-tracker/). Keep private text out of chat, shell arguments and public shares. The standard CLI command after installation is `gwg-seo`.

```sh
node dist/cli.js reports run ai.prompt-run --params-stdin --save < docs/captured-answers.json > answers.json
```

Copy the snapshot ID printed on the error stream. Choose a seed and size before you inspect the answers. Keep them fixed for this review. Run these commands in a private working directory with the built checkout available. Replace the value of SNAPSHOT with the ID from your run.

```sh
export SNAPSHOT=snapshot-replace-with-your-id
node -e 'console.log(JSON.stringify({snapshot:process.env.SNAPSHOT,review:{seed:"quarterly-check",size:20}}))' > draw.json
node dist/cli.js reports run ai.visibility-score --params-stdin --format csv < draw.json > review.csv
```

The review requires one saved `ai.prompt-run` or `ai.prompt-changes`. It accepts a size from 1 to 50 and never calls a provider. The two-answer file returns two rows even when the request asks for 20. The JSON scorecard has a `review.groups` breakdown of scheduled, eligible and selected answers per provider. Check which providers actually made the draw.

## 02 / Review the answers before looking at the score

Give the reviewer the CSV and access to the original authorized evidence. The sheet omits automated predictions. The reviewer still sees the prompt, model, provider and excerpt. Keep each row ID intact and use its prompt, provider and attempt number to locate the original. An excerpt can stop after 600 UTF-16 code units. A false or blank `excerptComplete` calls for the original text. If you cannot make a decision, leave the cell blank.

| Column | true | false | Blank |
| --- | --- | --- | --- |
| mentioned | The answer contains the tracked name or domain as a distinct term | The complete text contains neither | Missing context or ambiguous identity |
| cited | A provider annotation attached the brand domain or its subdomain to the answer | The recorded annotations are attributable and only point elsewhere | Missing source metadata, an unresolved source or a pasted answer |

For the exercise I marked attempt one true and attempt two false under `mentioned`. I left both citation cells blank. The link in the second answer was pasted text. I could not establish what a provider attached. The tool compares the brand decision only. A mention can be negative. A citation can point to an irrelevant source. Use `ai.fact-check` with a dated reference for disputed claims, and confirm that the original passage supports the claim separately.

## 03 / Return the decisions

Save the completed worksheet as UTF-8 CSV. Keep all the other columns intact or supply just `id,mentioned,cited`. A partial worksheet is acceptable. Do not merge sheets from separate snapshots. The following command reads the CSV locally.

```sh
node -e 'const fs=require("node:fs"), p=JSON.parse(fs.readFileSync("draw.json","utf8")); p.review.labelsCsv=fs.readFileSync("review.csv","utf8"); console.log(JSON.stringify(p))' | node dist/cli.js reports run ai.visibility-score --params-stdin > checked.json
node -e 'const r=require("./checked.json").data.review; console.log(r.groups,r.mentions,r.citations)'
```

The library and local MCP use the same inputs. You can supply `review.labels` instead of `review.labelsCsv`. Each label takes the original `id` and two fields, `mentioned` and `cited`, each a boolean or null. An unknown or repeated ID stops the review. Ask the account owner before saving snapshots or passing any private data to an agent.

I got two agreements in two mention comparisons and zero measurable citations. I changed just the second mention label to true. The result had one disagreement and one false negative relative to that label. I used `disagreementsById` to find the source row. A disagreement can also mean the reviewer misread the answer.

| Field | How I interpret it |
| --- | --- |
| unmeasured | The software had no eligible evidence for this signal, regardless of the label. |
| missing | The signal was measurable but the worksheet omitted this ID. |
| abstained | The reviewer supplied the ID but left this measurable decision blank. |
| compared | The reviewer and software both returned a decision. These four groups sum to the number selected. |
| accuracy | Agreements divided by compared decisions. Check the denominator first. |
| precision and recall | True positives divided by software positives and reviewer positives respectively, within compared rows. A zero denominator gives null. |

## 04 / Repeat the larger test without paying for answers

```sh
node scripts/benchmark/answer-review.mjs
```

I built the test with ten fictional prompts, three attempts and four provider response formats. All 120 complete replies carried attributable citations. The fixture produced 64 mentions and 60 brand citations. Across 40 question and provider pairs, 24 varied in whether they named the brand. In a second pass I lost four responses, clipped four and removed search evidence from four. The scorecard kept 108 usable replies and only 104 with usable annotations. It withheld the overall citation rate. The script checks generated URLs and retrieved sources separately. It has no verified fetch or traffic data.

The draw orders eligible slots by SHA-256 of the method version, seed, prompt set key, question, provider and repetition number. It takes up to the requested size without replacement. Identical wording on different attempts stays eligible. The review IDs also bind the snapshot, size and answer evidence. The same schedule and seed favor the same slots across periods. Rotate a precommitted seed for a fresh draw. Samples are pooled across providers, so a small draw can miss a provider. Empty, incomplete and unobserved search attempts stay outside the draw. Repeating the exercise cannot recover those observations.

The benchmark uses scripted decisions and provider fixtures. It checks accounting, selection and scoring. It gives no estimate of real assistant visibility or human agreement.

## Copy this prompt

> Use @getwickedgrowth/seo locally. Ask for my saved AI snapshot, sample size and a seed before reading answers. Prepare a private review sheet with ai.visibility-score. Wait for my labels. Show how many attempts were planned, usable, selected, unmeasured, missing, undecided and compared for each signal. Identify disagreements by row ID. Keep answer mentions, attached citations, fetched pages and referral traffic separate. Do not contact providers or share private text.
