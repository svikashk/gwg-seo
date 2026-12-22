import type { IssueEntry } from './shared.js'

/** Finding codes emitted by ai.buyer-test, for site.finding-guide. */
export const issues: IssueEntry[] = [
  {
    code: 'buyer-answer-javascript',
    meaning:
      'A buyer question is answered only after JavaScript runs, or the answer comes from a third-party script.',
    whyItMatters:
      'Many AI agents read the server response without running scripts, so they miss the fact.',
    verify:
      'Compare view-source with the rendered page and search both for the fact.',
    falsePositives:
      'Agents that drive a full browser can read it. Server output can also differ by location or user agent.',
  },
  {
    code: 'buyer-answer-blocked',
    meaning:
      'The page that should answer a buyer question refused the request, or robots.txt disallows AI agents that fetch pages for people.',
    whyItMatters: 'An agent that cannot open the page cannot use its facts.',
    verify:
      'Check robots.txt for the listed agents and review firewall logs for verified AI crawler requests.',
    falsePositives:
      'A bot wall can refuse this checker while allowing verified AI crawlers.',
  },
  {
    code: 'buyer-answer-conflict',
    meaning:
      'Two of your own sources give different prices for the same plan name and currency.',
    whyItMatters:
      'An agent may quote either value, including the outdated one.',
    verify: 'Open both sources and compare the plan, period and currency.',
    falsePositives:
      'Regional prices, promotions, or one plan name used by two products.',
  },
  {
    code: 'buyer-answer-missing',
    meaning:
      'The checker found no answer to a buyer question on the pages it read. This is an unknown, not proof of absence.',
    whyItMatters:
      'An agent following the same links would probably come back without an answer or use a third-party source.',
    verify:
      'Look for the fact on your site, then check that a clearly named page linked from the homepage states it in text.',
    falsePositives:
      'Facts on pages the checker did not reach, in images without alt text, in PDFs, or in a language other than English.',
  },
  {
    code: 'buyer-answer-withheld',
    meaning: 'The site asks buyers to contact sales for this fact.',
    whyItMatters:
      'An agent comparing vendors can only report that the fact is not public.',
    verify:
      'Confirm that withholding it is intentional. A starting price or a pricing model is enough for a shortlist.',
    falsePositives:
      'A price published on a page the checker did not reach, or shown only after JavaScript runs.',
  },
  {
    code: 'buyer-answer-buried',
    meaning:
      'The fact exists, but keyword ranking of your own passages puts it below the third result for the question.',
    whyItMatters:
      'Systems that retrieve a few passages per question can pick a passage without the fact.',
    verify:
      'Read the higher-ranked passages. Put the fact in a section whose heading matches the question.',
    falsePositives:
      'Real systems use different retrieval methods. This is a repeatable proxy, not a prediction.',
  },
]
