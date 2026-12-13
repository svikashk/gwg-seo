# Send a decision with the evidence behind it

Suppose the traffic review showed zero clicks, a blank change and two missing dates. The person opening a spreadsheet needs to know which number Google actually returned. I used a fictional Search Console sample in `test/export-evidence.test.mjs` to check that each format preserved that distinction.

## Run once, then choose an output

Find a report locally. Check the schema and the source before you spend money or grant access. The commands below use a public page that you choose. A website audit contacts that site. It needs no login.

```sh
gwg-seo reports list --query "page.audit" --view brief
gwg-seo reports describe page.audit
gwg-seo audit https://example.com/ --view brief --save
gwg-seo snapshots list
```

The CLI writes the snapshot ID to stderr. Replace `SNAPSHOT` below with that ID. A brief limits the display. Saving still writes the original full report locally. Running `snapshots show` reads that saved evidence without making new provider calls.

```sh
gwg-seo snapshots show SNAPSHOT --format html --output review.html
gwg-seo snapshots show SNAPSHOT --format markdown --output review.md
gwg-seo snapshots show SNAPSHOT --format csv --output main-table.csv
gwg-seo snapshots show SNAPSHOT --format evidence-csv --output evidence.csv
```

| Reader | What to send | First check |
| --- | --- | --- |
| Owner of a page | HTML or Markdown | Read the limits and verification steps. The preview shows up to ten rows and seven selected fields. Long cells end with three dots. Read the full evidence below the table for the original value. |
| Analyst with an existing spreadsheet | CSV | Inspect the selected table and keep the JSON with it. The CLI warns on stderr if coverage details are omitted. A blank cell can represent an unknown or absent field. |
| Analyst reconciling several tables | Evidence CSV | Filter by the report ID, generation time and path. Review limits before aggregating any values. |
| Agent preparing a short task list | Brief JSON | Read the coverage status and check omissions and redactions. Follow a reference in the original report before acting. |
| Developer replaying the complete result | Default JSON | Keep the schema version, coverage, data and findings together. |

## Reconcile a blank spreadsheet cell

The evidence CSV uses JSON Pointer paths. A slash in a field name becomes `~1` and a tilde becomes `~0`. Array indexes start at zero. Use `kind` to separate scope, limits, method notes, findings and data. The example below shows selected columns from the fictional test.

| Path | Value type | Value | Interpretation |
| --- | --- | --- | --- |
| /data/rows/0/count | number | 0 | The returned row recorded a zero. |
| /data/rows/0/change | null | | The comparison supplied no number. |
| /data/rows/0/optional | string | | The provider supplied an empty string. |
| /data/previous | array | [] | The list contained no observations. |
| /coverage/reasons/0 | string | Incomplete date range. | Check which dates are missing before reporting a decline. |

A field missing entirely has no row. A denied or unavailable report cannot establish zero demand. Evidence CSV stops with an error above 2 MB. Switch to the original JSON or inspect a saved report before deciding whether to repeat a read. A failed export does not undo a previously completed report or save.

A plain CSV exports a report-supplied ledger table when present. Otherwise it favors the primary rows, including today's recommendation before alternatives for `issues.next`. A report with no row list can return scalar fields or findings. Report cells beginning like formulas receive a leading apostrophe for spreadsheet safety. Use the JSON for exact strings. Keep downloaded files private until you have reviewed their contents. Reports can include search terms, source URLs and business data.

## Use the same result in Node

```js
import { briefReport, discoverReports, renderReport, runReport } from '@getwickedgrowth/seo'
const choices = discoverReports({ query: 'page.audit', view: 'brief' })
const result = await runReport('page.audit', { url: 'https://example.com/' })
const preview = briefReport(result)
const spreadsheet = renderReport(result, 'evidence-csv')
```

See [agent evidence](mcp-evidence.md) for the equivalent local MCP calls and [review gates](review.md) for the difference between an absent finding and a verified fix.

## Prompt to copy

> Use @getwickedgrowth/seo locally. Ask which saved snapshot I want to inspect. Start with its brief, then check omitted details in the original JSON. Explain one observed number and one limitation with their exact paths. Show the check I should run before changing a page. Ask before writing a new evidence CSV. Leave the original file intact. Do not contact providers or send the report anywhere.

For search.ai-referrals, the default CSV contains assistant sessions. With an explicit eventName the main table shows event occurrences, channel and referral counts, coverage and dates per assistant and window. Blank counts for an unavailable period remain unknown. Use evidence-csv or JSON for both traffic and selected-event details in one file.
