# Check the evidence before prioritizing a traffic change

Use this guide with the [traffic diagnosis walkthrough](search-analysis.md).
The examples below use synthetic responses from `test/search-coverage.test.mjs`.
They do not describe a customer account.

## Read coverage without losing the method

Take a seven-day overview from an authorized Search Console property. Replace
the example property and dates with your own. Use local authentication and
keep tokens out of command arguments.

```sh
gwg-seo reports run search.overview --params '{"site":"sc-domain:example.com","startDate":"2026-11-16","endDate":"2026-11-22"}'
gwg-seo reports run reporting.summary --params '{"site":"sc-domain:example.com","startDate":"2026-11-16","endDate":"2026-11-22"}'
```

Start with `coverage.status`. A complete result can still include method notes.
Search Console supplies top rows and may omit anonymized queries, for example.
A complete comparison means the report found no specific evidence gap in the
requested sample. It cannot establish that Google disclosed every query.

| Field | How to use it |
| --- | --- |
| `coverage.status` | Use complete results within their stated scope. For partial results, check which inputs are limited. For unavailable results, recover observations before drawing conclusions. |
| `coverage.notes` | Optional explanations of source behavior, estimation methods and interpretation limits. Keep these with the report. |
| `coverage.reasons` | The combined list for existing clients. A nonempty list alone cannot tell you whether a report is partial. |
| `coverageGaps(report.coverage)` | In Node, import this helper from `@getwickedgrowth/seo` to isolate evidence gaps. For saved JSON, remove only entries explicitly listed in `coverage.notes`. Older reports without notes keep every reason. |

A report can have several independent comparisons. Check the value you want
to use even when other parts of the report succeeded. Preserve a null in an
export. Replacing it with zero can turn a failed request into an apparent loss.

## Verify a weekly change

The fixture returns 10 clicks per day for November 9 through 15. Each of the
next seven dates has an explicit row with zero clicks. The overview reports
a loss of 70 clicks. Now replace November 16 with a second copy of November 22.
The response still has seven rows. Only five dates are usable because both
copies of the repeated date are ambiguous. The observed sum is still zero,
but `totals.change` and page deltas are null. The summary withholds a trend.

| What you see | Next check |
| --- | --- |
| `daysObserved` is short or the daily read reached its limit | Check the calendar, increase the row limit where possible and retry on settled dates. Keep individual observations for diagnosis. |
| No daily rows at all in a window | Its click and impression fields are null. Check property access and scope. A measured zero with no impressions still has no defined CTR or position. |
| A capped query table and two complete date windows | The daily totals remain comparable. Check a specific query or page separately before attributing the change. |
| A page or query appears in one window only | Look for spelling, canonical and filter changes. Compare exact matched rows. A missing key has no measured change. |
| The previous month lacks a date | The monthly review withholds month-over-month movement and segments. It can still compare the current month with a complete year-ago window. |

URL segments compare pages present on both sides. Query group totals describe
the rows in each window, while their matched changes compare the same query
strings. Suppose a previous commercial group had 500 clicks from “demo” and 10
from “pricing”. Only “pricing” returns this week, again with 10 clicks. The
observed group sums are 510 and 10. The matched change is zero. Investigate the
missing query before making a claim about demand.

Window-level page and query breakdowns do not prove daily coverage for each
individual URL or term. The overview and month review check property dates.
Event reports check dates in the requested scope. Use a narrower report or a
filtered daily read to investigate the missing observations.

## Interpret CTR opportunities and AI referral counts

For `search.quick-wins`, `search.ctr-gaps` and the action list, three distinct
query and page pairs at position five with zero CTR give a measured median
of zero. No pair can fall below it. A fourth pair at position seven has no
baseline if it is the only sample at that position. The report flags the
missing baseline when the pair qualifies for analysis. It cannot infer the
click gain from rewriting the title. In `search.refresh-queue`, check for a
null lost-click or CTR component before interpreting a priority score.

`search.ai-referrals` reads current and previous GA4 source lists and channel
breakdowns independently. Missing row counts, truncated reads, sampling,
privacy thresholds or grouped values can invalidate comparisons. A source
list with 20 observed sessions and no row count retains those sessions. It
withholds assistant deltas and current source-versus-channel differences.
A complete channel pair can still support its own change.

If only the previous reads fail, compare the two current classifications
where both are usable. A null `onlyInChannel` or `onlyInSourceList` means the
report cannot determine exclusivity. An empty array means the comparison ran
and found no exclusive sources. Retry the affected window. A session source
cannot establish which prompt somebody typed, which page an assistant cited,
or whether a particular mention led to a sale.

## Copy this audit request

```text
Use @getwickedgrowth/seo locally with the authorized property and dates I supply.
Run search.overview and reporting.summary. List the two windows and observed
day counts. Separate coverage gaps from method notes. Show one matched page
change only if the comparison exists. If a read is missing, tell me exactly
what to retry. Check search.ctr-gaps before suggesting a specific snippet
review. Include its position, baseline sample count and observed CTR. Treat
click shortfalls as estimates. Do not publish edits or use paid providers.
```
