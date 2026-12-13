# Did we lose a citation or lose a sample?

Start with saved search runs. Use `gwg-seo snapshots list` to find two IDs from the same prompt set, providers, models, sampling plan and domains. Replace both example IDs below. Leave fresh sampling off. This review uses the local store and makes no model requests.

```sh
gwg-seo reports run ai.citations --params '{"snapshots":["snapshot-123-earlier","snapshot-456-later"]}'
```

## Read the denominator first

1. Compare each run's `expectedSearchAnswers` with `eligibleCitationAnswers`. Check failures, excluded answers and duplicates. An answer needs evidence of search and provider citation metadata. A URL printed in prose or returned only as a search result does not count.
2. Read `summary.trendsComparable` before interpreting a page's `perRun`. A zero there counts observed annotations in the available answers. A missing response could explain that zero. With just one run or an incomplete series, leave change unknown and review the missing samples.
3. Compare `timesCited` with `verifiedAnswers`. In the local test, two eligible answers cited the templates page. Only one included a successful destination check. I counted two citations and one verified answer. I still needed to read the page to check whether it supported the claim.

## Did the same product keep its citation?

In a simulated store, the first answer cited `/item?id=1` and the second cited `/item?id=2`. Both destinations resolved. I needed to decide whether to review the first product or the whole catalog. I ran this local check with the public product address and two saved snapshots.

```sh
gwg-seo reports run ai.citations --params '{"domain":"store.example","snapshots":["snapshot-a","snapshot-b"],"targetPage":"https://store.example/item?id=1"}'
```

| What I checked | First run | Second run | Interpretation |
| --- | --- | --- | --- |
| An answer cited the host and path | 1 | 1 | `pathTrend` was flat. |
| A verified destination matched product 1 | 1 | 0 | `targetVerification.trend` was lost in these samples. |
| A checked answer resolved elsewhere | 0 | 1 | I compared the two product pages before proposing an edit. |

Each entry of `targetVerification.perRun` lines up with `runs`. One planned search answer earns at most one match. A match needs an attached source and a successful check of its final HTTP address, including scheme, host, trailing slash and query. Fragments drop out. A complete set of resolved brand candidates with no match counts as `other`. Missing or conflicting evidence leaves the answer unresolved and the trend unknown. A single complete run has no comparison. Otherwise the latest count is compared with the earlier mean. Repeat the same questions before treating a sample change as persistent.

Use only a public URL with ordinary ports, no credentials and no private identifiers. `targetPage` works with saved answers only. It makes no destination request. The ledger omits parameter values. The original saved answer can contain its source addresses. Keep that file local.

The path groups fold www, scheme and trailing slash variants. The grouping assumes that ref, gclid, fbclid, msclkid and utm_source, utm_medium, utm_campaign, utm_content, utm_term and utm_id are tracking tags. Other or repeated keys can select content. Check `summary.ambiguousPaths` and each row's `ambiguousQuery`. For those rows `trend` stays unknown even if the broader `pathTrend` is measurable. Use the exact comparison when a tracking tag or alias changes the page on your site.

## What if a page had citations and no sessions?

After obtaining permission to read GA4, add the numeric `property` and explicit `startDate` and `endDate` to measure a window. The join uses recognized assistant sources, the Referral or AI Assistant channel and the landing host and path. It cannot relate a session to an individual prompt. A paid visit tagged with an assistant host may appear in the broader source totals of `search.ai-referrals` and stay out of this join.

| Observation | Decision |
| --- | --- |
| `aiReferralSessions` is null | The join supplied no comparable count. Check `referrals.unmatchedCitations` when available, host, date window, channel and reporting limits. |
| Seven sessions landed on `/item?id=3` | I kept seven observed sessions in `referrals.withheld`. Neither cited product earned referral credit. GA4 can also omit query strings from landingPage. |
| GA4 withholds rows or omits its total | Inspect the returned counts under `referrals.withheld` with reason `partial-ga4`. Shorten the window and check coverage before comparing. Only 100 withheld groups are listed. |
| An explicit zero on a complete read | Check the citation target, page accessibility and referral handling. A visitor can arrive without a referrer. |
| Sessions without a sampled citation | Review the landing page and the prompt set. Other questions, past answers and shared links remain possible. |
| A cited page gained sessions | Compare landing paths and dates. Record the two observations separately. The report cannot identify which answer sent a visitor. |

Reproduce the examples with `npm run build` and `node --test test/deep-offsite.test.mjs test/citation-target.test.mjs test/citation-referrals.test.mjs`. These are simulated responses. They establish counting and fallback behavior without validating any paid provider.

## Prompt to copy

> Use @getwickedgrowth/seo locally. Compare two saved ai.citations runs with the same settings. Report eligible and expected samples, provider citations and successful destination checks separately. For a product, ask for a public targetPage and compare targetVerification.perRun to the path totals. Explain any withheld trend. Ask before reading GA4. Distinguish missing paths from explicit zeros and give me one check I can perform on the cited page. Keep paid sampling off.
