/** Fixed inputs for ai.buyer-test: questions, page patterns and dictionaries. */

export type Topic = 'pricing' | 'integrations' | 'security' | 'docs' | 'contact'

export type QuestionId =
  | 'what'
  | 'price'
  | 'limits'
  | 'trial'
  | 'integrations'
  | 'security'
  | 'docs'
  | 'sales'

export const QUESTIONS: {
  id: QuestionId
  question: string
  /** Fixed retrieval query, so two runs rank passages the same way. */
  query: string
  topic?: Topic
}[] = [
  {
    id: 'what',
    question: 'What is it and who is it for?',
    query: 'what is platform software for teams helps product overview',
  },
  {
    id: 'price',
    question: 'How much does it cost?',
    query: 'pricing price cost per month user year plan billed',
    topic: 'pricing',
  },
  {
    id: 'limits',
    question: 'What do the plans include or limit?',
    query: 'plan includes up to users seats credits contacts limit unlimited',
    topic: 'pricing',
  },
  {
    id: 'trial',
    question: 'Is there a free trial or free plan?',
    query: 'free trial free plan start free days credit card',
    topic: 'pricing',
  },
  {
    id: 'integrations',
    question: 'Does it integrate with my tools?',
    query: 'integrations integrate connect sync salesforce hubspot slack',
    topic: 'integrations',
  },
  {
    id: 'security',
    question: 'Is it secure and compliant?',
    query: 'security compliance soc 2 iso 27001 gdpr hipaa certified',
    topic: 'security',
  },
  {
    id: 'docs',
    question: 'Is there documentation or an API?',
    query: 'documentation docs api reference developers',
    topic: 'docs',
  },
  {
    id: 'sales',
    question: 'How do I talk to sales or book a demo?',
    query: 'contact sales book demo talk to sales request',
    topic: 'contact',
  },
]

/**
 * Page patterns per topic. `path` must match the last path segments, so a blog
 * post about pricing never outranks the pricing page itself.
 */
export const TOPICS: Record<
  Topic,
  { path: RegExp; host?: RegExp; anchor: RegExp; guesses: string[] }
> = {
  pricing: {
    path: /\/(?:pricing|plans|price|prices|pricing-plans|plans-pricing|plans-and-pricing|subscriptions)$/i,
    anchor:
      /^(?:see |view |our )?(?:pricing|plans?(?: (?:&|and) pricing)?|pricing (?:&|and) plans)$/i,
    guesses: ['/pricing', '/plans'],
  },
  integrations: {
    path: /\/(?:integrations?|app-directory|apps|marketplace|connectors|app-marketplace)$/i,
    anchor:
      /^(?:(?:see|view|browse|explore|all|our) )*(?:integrations?|connectors|app (?:marketplace|directory)|marketplace)(?: directory)?$/i,
    guesses: ['/integrations'],
  },
  security: {
    path: /\/(?:security|trust|trust-center|trust-and-security|security-and-compliance|security-compliance|compliance|data-security|security-privacy)$/i,
    host: /^(?:trust|security)\./i,
    anchor:
      /^(?:(?:enterprise|data|our) )?(?:security|trust|trust cent(?:er|re)|compliance|(?:trust|security|privacy)(?: ?[&,]| and) ?(?:security|trust|privacy|compliance))(?: cent(?:er|re)| overview)?$/i,
    guesses: ['/security', '/trust'],
  },
  docs: {
    path: /\/(?:docs|documentation|developers?|api|api-docs|api-reference|developer-docs|api-documentation)$/i,
    host: /^(?:docs|developers?|api-docs|apidocs|doc)\./i,
    anchor:
      /^(?:(?:read|view|see|our) (?:the )?)?(?:docs|documentation|api(?: (?:docs|reference|documentation))?|developers?(?: (?:docs|portal|hub|documentation|cent(?:er|re)))?|(?:product|technical) documentation)$/i,
    guesses: ['/docs', '/developers'],
  },
  contact: {
    path: /\/(?:contact|contact-us|contact-sales|demo|book-a-demo|book-demo|get-a-demo|get-demo|request-a-demo|request-demo|schedule-a-demo|schedule-demo|talk-to-sales|talk-to-us|sales|live-demo|contactsales)$/i,
    anchor:
      /^(?:(?:book|get|request|schedule|see|watch) (?:a |your |my )?(?:live |free |personalized )?demo|contact(?: us| sales)?|talk to (?:sales|us|an expert)|demo)$/i,
    guesses: ['/contact-sales', '/demo', '/contact'],
  },
}

