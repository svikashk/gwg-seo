# Read the evidence with a smaller agent response

Use the local MCP server when you need a private project, your own Google connection or a report that reads saved observations. The hosted service has a separate public catalog. Inspect the tools the connected server advertises before sending any arguments. Confirm that your agent client may receive the data. A client can retain local tool output or send it to a model provider.

## Find the report first

Call `seo_reports` with these arguments.

```json
{"query":"GA4 analytics.conversions","view":"brief"}
```

All search terms must match somewhere in the ID, category, requirements or description. Matching ignores case. The brief catalog returns only the ID, category and requirements. In this example I got one match, `analytics.conversions`. If you get an empty list, remove a search term. Empty arguments return the original full catalog.

Call `seo_describe` with `{"id":"analytics.conversions"}` before using it. A requirement in the catalog says what a report uses. It cannot establish access to a particular property.

For event setup, show the owner the full discovery list and ask which exact event records the completed action. A brief view can omit the right event. After approval, use the chosen name with `summaryOnly: true` to leave individual landing paths and session sources out of the report. Check [the conversion preview](conversions.md) for the difference between observed occurrences and complete totals.

## Try a migration proposal offline

Use `seo_run` with two fictional page addresses. This report compares the supplied lists locally.

```json
{
  "id": "site.migration-plan",
  "view": "brief",
  "params": {
    "oldUrls": ["https://old.example.com/pricing"],
    "newUrls": ["https://new.example.com/pricing"]
  }
}
```

With these inputs I received a match at `/data/pairs/0`. The score was 1, the confidence was high and the basis was the shared path and query. I still needed to verify that both pages served the same buyer intent. The report could not check the content from URL lists alone. No redirect was applied.

The equivalent terminal command uses the same presentation.

```sh
gwg-seo reports run site.migration-plan --view brief --params '{"oldUrls":["https://old.example.com/pricing"],"newUrls":["https://new.example.com/pricing"]}'
```

With a full report already available in Node, keep it locally and derive the brief without another run.

```js
import { briefReport, runReport } from '@getwickedgrowth/seo'

const full = await runReport('site.migration-plan', {
  oldUrls: ['https://old.example.com/pricing'],
  newUrls: ['https://new.example.com/pricing']
})
const brief = briefReport(full)
console.log(brief.coverage, brief.omitted, brief.evidence)
```

## Separate missing evidence from a shortened reply

| Field | How to read it |
| --- | --- |
| `coverage.status` | The original report's status within its requested scope. A complete report can still have a shortened reply. |
| `coverage.gaps` and `coverage.notes` | Read acquisition limits separately from method notes. Older reports without explicit notes retain all reasons as gaps. Check the omission counters for both lists. |
| `findings[].ref` and `evidence[].ref` | Each JSON Pointer locates the observation in the original report from that run. A later run may have a different order. Confidence is included only where supplied by the report. |
| `omitted` | Counts excluded gaps, notes, findings, incomplete or missing top-level data fields, and items left out of top-level arrays. The `rows` count combines arrays, so it cannot tell you how many records the provider withheld. |
| `redacted` | A displayed value was masked or cleaned. The helper removes URL queries and fragments and filters common sensitive paths, credential fields and email addresses. Check local output for sensitive information before sharing. It can still contain queries, names and business metrics. |

For ordinary engine reports the brief fits within 12,000 UTF-8 bytes even with two-space JSON indentation. It considers up to four gaps, four notes, three findings and selected data fields. Sampled tables show up to two items apiece and six sampled items overall. Oversized items drop out as whole values. The pointers keep the original row positions. Some small reports cost less to read in full.

I tested an 80-row fictional Search Console response with a row limit of 80. The first row had zero clicks. The brief preserved that zero, showed two rows, counted 78 omitted array entries and kept the separate warning that the provider might have more rows. The full response took 8,057 bytes and the brief took 1,186 bytes with compact JSON encoding. This measured serialized size on one fixture. Token counts depend on the model.

## Recover a missing detail without repeating work

1. Check `omitted`, `redacted` and the original scope. Leave missing observations unknown.
2. Inspect the full local result if you retained it. A brief does not create a snapshot automatically. If you used the CLI with `--save`, inspect the complete report with `gwg-seo snapshots show SNAPSHOT_ID`.
3. An `OUTPUT_LIMIT` error means the underlying report exceeded its own limit before presentation. The standard ceiling is 2 MB. Check saved state, notifications and possible charges before retrying. Use `seo_describe` to find a smaller row or page limit, or shorten the input list.
4. Leave `view` out or choose `full` when every row matters. Changing the view affects only the presentation. Reads, writes, provider costs and approvals stay the same. Use the report's own cost preview when available and get explicit approval before paid actions.

Reproduce the checks in a built checkout with `node --test test/mcp-evidence.test.mjs`. These use a local in-memory MCP client and simulated responses.

## Prompt to copy

> Use @getwickedgrowth/seo locally to compare https://old.example.com/pricing with https://new.example.com/pricing. Discover site.migration-plan and inspect its schema. Use a brief view with the supplied URL lists. Tell me the match basis, confidence, original evidence pointer, coverage limits and omitted fields. Give me one manual check before I change a redirect. Do not publish anything or call a paid service.
