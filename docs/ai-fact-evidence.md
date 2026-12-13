# Review brand facts in a saved AI answer

A comparison page says a rival operates in London. The AI answer mentions your company in the same sentence. Does that mean the answer put your office in London? Read the subject and the verb before you count the match.

Use `ai.fact-check` with a saved `ai.prompt-run` or `ai.prompt-changes` snapshot and a dated record of what was true when the answer ran. The report compares text offline. It never fetches the reference in `source` or sends your facts to a provider.

## Run a local review

Replace the sample ID with your snapshot ID. Acme, its facts and the example sources below are fictional.

```sh
GWG_SEO_TELEMETRY=0 gwg-seo reports run ai.fact-check --params '{
  "snapshot": "snapshot-123-example",
  "facts": [
    {"claim":"Based","keywords":["based","headquartered"],"correct":"London","source":"Company profile, 2026-10-02"},
    {"claim":"CEO","correct":"Zoë","source":"Leadership page, 2026-10-02"},
    {"claim":"Founded","correct":"2021","source":"Company history, 2026-10-02"}
  ]
}'
```

Supply one to 20 facts. Give each a short label and the expected value. Put alternative ways to name the relationship in `keywords` if the label alone misses relevant sentences. Use up to ten terms. A broad keyword like the brand name can pull in sentences about unrelated products. Keep personal and confidential data out of snapshots and exported reports.

## Read the sentence behind the verdict

I checked these fictional passages in local tests. The first five use the location fact.

| Captured answer | Verdict | What to check |
| --- | --- | --- |
| Acme is based in London. | supported | The answer made a direct claim. Confirm the dated company profile still says London. |
| Acme wasn’t based in London. | unclear | The sentence denies the location in the past. Check which date the question concerned. |
| Is Acme based in London? | unclear | A repeated question supplies no answer. Look for the response in the original sample. |
| Unlike Acme, Rival is based in London. | unclear | London belongs to Rival. Leave this out of your count of positive matches. |
| Acme is based in Paris and has clients in London. | unclear | Check Paris against the reference yourself. A client location says little about an office. |
| Zoë is the CEO of Acme. | supported | The role connects the two names even though the person appears first. |
| Acme was founded in 2020. | contradicted | The expected year was 2021. Check whether the answer described incorporation, launch or the first sale. |

A text mismatch stays `unclear`. The checker cannot decide whether two different place names or job titles mean the same thing. It looks for a literal phrase with word boundaries and a short, direct relationship to the brand. It recognizes common English connectors, negations, denials and uncertainty. It can miss paraphrases, complex sentences and other languages. A direct match can still mislead when context changes in the next sentence.

Numeric values need comparable units. For example, 29 CAD per month and 29 USD per month produce `unclear`. An answer with both a comparable match and a comparable mismatch returns `mixed`. Check which plan each passage describes. A mismatch flags a possible error for review. Only the reviewer can confirm a factual error against the reference.

## Check coverage before acting

Read `data.answers` for the number of complete answers. Each fact has its own `counts`. An answer without the brand gets `brand-not-mentioned`. An answer that mentions it but has no assessable candidate can get `not-stated`. Neither tells you the claim was false.

The report checks up to ten brand sentences per complete answer, each capped at 400 characters. Older snapshots may contain only excerpts. Each fact shows at most five answer examples with up to five candidate sentences each. Check `omitted` for additional answer examples. Inspect the original snapshot when evidence is missing or when another statement in the answer might change the reading. A supported text match provides no evidence of search retrieval, a verified citation or a customer visit.

## Copy into your agent

> Use @getwickedgrowth/seo locally to run ai.fact-check on my existing saved snapshot. Ask for the snapshot ID and dated facts if missing. Use the supplied values and source labels only. Keep telemetry off, avoid external requests and skip all paid runs. For each fact show the complete-answer count, verdict counts, omitted evidence count and the exact sentence with provider, prompt and sample number when available. Check who each statement describes, what date and plan it concerns and whether it is a question or denial. Flag possible factual errors for human review. Keep unsupported conclusions separate from observed answer text. Make no edits or outreach.
