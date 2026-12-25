# Data and privacy

GWG SEO runs locally. Installing the package does not activate scheduled jobs or upload reports. The separate hosted MCP service exposes selected public checks.

Conversion setup reads aggregate GA4 event names and counts. A preview requests landing paths, sources and default channels. The saved project choice stores the event name, property and business label locally. Avoid personal data in all three fields. Weekly progress uses that mapping. The progress webhook excludes the GA4 goal breakdown.

CRM reports read HubSpot or Salesforce only through the selected connector. A supplied offline cohort does not contact either CRM. Account tokens belong in the local environment. The Salesforce connector restricts requests to the configured Salesforce My Domain, reads Contacts, contact roles and Opportunities and checks field availability. Omit personal data from custom mappings. CRM reports return aggregates. Small cohorts and uncommon URLs can still identify individuals. Inspect outputs before sharing.

An approved `customerFit` list and minimum stage are visible in the local project profile. Avoid sensitive values. HubSpot reads request the contact industry field only when you select industry matching. The CRM and priority reports use aggregate counts, stage and a fingerprint of the rule. Someone can guess common lists and compare hashes. The fingerprint checks consistency and offers no secrecy or proof of account identity. Clearing a rule leaves prior snapshots in place.

## Local setup and implementation help

`project status` and `setup.status` with `localOnly: true` read local settings
and environment presence flags. They skip Google, site requests and usage
reporting. Connected `setup.status` also skips usage reporting.

The interactive CLI and local MCP share `implementation-tip.json` in
the local data directory. It holds a capped check count, the last reminder's
UTC day and the next message index. Earlier `ready` and `shown` markers are
read on upgrade. Set `GWG_SEO_TIPS=0` to suppress reminders and these writes.
Node callers must opt in with a callback. Without a store the count lives
only for that server or callback's lifetime.

The hosted MCP server uses a hashed account key and the same three values
in its regional cache with a 90-day expiry after an eligible check. Cache
eviction, regional changes or concurrent instances can change the timing.
Use `getwickedgrowth.com/tips: false` in request `_meta` to skip a check.
Browser tools store those values or an opt-out flag locally. The hosted
server and browser tools respect Do Not Track and Global Privacy Control.
No reminder includes a site, query, report data, account or tracking code.
The toolkit displays a plain link and does not request the destination.

## Update check

From version 0.7.3, after a report that used the network, `gwg-seo` asks npm for
the newest version number of this package, at most once per UTC day. It is a plain
request to `https://registry.npmjs.org/@getwickedgrowth%2Fseo/latest`. It contains
no ID, installed version, report name or site. npm sees an ordinary request from
your IP address, as it does when you install a package. Get Wicked Growth receives
nothing.

If a newer release exists, one line on stderr says so. After a failed report it is
an `update` field in the error JSON. With `gwg-seo mcp serve` it is a separate text
block after the result. For a coding agent or an MCP client the line starts with
"Tell the user:", so that it reaches you. The check itself never updates anything.
`update-check.json` in the local data directory holds the day of the last check.

The check runs only where someone can read that line: a person at a terminal, a
recognized coding agent or an MCP client. Scripts, scheduled jobs, CI, offline
runs, source checkouts and library calls never make the request. Turn it off with
`GWG_SEO_UPDATE_CHECK=0`. `NO_UPDATE_NOTIFIER=1` and `DO_NOT_TRACK=1` work too.

`gwg-seo update` asks npm for the newest version, installs it with
`npm install --global` if it is newer than yours, then runs
`npx skills@latest update seo-aeo-toolkit --global`. Those tools contact npm, GitHub
and skills.sh on their own terms.

## Anonymous usage counts

When you run a report other than `setup.status` with `gwg-seo` in a terminal, the
command sends one small event to `https://www.getwickedgrowth.com/api/usage`. The
event contains: the report ID (for example `page.audit`), the word `cli`, the
package version, the operating system and CPU
architecture, the Node.js major version, `ok` or an error code such as
`FETCH_FAILED`, the duration rounded to a coarse bucket, and a random install ID
generated on your machine and stored in `telemetry.json` in the local storage
directory.

It never contains URLs, domains, keywords, prompts, file paths, credentials,
project names, error messages, or report output.

Only runs a person can see are counted. From version 0.7.1 nothing is sent for:

- `gwg-seo mcp serve`
- a coding agent, recognized by a variable it sets, such as `CLAUDECODE`
- a script, scheduled job or anything else without a terminal on stderr
- CI, recognized by the `CI` variable
- code that imports the package as a library (`runReport`, `auditPage`, and so on)

Versions 0.3.0 to 0.7.0 also counted runs by coding agents and `mcp serve`, and
0.7.0 could include the name of a published GWG SEO skill. Update to stop that.

The server keeps only daily totals per field and a count of distinct install
IDs (it hashes them and does not store the raw ID). Your IP address is hashed
for rate limiting and is not stored with the event. The totals are public at
https://www.getwickedgrowth.com/seo/usage/.

The first counted report run prints a notice to stderr. To turn sending off:

- `gwg-seo telemetry off` (saved in the local storage directory), or
- set `GWG_SEO_TELEMETRY=0` or `DO_NOT_TRACK=1`.

`gwg-seo telemetry status` shows whether a run from the same place would be
counted. Sending uses a 1.5 second timeout and failures are ignored, so it never
changes a report or its exit code.