/** Hosted documentation and trust-center services a vendor site may link to. */
export const HOSTED: Partial<Record<Topic, RegExp>> = {
  docs: /(?:^|\.)(?:readme\.io|gitbook\.io|mintlify\.app|stoplight\.io|readthedocs\.io|apidog\.io)$/i,
  security:
    /(?:^|\.)(?:safebase\.io|vanta\.com|drata\.com|secureframe\.com|whistic\.com|conveyor\.com|sprinto\.com|trustarc\.com)$/i,
}

/**
 * Agents that fetch a page because a person asked, and agents that build an AI
 * search index. Reported from robots.txt only.
 */
export const USER_AGENTS = ['ChatGPT-User', 'Claude-User', 'Perplexity-User']
export const SEARCH_AGENTS = [
  'OAI-SearchBot',
  'Claude-SearchBot',
  'PerplexityBot',
  'Googlebot',
]

/** Names long or distinctive enough to match as whole words. */
export const TOOL_NAMES =
  `Salesforce|HubSpot|Pipedrive|Zoho|Microsoft Dynamics|Dynamics 365|Attio|Copper|Freshsales|SugarCRM|NetSuite|Slack|Microsoft Teams|MS Teams|Google Meet|Zoom|Webex|Discord|Gmail|Google Calendar|Google Sheets|Google Drive|Google Docs|Google Analytics|Google Ads|Google Workspace|Google Cloud|Google Tag Manager|Outlook|Office 365|Microsoft 365|SharePoint|OneDrive|Dropbox|Zapier|n8n|Workato|Tray.io|Make.com|Integromat|Outreach|Salesloft|Apollo|lemlist|Smartlead|Instantly|Reply.io|Gong|Chorus|Fathom|Fireflies|Otter|Grain|Avoma|Clari|ZoomInfo|Clearbit|Cognism|Lusha|Clay|6sense|Bombora|Demandbase|LinkedIn|Sales Navigator|Facebook|Instagram|TikTok|YouTube|WhatsApp|Telegram|Twilio|Aircall|Dialpad|RingCentral|Five9|Orum|Kixie|Marketo|Pardot|Eloqua|Mailchimp|Klaviyo|ActiveCampaign|Customer.io|Iterable|Braze|SendGrid|Mailgun|Resend|Intercom|Drift|Zendesk|Freshdesk|Help Scout|HelpScout|ServiceNow|Jira|Confluence|Asana|Trello|ClickUp|monday.com|Basecamp|Notion|Airtable|Coda|Linear|GitHub|GitLab|Bitbucket|Figma|Miro|Canva|Webflow|WordPress|Shopify|WooCommerce|Magento|BigCommerce|Wix|Squarespace|Framer|Contentful|Sanity|Drupal|Typeform|Jotform|SurveyMonkey|Calendly|Chili Piper|RevenueHero|Cal.com|Stripe|PayPal|Chargebee|Recurly|QuickBooks|Xero|Snowflake|BigQuery|Databricks|Redshift|Postgres|PostgreSQL|MySQL|MongoDB|Supabase|Azure|Fivetran|Hightouch|Census|RudderStack|mParticle|Tealium|dbt|Looker|Tableau|Power BI|Metabase|Mixpanel|Amplitude|Heap|Hotjar|PostHog|FullStory|Datadog|Sentry|PagerDuty|New Relic|Okta|Auth0|OneLogin|Workday|BambooHR|Greenhouse|Ashby|Rippling|Gusto|DocuSign|PandaDoc|Dropbox Sign|Adobe Sign|DealHub|Highspot|Seismic|Showpad|Guru|Gainsight|ChurnZero|Vitally|Totango|Catalyst|Segment|Vidyard|Loom|Wistia|Vimeo|Unbounce|Optimizely|G2|Crossbeam|OpenAI|ChatGPT|Claude|Gemini|Perplexity|Pylon|Front|Close CRM|Microsoft Ads|Bing Ads|Meta Ads|Facebook Ads|LinkedIn Ads`.split(
    '|',
  )
