import type { IssueEntry } from './shared.js'

/** Finding codes emitted by deep-search reports, for site.finding-guide. */
export const issues: IssueEntry[] = [
  {
    code: 'agent-traffic-dominant',
    meaning:
      'At least half the observed impressions came from queries with agent-like patterns.',
    whyItMatters:
      'Low clicks can raise the diagnostic score. Compare the wording-only result before interpreting a change in CTR.',
    verify:
      'Spot-check the top agent queries, then rerun growth reports with audience "human".',
    falsePositives:
      'Long, specific human queries (common in B2B) can score as agent; review the uncertain list.',
  },
  {
    code: 'agent-research-page',
    meaning:
      'At least 80% of this page’s observed impressions came from queries with agent-like patterns.',
    whyItMatters:
      'The wording can suggest useful research questions. It cannot identify who searched, prove a crawler fetched the page or establish a citation.',
    verify:
      'Check that facts, prices and dates on the page are current and present in the raw HTML.',
    falsePositives:
      'Pages targeting long-tail question queries can look agent-heavy with human visitors.',
  },
  {
    code: 'topic-thin',
    meaning:
      'A topic with real impressions is served by a single page that ranks beyond position 10.',
    whyItMatters:
      'One weak page rarely captures a whole topic; supporting content and links can help.',
    verify: 'Compare that page with the top results for the topic queries.',
    falsePositives:
      'Narrow topics where one page is the right answer and position is limited by competition.',
  },
  {
    code: 'topic-without-page',
    meaning:
      'Queries in a topic land on pages whose URLs do not match the topic words.',
    whyItMatters:
      'Demand without a dedicated page is usually the clearest content gap.',
    verify:
      'Search the topic queries and read the ranking page to see whether it covers the topic.',
    falsePositives:
      'Pages with opaque URLs (IDs, short slugs) that do cover the topic; homepage-intent queries.',
  },
  {
    code: 'topic-split',
    meaning: 'Two or more pages each take 20%+ of a topic’s impressions.',
    whyItMatters:
      'Split signals can keep every page from ranking as well as one clear owner.',
    verify:
      'Compare the intent of the competing pages and the queries each one receives.',
    falsePositives:
      'Distinct intents inside one topic (guide vs pricing) can legitimately need separate pages.',
  },
]
