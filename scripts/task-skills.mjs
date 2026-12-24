// Narrow tasks people ask for by name. Each runs a few reports in order and ends
// in one deliverable. `parent` is the wider skill in build-skills.mjs.
// name: { parent, description, opening, steps: [[what to learn, report id]], reading, deliver }
export const TASKS = {
  'llms-txt-writer': {
    parent: 'ai-crawler-access',
    description:
      'Write, validate or update an llms.txt file for a website. Use when someone asks to create llms.txt, check an existing one, or find sections it leaves out.',
    opening:
      'Check for an existing file before drafting. An edited file should be improved, not replaced.',
    steps: [
      ['Does a file exist, and do its links work?', 'ai.llms-txt-check'],
      ['Which sitemap sections does it leave out?', 'ai.llms-coverage'],
      ['What would a first draft contain?', 'ai.llms-txt-draft'],
    ],
    reading:
      'The draft copies page titles and descriptions, so weak titles produce a weak file. No major assistant has promised to use llms.txt, so do not present it as a ranking or citation fix.',
    deliver:
      'Return the full llms.txt text, ready to save at the site root. List the entries you removed or reworded and why.',
  },
  'broken-link-fixer': {
    parent: 'website-seo-check',
    description:
      'Find broken links and images on a website and list the exact fix for each one. Use when someone asks for a broken link check, 404 cleanup or dead outbound links.',
    opening:
      'Start with the pages that earn visits or signups, then widen the crawl.',
    steps: [
      ['Which links and images fail, and on which page?', 'site.link-check'],
      [
        'Which live page could each broken internal URL point to?',
        'site.broken-url-redirects',
      ],
    ],
    reading:
      'Keep broken, redirected and blocked results apart. A 403 or 429 often means the other site refused an automated request, so open it in a browser before removing the link.',
    deliver:
      'Return a table with source page, broken target, status and replacement URL. Put internal links first. Write "remove" only when no replacement exists.',
  },
  'redirect-checker': {
    parent: 'site-move-check',
    description:
      'Trace where a URL redirects, hop by hop, and find chains, loops and temporary redirects. Use when someone asks where a link goes, why http or www does not resolve properly, or whether a 302 or 307 should be a 301 or 308.',
    opening:
      'Test the http, https, www and non-www forms of the address together. Problems usually sit in one of them.',
    steps: [
      [
        'Which hops does each form take, and where does it end?',
        'site.redirects',
      ],
      ['What does the server send at the final address?', 'site.http-headers'],
    ],
    reading:
      'A temporary redirect can be intentional, for example to a country page. Ask before recommending a permanent one, because browsers remember permanent redirects.',
    deliver:
      'Show each path as a chain of status codes and URLs. Then give the single rule change that sends every form to the final address in one hop.',
  },
  'robots-txt-review': {
    parent: 'page-not-indexed',
    description:
      'Review a robots.txt file and explain which crawlers may fetch which paths. Use when someone asks to check, write or debug robots.txt, or wants to allow search bots while blocking AI training bots.',
    opening:
      'Ask what the owner wants blocked and why. A rule can only be wrong against an intention.',
    steps: [
      ['What does the file say, and does it load?', 'site.robots'],
      ['Which crawler may fetch each important path?', 'site.bot-access'],
    ],
    reading:
      'robots.txt controls crawling. A blocked page can still be indexed from links, and a crawler must be able to fetch a page to see its noindex tag. A firewall can also block a crawler the file allows.',
    deliver:
      'Return a crawler by path table, then the smallest edit that matches the intention, as a before and after.',
  },
  'xml-sitemap-check': {
    parent: 'page-not-indexed',
    description:
      'Check or generate an XML sitemap and see whether Google has read it. Use when someone asks about sitemap errors, missing pages in a sitemap, wrong lastmod dates or sitemap submission.',
    opening: 'Read the live sitemap first, then what Google recorded about it.',
    steps: [
      ['What does the sitemap list, and is it valid?', 'site.sitemap'],
      ['Are lastmod dates believable?', 'site.freshness'],
      [
        'When did Google last read it, and with what errors?',
        'search.sitemaps',
      ],
      ['What would a clean sitemap contain?', 'site.sitemap-generate'],
    ],
    reading:
      'A valid sitemap helps discovery and does not force indexing. A generated file covers only the pages the crawl reached.',
    deliver:
      'List URLs to add and to remove with the reason for each. Attach the XML only if the user wants a replacement file.',
  },
  'hreflang-check': {
    parent: 'structured-data-check',
    description:
      'Validate hreflang tags on a multilingual or multi-country website. Use when the wrong country or language page appears in search, or someone asks about return links, x-default or language codes.',
    opening:
      'Get one example URL per language. Most errors repeat across a template.',
    steps: [
      ['Are codes valid, and does every version link back?', 'site.hreflang'],
      ['Does each version name itself as canonical?', 'site.canonicals'],
    ],
    reading:
      'A page whose canonical points to another language cancels its own hreflang. Fix canonicals before editing the tags.',
    deliver:
      'Return the corrected tag block for one page set, and name the template or plugin setting that should produce it everywhere.',
  },
  'domain-health-check': {
    parent: 'site-move-check',
    description:
      'Check a domain’s DNS, SSL certificate, age and email authentication records. Use when someone asks about SPF, DKIM, DMARC, certificate expiry or domain age, or before sending cold email from a domain.',
    opening:
      'These checks read public records only. They change nothing on the domain.',
    steps: [
      ['Are DNS, SPF, DKIM and DMARC records right?', 'site.dns'],
      ['Is the certificate valid for this host, and until when?', 'site.tls'],
      ['When was the domain registered?', 'site.registration'],
    ],
    reading:
      'DKIM can only be checked for selectors you name, so an unchecked selector is unknown. Correct records let mail be verified and do not promise inbox placement.',
    deliver:
      'Return the exact record to add or change, with host, type and value, and who controls that DNS zone. Give the certificate expiry date.',
  },
  'landing-page-launch-check': {
    parent: 'website-seo-check',
    description:
      'Check a new landing page before or just after launch: title, description, social preview, structured data, speed and indexability. Use when someone is about to publish a page or send paid traffic to one.',
    opening:
      'Ask whether the page should appear in search. Many paid landing pages should not, and the checks differ.',
    steps: [
      ['Does the page load, and may it be indexed?', 'page.audit'],
      ['Will the title and description be cut off?', 'page.meta'],
      ['What appears when the link is shared?', 'page.social-cards'],
      ['Is the structured data valid?', 'site.schema-validate'],
      ['How does it perform in a lab test?', 'site.pagespeed'],
    ],
    reading:
      'A new page has no field speed data and no search data. Judge it on what it serves today.',
    deliver:
      'Return "ready" or "fix first" at the top. List only the blockers, then the improvements that can wait until next week.',
  },
  'post-release-seo-check': {
    parent: 'crawl-change-monitor',
    description:
      'Check whether a website release broke titles, canonicals, indexing rules, links or status codes. Use right after a deploy, redesign, CMS update or template change.',
    opening:
      'Save a crawl before the release if there is still time. Without one, state that there is nothing to compare against and check the current pages.',
    steps: [
      ['Which crawl was saved before the release?', 'site.crawl-list'],
      ['What does the site look like now?', 'site.crawl-save'],
      ['What changed between the two?', 'site.crawl-compare'],
      [
        'Do key templates still serve content without JavaScript?',
        'site.render-compare',
      ],
    ],
    reading:
      'Sort changes into intended and unintended with the person who shipped the release. A new noindex or changed canonical across a template comes first.',
    deliver:
      'Return a "roll back, fix forward or accept" call for each unintended change, with one example URL and the count affected.',
  },
  'javascript-seo-check': {
    parent: 'page-speed-check',
    description:
      'Find out whether search engines and AI crawlers can see content that a page loads with JavaScript. Use for React, Vue, Angular or single-page apps, empty page source, or content missing from search results.',
    opening: 'Compare one URL per template. Results repeat within a template.',
    steps: [
      ['What appears only after JavaScript runs?', 'site.render-compare'],
      ['Can AI crawlers read the raw page?', 'ai.crawlability'],
      ['What did Google record for this URL?', 'index.inspect'],
    ],
    reading:
      'Google can render JavaScript, while many AI crawlers read only the raw HTML. Content missing from raw HTML is therefore a bigger risk for AI answers than for Google.',
    deliver:
      'List what each template hides from raw HTML: headings, body copy, links or structured data. Recommend server rendering only for the parts that matter.',
  },
  'bot-log-review': {
    parent: 'ai-crawler-access',
    description:
      'Read a server or CDN access log to see which search and AI bots visited, which pages they fetched and which visits were fake. Use for Googlebot verification, GPTBot activity, crawl budget or log file analysis.',
    opening:
      'Work on a local copy of the log. Ask before turning on IP verification, because it makes outside lookups.',
    steps: [
      ['Which crawlers appear, and which are genuine?', 'site.access-logs'],
      ['Which sitemap pages did AI bots fetch?', 'site.ai-bot-fetches'],
      ['Which templates use up search crawler requests?', 'site.crawl-budget'],
    ],
    reading:
      'A user agent is a claim. Report claimed and verified visits separately, and state the dates the log covers, because a short log misses infrequent crawlers.',
    deliver:
      'Return visits by bot, the important pages no bot fetched, and errors served to verified bots. Leave out IP addresses and query strings.',
  },
  'title-and-snippet-rewrite': {
    parent: 'more-search-clicks',
    description:
      'Rewrite page titles and meta descriptions using real search queries and click-through rates. Use when pages rank but few people click, titles get cut off, or someone asks for better title tags.',
    opening:
      'Pick pages where click-through is low for their position. Rewriting a page nobody sees cannot be measured.',
    steps: [
      [
        'Which pages earn fewer clicks than their position suggests?',
        'search.ctr-gaps',
      ],
      ['Which queries bring people to each page?', 'search.page-queries'],
      ['What is the current title, and is it cut off?', 'page.meta'],
    ],
    reading:
      'Low click-through can come from ads, AI answers or agent queries above the result. Check those before blaming the title. Google may also rewrite a title.',
    deliver:
      'Return the current title, the proposed title and the query it serves for each page. Promise only what the page delivers. Set a date to compare with `search.before-after`.',
  },
  'content-refresh-plan': {
    parent: 'search-traffic-drop',
    description:
      'Choose which old blog posts and pages to update first, and what to change in each. Use when someone asks about content decay, refreshing old content, or whether to update, merge or delete a page.',
    opening:
      'Start from lost clicks. The age of a page alone is a poor reason to rewrite it.',
    steps: [
      ['Which pages would gain most from a refresh?', 'search.refresh-queue'],
      ['Which have been losing clicks?', 'search.decay'],
      ['Which carry stale dates or wording?', 'site.freshness'],
      ['Which query terms does the page fail to cover?', 'ai.query-coverage'],
    ],
    reading:
      'Demand can fall while a page holds its position. Rewriting cannot fix that. Changing only the date is misleading, so tie each date to a real edit.',
    deliver:
      'Return up to five pages with update, merge, redirect or leave, the queries to win back, and the specific sections to change.',
  },
  'cannibalization-check': {
    parent: 'more-search-clicks',
    description:
      'Find pages on the same website that compete for the same Google search and decide which to keep. Use for keyword cannibalization, overlapping blog posts, or two pages swapping places in rankings.',
    opening:
      'Look for one query split across pages. Two pages on one topic can be healthy.',
    steps: [
      ['Which queries are split across pages?', 'search.cannibalization'],
      ['How do those pages perform for this query?', 'search.query-pages'],
      ['Does each page name itself as canonical?', 'site.canonicals'],
      ['Which page should the others link to?', 'site.link-suggestions'],
    ],
    reading:
      'Pages that meet different needs, such as a guide and a pricing page, may both deserve to rank. Read both before proposing a merge.',
    deliver:
      'For each query, name the page to keep and one action for the other: merge and redirect, refocus, or leave. State what content must survive a merge.',
  },
  'google-update-check': {
    parent: 'search-traffic-drop',
    description:
      'Compare a website’s search traffic before and after a Google core or spam update. Use when someone asks if an algorithm update hit their site or which pages won and lost.',
    opening:
      'Confirm the rollout dates from Google’s status dashboard. Wait until the update has finished and enough days have passed.',
    steps: [
      ['Did totals move outside the rollout window?', 'search.update-impact'],
      ['Which pages and sections won or lost?', 'search.update-winners-losers'],
      ['Did the drop start on another date?', 'search.daily-anomalies'],
    ],
    reading:
      'Timing alone cannot prove the update was the cause. Check releases, tracking changes and seasonality in the same weeks.',
    deliver:
      'State whether the evidence supports, contradicts or cannot settle the update theory. Name the page group with the largest change and what those pages share.',
  },
  'keyword-grouping': {
    parent: 'buyer-keyword-plan',
    description:
      'Group a keyword list into topics and decide which keywords belong on one page. Use for keyword clustering, keyword mapping, topic clusters or cleaning up a keyword export.',
    opening:
      'Use the list the user already has. Word-similarity grouping runs locally and needs no paid lookup.',
    steps: [
      ['Which keywords can share a page?', 'keywords.serp-clusters'],
      ['Which topics does the site already cover?', 'search.topic-map'],
      ['Can we save the groups for later checks?', 'keywords.lists'],
    ],
    reading:
      'Similar words can hide different intent: "CRM pricing" and "what is a CRM" need separate pages. Comparing ranking URLs is stronger evidence than wording, and may be paid.',
    deliver:
      'Return one row per page: main keyword, supporting keywords, intent, and the existing URL or "new page". List keywords you left out.',
  },
  'content-brief-writer': {
    parent: 'buyer-keyword-plan',
    description:
      'Write a content brief for one keyword from the pages that rank and the questions buyers ask. Use when someone asks for an SEO brief, an article outline or instructions for a writer.',
    opening:
      'Ask what the company knows about this topic that the ranking pages do not. A brief without that produces a copy of page one.',
    steps: [
      ['What do ranking pages cover?', 'keywords.content-brief'],
      ['Which questions does our site already appear for?', 'search.faq-brief'],
      [
        'How do our page and rivals answer the main question?',
        'ai.answer-compare',
      ],
    ],
    reading:
      'Headings from ranking pages show what is common. Use them to find gaps, and never copy their wording or structure.',
    deliver:
      'Return one page: reader, question to answer first, outline, evidence to gather, internal links and what to leave out. Mark each claim that still needs a source.',
  },
  'rank-check': {
    parent: 'buyer-keyword-plan',
    description:
      'Check where a website ranks on Google for a list of keywords and what changed since last time. Use for rank tracking, position checks or a before and after ranking comparison.',
    opening:
      'Search Console positions are free and cover searches where the site appeared. Use a live check only for keywords it cannot answer.',
    steps: [
      ['Which keywords are we tracking?', 'keywords.lists'],
      [
        'What are the average positions, and what moved?',
        'search.rank-tracking',
      ],
      ['What is the live position today?', 'keywords.live-rank'],
      ['Who else holds these results?', 'keywords.serp'],
    ],
    reading:
      'An average position and a live position measure different things, so never subtract one from the other. Compare runs with the same country and device.',
    deliver:
      'Return keywords that crossed a boundary people notice: into or out of the top 3 or the top 10. Say which source each position came from.',
  },
  'competitor-page-watch': {
    parent: 'competitor-search-review',
    description:
      'Watch competitor pages for changes to content, rankings and AI mentions. Use when someone wants to know what a rival changed on its pricing, product or comparison pages.',
    opening:
      'Agree on up to ten URLs that would change a sales conversation. Watching a whole site creates noise.',
    steps: [
      [
        'What changed on these pages since the last run?',
        'competitors.monitor',
      ],
      [
        'Which of their pages attract the most search traffic?',
        'competitors.top-pages',
      ],
      ['Where do they rank and we do not?', 'keywords.competitor-only'],
    ],
    reading:
      'The first run only sets a baseline. HTML can change without a change in meaning, so quote the old and new text.',
    deliver:
      'For each real change give the old text, the new text, the date range and who on the team should know. Say plainly when nothing important changed.',
  },
  'lost-link-recovery': {
    parent: 'backlink-review',
    description:
      'Win back lost backlinks and turn unlinked brand mentions into links. Use for link reclamation, lost referring domains, or links that point at pages returning 404.',
    opening:
      'Fix your own broken pages first. That recovers links without asking anyone for anything.',
    steps: [
      ['Which links disappeared, and is the target page live?', 'links.lost'],
      ['Who mentions the brand without linking?', 'links.unlinked-mentions'],
      [
        'Which competitor links point at dead pages?',
        'links.broken-opportunities',
      ],
    ],
    reading:
      'A provider can mark a link lost when it only failed to load the page. Open the source page before contacting anyone.',
    deliver:
      'Return two lists: redirects to add now, and people worth contacting with the page, the reason and one sentence to send. Do not send messages.',
  },
  'ai-brand-fact-check': {
    parent: 'ai-answer-tracker',
    description:
      'Check whether ChatGPT, Claude, Gemini or Perplexity state wrong facts about a company, such as pricing, features or founding date. Use when an AI answer is outdated or confuses a brand with another.',
    opening:
      'Get an approved list of facts with a source for each. Without it there is nothing to check against.',
    steps: [
      ['What did assistants say? Pasted answers work.', 'ai.prompt-run'],
      ['Which statements conflict with the approved facts?', 'ai.fact-check'],
      ['Does our site state those facts clearly?', 'ai.entity-signals'],
      ['Is the brand confused with another one?', 'ai.entity-graph'],
    ],
    reading:
      'The report flags mismatches for a person to judge. A statement can differ in wording and still be right. No one can edit an assistant’s answer directly.',
    deliver:
      'Return each wrong statement, the correct fact, its source, and the page on your site to correct first. Date every answer.',
  },
  'buyer-question-prompts': {
    parent: 'quotable-answer-pages',
    description:
      'Build a list of buyer questions to test in ChatGPT, Perplexity and other AI assistants from real search data. Use when someone asks which prompts to track or how buyers phrase questions to AI.',
    opening:
      'Mix sources: search queries show demand, while sales calls show how buyers speak. Ask for five questions the sales team hears every week.',
    steps: [
      ['Which queries turn into natural questions?', 'search.prompt-drafts'],
      [
        'Which existing queries already read like prompts?',
        'search.agent-queries',
      ],
      ['Which questions bring people to each page?', 'search.faq-brief'],
    ],
    reading:
      'Drafts come from templates and are not a record of what people typed into an assistant. Read each one aloud and cut any that no buyer would say.',
    deliver:
      'Return 10 to 20 prompts grouped by buying stage. Keep prompts that name the brand apart from neutral ones, and give each one the page that should answer it.',
  },
  'monthly-seo-report': {
    parent: 'weekly-seo-plan',
    description:
      'Write a monthly SEO report that a CMO or founder will read, with clicks, conversions, pipeline and next steps. Use for monthly reporting, board updates or client reports.',
    opening: 'Ask who reads the report and what they will decide with it.',
    steps: [
      [
        'How did the month compare with last month and last year?',
        'reporting.month-review',
      ],
      [
        'How much of that was people searching the brand?',
        'search.branded-split',
      ],
      ['What did visitors do next?', 'analytics.conversions'],
      ['Did fixes we shipped earlier work?', 'issues.outcomes'],
    ],
    reading:
      'Search Console clicks and GA4 sessions count different things. Show them side by side and never add them. Use only complete months.',
    deliver:
      'Return one page: the result in a sentence, three numbers with comparisons, what caused the change if known, and next month’s work with owners. Put tables in an appendix.',
  },
  'seo-budget-case': {
    parent: 'seo-pipeline-report',
    description:
      'Estimate the return on an SEO investment and build a budget case with payback and downside. Use when someone asks for SEO ROI, a traffic forecast or how to justify hiring or agency spend.',
    opening:
      'Collect conversion rate, deal value, margin and cost from the user. Do not fill gaps with industry averages unless they agree.',
    steps: [
      ['What traffic do current pages point to?', 'search.forecast'],
      ['How often do organic visits convert?', 'analytics.conversions'],
      ['When does each plan pay back?', 'reporting.investment'],
    ],
    reading:
      'A forecast extends recent weeks and knows nothing about a new competitor or a Google change. Long B2B sales cycles push revenue beyond the payback date.',
    deliver:
      'Return base and downside cases side by side, every assumption with its source, and the one assumption that would change the decision.',
  },
}