/** Everyday English words: accepted only inside an integration passage or as link/alt text. */
export const AMBIGUOUS_TOOLS = new Set([
  'Zoom',
  'Clay',
  'Front',
  'Segment',
  'Linear',
  'Guru',
  'Loom',
  'Heap',
  'Census',
  'Outreach',
  'Drift',
  'Copper',
  'Grain',
  'Catalyst',
  'Close CRM',
  'Instantly',
  'Greenhouse',
  'Chorus',
  'Coda',
  'Braze',
  'Notion',
  'Claude',
  'Fathom',
  'Apollo',
  'Discord',
])

export const PLAN_WORD =
  /^(?:the )?(?:free|free forever|free trial|hobby|personal|individual|solo|lite|light|starter|basic|essentials?|launch|flex|standard|core|creator|plus|pro|professional|teams?|growth|scale|business|premium|advanced|ultimate|unlimited|agency|company|corporate|max|ultra|enterprise|custom|elite|expert|go)(?: ?\+| plus| plan| tier| edition)?$/i

/** Billing-unit wording near an amount. */
export const BILLING =
  /(?:\/|\bper\b|\ba\b|\beach\b)\s*(?:active |full |paid |additional |core |sales )?(?:mo(?:nth)?s?|m|yr|year|week|day|user|seat|member|agent|rep|license|editor|contact|credit|lead|person|minute|min|hour|video|email|session|workspace|account|resolution|conversation|meeting|run|task|call)\b|\b(?:monthly|annually|yearly|billed|one[- ]time|usd\/|starting (?:at|from)|starts (?:at|from)|user\/mo\w*|seat\/mo\w*)\b/i