Website reports send GET requests to the selected website, its robots.txt, and
permitted same-origin crawl links. Sitemap inspection fetches the supplied file.
Redirects are bounded and each destination receives network validation. Requests
carry a GWG-SEO user agent but no Google credentials or browser cookies. Servers
and DNS infrastructure can observe ordinary request information, including your
IP address and requested URL.

Some reports also fetch sitemaps declared in robots.txt, probe link and image
targets (including external hosts, with HEAD or GET requests), and request URL
variants to trace redirects. Each request carries the same GWG-SEO user agent.

Optional provider reports send their inputs to the provider you configure:
PageSpeed Insights receives page URLs; Bing Webmaster Tools receives your site
URL. DataForSEO can receive keywords, brand names, domains, Place IDs,
coordinates, dates and location settings. Ahrefs receives the target domain
and report settings, including country and date where applicable. OpenAI,
Anthropic, Perplexity and Gemini receive the prompts you run, which may include your
brand and competitor names. Their keys come from environment variables and
are sent only to their own API hosts. Those providers process the data under
their own terms and may bill your account.

Search tools can send derived queries to search providers. The optional Google
AI surfaces send each prompt and market settings to DataForSEO. An optional
sentiment judge sends brand sentences to the selected judge provider. Citation
verification requests candidate URLs on your brand domain and may first
request a Gemini grounding redirect. It checks robots policy and follows
allowed redirects. Enabling it discloses ordinary website request data.

Fresh `ai.prompt-changes`, `ai.visibility-score` and `ai.competitor-gaps` runs
save prompts, bounded answer excerpts, brand sentences, reported search queries
and source URLs locally when a store is available. Reusing a snapshot and
running `ai.fact-check` keep answer analysis local. References included with
facts are treated as text and never fetched. Only share inputs that these
providers and your agent client may process.

Competitive research can fetch public pages supplied by the operator or
returned by providers. This includes ranking pages, articles mentioning a
brand, referring pages and link destinations. Reports may contain excerpts,
headings and URLs including query parameters. Avoid confidential URLs.
`competitors.monitor` saves queries, domains and observations including titles,
URLs, ranks and text hashes in local storage for comparisons. The baseline
excludes raw page bodies. A research cost preview skips provider calls,
page checks and monitor updates.

`site.indexnow` sends URLs to IndexNow (api.indexnow.org, which shares them with
participating search engines) only when you set `submit: true`. The preview
can still read public sitemaps and the key file. The key file URL may include
your key and can appear in the host's logs. Use INDEXNOW_KEY locally. The
report hides the verification key and location. Review earlier snapshots or
exports for values saved by older versions before sharing. See
[inspection recovery](docs/inspection-recovery.md).

With `verify`,
`site.access-logs` and `site.ai-bot-fetches` download crawler IP-range files
from Google, Bing, OpenAI, Perplexity, and Apple and run DNS lookups on IPs from
your log. `site.render-compare` loads pages in a local headless browser when
Playwright is installed.

`site.access-logs`, `site.ai-bot-fetches` and `site.crawl-budget` read a local log file you name. The budget report verifies Google and Bing crawler IPs by default using vendor range files and DNS lookups. Set `verify: false` for local analysis of self-declared identities. The CLI allows it; an MCP
server allows it only when its operator starts it with `--allow-files`. Log
contents stay local unless you share the report.

Google reports send selected property IDs, dates, dimensions, and limits to
Google APIs using your configured identity. OAuth login opens a Google consent
URL and exchanges and refreshes tokens with Google. Google responses may contain
commercially sensitive search and analytics data. Reports sent to an MCP client
may subsequently be processed or retained by that client's model or service.

Local data lives under `~/.gwg-seo`, or the directory specified by `GWG_SEO_HOME`.
Project settings, snapshots, saved crawls and index checks, saved keyword lists,
AI prompt runs, and saved OAuth credentials use separate JSON files.
Large crawls create a dedicated `crawls/<id>/` directory containing the pending URL queue, metadata, page records, URL fingerprints, graph edges and exports. URLs can include sensitive query strings. Keep the store private and remove that crawl directory when it is no longer needed.
The directory uses mode 0700 and files use 0600 on systems that enforce POSIX
permissions. Credentials are not encrypted at rest. Protect your user account,
backups, and environment variables. Imported CSVs are read without being copied
into the store; explicitly saved reports contain the imported rows and a source
fingerprint. Files are not automatically expired.

`auth logout` deletes saved OAuth credentials only. Remove individual snapshot
files to delete saved reports, or remove the storage directory to clear all local
state. Google account grants must be revoked through your Google account if you
want to revoke the authorization itself. Project records and reports can contain
URLs with sensitive query strings; review them before sharing.

`skill install` writes only a new skill directory at the explicit destination.
`mcp config` prints configuration without modifying a client. HTML exports are
standalone, escape report content, and block scripts and external resources.
Package installation and updates use npm and its dependency registry according
to your npm configuration.

## Local edits, exported logs and search events

The local issue edit command previews file paths, replacement text and hashes. Applying an edit requires a matching approval digest. Keep terminal history, snapshots and Markdown tickets private. CloudFront and Cloudflare inputs are local exported files. Crawler verification can trigger the external IP checks described above.

The optional latestCompleted setting on search.update-impact requests the public Google Search Status Dashboard incidents feed. It sends no project query. Conversion counts supplied to the action list and month plan are used locally. If saved, reports may contain these counts.
