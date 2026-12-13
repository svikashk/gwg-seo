# Did we lose a citation or lose a sample?

Start with saved search runs. Use `gwg-seo snapshots list` to find two IDs from the same prompt set, providers, models, sampling plan and domains. Replace both example IDs below. Leave fresh sampling off. This review uses the local store and makes no model requests.

```sh
gwg-seo reports run ai.citations --params '{"snapshots":["snapshot-123-earlier","snapshot-456-later"]}'
```

## Read the denominator first

1. Compare each run's `expectedSearchAnswers` with `eligibleCitationAnswers`. Check failures, excluded answers and duplicates. An answer needs evidence of search and provider citation metadata. A URL printed in prose or returned only as a search result does not count.
2. Read `summary.trendsComparable` before interpreting a page's `perRun`. A zero there counts observed annotations in the available answers. A missing response could explain that zero. With just one run or an incomplete series, leave change unknown and review the missing samples.
3. Compare `timesCited` with `verifiedAnswers`. In the local test, two eligible answers cited the templates page. Only one included a successful destination check. I counted two citations and one verified answer. I still needed to read the page to check whether it supported the claim.

## What if a page had citations and no sessions?

After obtaining permission to read GA4, add the numeric `property` and explicit `startDate` and `endDate` to measure a window. The join uses recognized assistant sources, the Referral or AI Assistant channel and the landing host and path. It cannot relate a session to an individual prompt. A paid visit tagged with an assistant host may appear in the broader source totals of `search.ai-referrals` and stay out of this join.

| Observation | Decision |
| --- | --- |
| `aiReferralSessions` is null | The join supplied no comparable count. Check `referrals.unmatchedCitations` when available, host, date window, channel and reporting limits. |
| An explicit zero on a complete read | Check the citation target, page accessibility and referral handling. A visitor can arrive without a referrer. |
| Sessions without a sampled citation | Review the landing page and the prompt set. Other questions, past answers and shared links remain possible. |
| A cited page gained sessions | Compare landing paths and dates. Record the two observations separately. The report cannot identify which answer sent a visitor. |

Reproduce the examples with `npm run build` and `node --test test/deep-offsite.test.mjs`. These are simulated responses. They establish counting and fallback behavior without validating any paid provider.

## Prompt to copy

> Use @getwickedgrowth/seo locally. Compare two saved ai.citations runs with the same settings. Report eligible and expected samples, provider citations and successful destination checks separately. Explain any withheld trend. Ask before reading GA4. Distinguish missing paths from explicit zeros and give me one check I can perform on the cited page. Keep paid sampling off.