export const WITHHELD =
  /\b(?:contact (?:us|sales|our (?:sales )?team)(?: for (?:a )?(?:pricing|quote))?|talk to (?:sales|us|our team|an expert)|(?:get|request) (?:a |your )?(?:custom )?(?:quote|pricing|price|proposal)|custom (?:pricing|quote|price)|pricing (?:is )?(?:available )?(?:up)?on request|tailored pricing|personali[sz]ed (?:quote|pricing)|let['’]s talk|(?:book|request|schedule|get) a demo|quote-based)\b/i

export const LIMIT =
  /(?<![$€£₹]\s{0,3})(?<!\b(?:in|within|under)\s)(?<![\d.,])\b(?:(?:up to |includes? |with |maximum (?:of )?)?(?:\d[\d,.]*\s?[km]?|unlimited|two|three|five|ten)\+?\s+(?:(?:active|additional|admin|ai|api|automation|automated|annual|business|company|concurrent|connected|core|custom|daily|data|dynamic|editor|email|enrichment|export|flow|free|full|included|included|lead|maximum|mobile|model|monthly|observer|paid|personal|phone|premium|prebuilt|private|production|public|research|sales|sending|shared|standard|team|total|unlimited|user|verified|video|viewer|workflow)\s+){0,2}?(?:seats?|users?|credits?|contacts?|emails?|leads?|members?|workspaces?|mailboxes|inboxes|accounts?|records?|tasks?|operations?|executions?|workflows?|minutes?|videos?|projects?|sessions?|conversations?|visitors?|pageviews?|domains?|agents?|integrations?|messages?|requests?|calls?|runs?|exports?|campaigns?|meetings?|sequences?|boards?|documents?|resolutions?|licen[sc]es?|profiles?|reps|images?|events|rows|connectors|storage|seats included|gb|tb)|(?:seats?|users?|credits?|contacts?|leads?|emails?|mailboxes)\s*:?\s*(?:up to\s+)?(?:\d[\d,.]*\s?[km]?|unlimited))\b/gi

export const TRIAL =
  /(?:\b(?:\d{1,3}|seven|fourteen|thirty)[- ]days?(?: free)? trial\b|\bfree (?:\d{1,3}[- ]day )?trial\b|\bfree (?:forever|plan|tier|version|account|edition)\b|\bfree for (?:up to|individuals|small|personal|\d)|\b(?:start|get started|sign up|try|begin|use)(?: it| now| today| \w{2,20})?(?: for)? free\b(?! demo| consult| guide| audit| course| tool)|\bforever free\b|\btry (?:it )?for free\b|\bfree to (?:start|use|try)\b)/i
/** A plan that stays free, which outranks "no free trial" wording. */
export const FREE_PLAN = /\b(?:free (?:forever|plan|tier)|forever free)\b/i
export const NO_TRIAL =
  /\b(?:no|without a|do(?:es)? not (?:offer|have)(?: a)?|don['’]t (?:offer|have)(?: a)?|not offer(?: a)?)\s+(?:free )?(?:trial|plan|tier)\b/i

export const SECURITY: [string, RegExp, boolean][] = [
  [
    'SOC 2',
    /\bsoc[\s-]?(?:2|ii)\b(?:[\s-]*(?:type|typ)[\s-]*(?:ii|i|2|1))?/i,
    true,
  ],
  ['ISO 27001', /\biso(?:\/iec)?[\s-]?27001\b/i, true],
  ['ISO 42001', /\biso(?:\/iec)?[\s-]?42001\b/i, true],
  ['HIPAA', /\bhipaa\b/i, true],
  ['PCI DSS', /\bpci[\s-]?dss\b/i, true],
  ['FedRAMP', /\bfedramp\b/i, true],
  // Privacy laws appear in cookie banners everywhere, so they only count on a
  // security page.
  ['GDPR', /\bgdpr\b/i, false],
  ['CCPA', /\bccpa\b/i, false],
]

/** Form and scheduling services recognised from script, frame or link URLs. */
export const EMBEDS: [string, RegExp][] = [
  ['HubSpot Forms', /hsforms\.(?:net|com)|hs-scripts\.com\/.*forms/i],
  [
    'HubSpot Meetings',
    /meetings(?:-[a-z0-9]+)?\.hubspot\.com|MeetingsEmbedCode/i,
  ],
  ['Marketo', /\/js\/forms2\/|mktoweb\.com|marketo\.com\/js/i],
  ['Pardot', /pardot\.com|go\.[a-z0-9.-]+\/l\/\d+/i],
  ['Calendly', /calendly\.com/i],
  ['Chili Piper', /chilipiper\.com/i],
  ['RevenueHero', /revenuehero\.io/i],
  ['Default', /(?:import-cdn|nucleus|forms)\.default\.com/i],
  ['Cal.com', /\/\/(?:app\.)?cal\.com/i],
  ['SavvyCal', /savvycal\.com/i],
  ['Typeform', /typeform\.com/i],
  ['Tally', /tally\.so/i],
  ['Jotform', /jotform\.com/i],
]
export const CAPTCHA =
  /google\.com\/recaptcha|recaptcha\.net|hcaptcha\.com|challenges\.cloudflare\.com|g-recaptcha|cf-turnstile/i

export const CATEGORY =
  /\b(?:platforms?|software|tools?|apps?|application|crm|agents?|api|database|assistant|chatbot|solution|suite|workspace|system|engine|network|marketplace|automation|analytics|intelligence|builder|dialer|generator|infrastructure|service|extension|copilot|operating system)\b/i
export const AUDIENCE =
  /\bfor (?:(?:[a-z0-9-]+|&|and),? ){0,4}(?:teams?|companies|businesses|sales\w*|marketers?|marketing|developers?|founders?|agencies|startups?|enterprises?|reps?|leaders?|creators?|people|organi[sz]ations?|professionals|brands|recruiters?|engineers?|b2b|gtm|revenue|customer success)\b/i
