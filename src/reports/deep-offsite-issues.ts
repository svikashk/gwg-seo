import type { IssueEntry } from './shared.js'

/** Finding codes emitted by deep-offsite reports, for site.finding-guide. */
export const issues: IssueEntry[] = [
  {
    code: 'citation-lost',
    meaning:
      'A page on your domain was cited in earlier saved AI runs but not in the latest one.',
    whyItMatters:
      'Losing citations for prompts you used to win can signal a competitor page or a page change.',
    verify:
      'Re-run the same prompts several times; check recent edits to the page and which URLs are now cited.',
    falsePositives:
      'Run-to-run randomness, different providers or prompt sets between runs.',
  },
  {
    code: 'competitor-cited-instead',
    meaning:
      'For a tracked prompt, AI answers cited a competitor URL and none of your pages.',
    whyItMatters:
      'Those competitor pages are what assistants currently treat as the source for that question.',
    verify:
      'Read the cited competitor pages and compare their direct answers with your closest page.',
    falsePositives:
      'Prompts outside your offering; small samples where one run decides the outcome.',
  },
  {
    code: 'cited-not-referred',
    meaning:
      'A matching GA4 row explicitly reported zero sessions from a recognized assistant source for a cited page. Missing rows do not qualify.',
    whyItMatters:
      'A citation alone cannot tell you whether anyone clicked. The source, link and reporting window need separate checks.',
    verify:
      'Open the original citation and check its destination. Review the date range and referral channels. Keep direct traffic unattributed.',
    falsePositives:
      'Assistant clicks often arrive without a referrer and count as direct traffic.',
  },
  {
    code: 'referring-domains-net-loss',
    meaning:
      'More referring domains were lost than gained over the last few months.',
    whyItMatters:
      'A shrinking link profile can reduce authority and discovery over time.',
    verify:
      'Run links.lost for the period and check whether lost links pointed to pages that now error or redirect.',
    falsePositives:
      'Index recrawl timing, removed spam links, and sites that disappeared entirely.',
  },
  {
    code: 'lost-link-broken-target',
    meaning:
      'Backlinks were lost and the page they pointed to now returns 404 or 410.',
    whyItMatters:
      'A redirect or restored page can recover the value of those links and fix a dead end for visitors.',
    verify:
      'Confirm the 404 in a browser, then redirect to the closest live replacement or restore the page.',
    falsePositives:
      'Pages removed on purpose with no replacement, or temporary outages during the probe.',
  },
  {
    code: 'link-gap-domain',
    meaning: 'A site links to several of your competitors but not to you.',
    whyItMatters:
      'Sites that already cover your category are the most likely to link to you as well.',
    verify:
      'Open the linking pages to see why competitors are referenced and whether your content fits.',
    falsePositives:
      'Partner, customer, or paid placements that are specific to the competitor.',
  },
  {
    code: 'ai-overview-not-cited',
    meaning:
      'Google showed an AI Overview for the keyword and did not cite your domain.',
    whyItMatters:
      'AI Overviews sit above organic results and take attention from pages that are not cited.',
    verify:
      'Search the keyword in the same market and read what the cited pages answer that yours does not.',
    falsePositives:
      'AI Overviews vary by user, location, and time; one fetch is a sample.',
  },
  {
    code: 'share-of-voice-down',
    meaning:
      'A topic visibility score fell by at least 10 points across adjacent weeks with matching samples.',
    whyItMatters:
      'The change identifies a topic to investigate. Each score can use rankings alone, AI answers alone or both.',
    verify:
      'Check which component dropped and whether the same keywords and prompts were measured both weeks.',
    falsePositives:
      'Overlapping reporting windows, different daily conditions or a small sample of variable answers.',
  },
]
