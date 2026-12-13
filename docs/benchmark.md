# GWG SEO local regression benchmark

I ran two local GWG SEO builds against the same generated fixtures. The inputs
and [raw results](benchmark-results.json) cover five tasks. No competitor
software, customer data, live vendor ranges, Google properties or paid APIs
entered the run. These results support comparisons between the two tested
builds only. They cannot establish a market ranking.

## Measured results

I ran this comparison on December 13, 2026 using Node 26.8.1 on macOS arm64.
Both builds found all 40 planted audit defects. The candidate removed four
false positives, caught 125 more spoofed requests and found one extra price
mismatch. The candidate took 31 ms longer for the median first CLI result.

| Task | 0.5.0 | 0.6.0-dev.0 | Wall time, earlier / candidate |
| --- | --- | --- | --- |
| T1. Planted defects | 40 found, 4 extras, 90.91% precision, 100% recall | 40 found, 0 extras, 100% precision and recall | 74,221 / 74,213 ms |
| T4. AI access policy | 360/360 rules, 20/20 file states | 360/360 rules, 20/20 file states | 4,776 / 4,791 ms |
| T5. Spoofed crawler requests | 375/500, 100% precision, 75% recall | 500/500, 100% precision and recall | 37 / 33 ms |
| T11. Schema discrepancies | 9/10, 100% precision, 90% recall | 10/10, 100% precision and recall | 5,478 / 5,473 ms |
| T12. First useful CLI result after installation | 5/5 useful responses | 5/5 useful responses | Median 137 / 168 ms |

Each score counts a specific observation. Precision is true positives divided
by all positives. Recall is true positives divided by all planted positives.
An empty denominator yields null. Times are wall-clock milliseconds. The
provider cost was $0. Local compute time is excluded from that figure.
There was no blind operator panel or predeclared conversion from raw measurements
to a five-point scale, so I did not assign a usefulness score or composite grade.

## Reproduce this run

Use Node 22.19 or newer in a source checkout. Build the candidate first.
The recorded comparison used a separate local build of 0.5.0 at `a85db78`.
For a comparison, the baseline checkout must have its built `dist/index.js`
next to `dist/cli.js`. Only use a trusted local GWG SEO build. The runner
imports and executes that code. Omit `--baseline` to run the candidate alone.

```sh
npm ci
npm run build
npm install --no-save --package-lock=false playwright@1.65.2
npx --no-install playwright install chromium
node scripts/benchmark/run.mjs --baseline /absolute/path/to/baseline/dist/index.js > local-results.json
node scripts/benchmark/verify.mjs local-results.json --require-observations --require-http --require-integrity --candidate-dist dist --baseline-dist /absolute/path/to/baseline/dist
```

To check against local builds, the verifier reads compiled JavaScript without running it. Omit `--baseline-dist` for a candidate-only run. The checks cover file paths and contents. They exclude installed dependencies, the browser driver and machine state. If a digest differs, rebuild and rerun on the intended version.

The benchmark needs permission to listen on loopback. The render checks
also need Playwright and its matching Chromium browser. This run used
Playwright 1.65.2 with the locally installed Chromium headless shell revision
1255. An isolated driver can be selected with
`--playwright /path/to/node_modules/playwright`. With a project installation,
the runner resolves Playwright from the project's dependencies. Without a
compatible browser, the runner records `RENDERER_MISSING` and counts the two
missed JavaScript cases. The verification step fails until rendering runs.

The runner takes temporary copies of the compiled engines and points both to
the same candidate dependency directory. It hashes the relative names and
bytes of sorted JavaScript files in each copied build with SHA-256. The two
snapshots run together after the serial CLI checks. The seven largest T1
reports run concurrently, each using the engine's usual pacing. Do not use
small timing differences to claim a speed advantage. Browser startup, local
load and the machine's filesystem cache can all change them.

Run `node scripts/benchmark/verify.mjs` with no arguments to check the
recorded results. The gate verifies the expected sample sizes, both browser
runs and internal counts. It requires zero missed and unexpected positives for
T1, T5 and T11 on the candidate, all policy decisions and file states correct
on T4 and every T12 invocation under five minutes. It checks output from a
specific generated population. Its success does not establish performance on
other sites.

### Verify the individual observations

I edited a temporary copy of the earlier summary. I changed a precision value,
a crawler's correct count, one flagged IP and a schema path. The old check
accepted contradictory evidence because the totals still balanced. I kept
the originals intact and added a separate test for each kind of substitution.

| Task | Evidence to inspect | What can invalidate the comparison |
| --- | --- | --- |
| T1 | `byCode[code].observed` and all twelve report rows | A substituted path, missing report or a finding absent from the totals |
| T4 | `observations` keyed by origin, agent and path | A changed rule, HTTP status or file result, even if a subtotal still agrees |
| T5 | `found` and `crawlers` against the generated log population | A repeated IP, wrong family or more hits than that IP made |
| T11 | Each property and path in `observed` | A missing, duplicated or substituted claim |
| T12 | The finding, status, verification step, elapsed milliseconds and bytes per trial | A failed or missing trial, a wrong page or a median that disagrees with the trials |

For example, if the file lists a discrepancy for `offers.price /reviews/2`
instead of `offers.price /reviews/1`, the total still reads ten. The first
page in the fixture has a mismatch and the second has matching prices. The
verifier recomputes the two sets and rejects the claimed perfect score.

Use `--require-observations --require-http --require-integrity` for a new run. The default also reads earlier
unversioned summaries, marks their limits and checks the available evidence.
It cannot reconstruct all individual paths, rule responses or CLI trials from
those summaries. A successful check establishes consistency with the fixture.
It cannot authenticate the origin of an arbitrary file, establish real-world
accuracy or judge the quality of a recommendation. Keep original outputs and
review their provenance before making comparisons.

### What additional evidence does version 4 require?

I changed a copy of an earlier run to move all 4,000 verified Google hits
into the unknown column. I also tried shifting a finding between reports,
duplicating a scored path and replacing the verification advice with spaces.
Each change passed the earlier check. The new runner records which report
emitted each scored path, the codes of other findings and a separate replay
of crawler verification for all six addresses. The verifier checks each
report count and reconciles both verdicts and hit totals by family. The
candidate must classify the positive controls as verified. Baseline mistakes
remain visible. Each timed trial needs a nonblank step about indexing.

For example, French and x-default target the same page on each of three
sources. Six return annotations can yield three scored source URLs. Repeating
the French observation twice would keep the same totals while losing the
x-default check. The verifier rejects that substitution.

Use `--require-integrity` on newly collected evidence. Versions 2 and 3
remain readable without it, but lack per-report and per-address detail.
With `--candidate-dist` or `--baseline-dist`, version 4 also checks the
adjacent package name and version against the recorded build. Retain the
original checkout for each side. A matching file digest cannot prove the
data came from an independent operator.

## T1. Which defects did the audit find?

The fixture has a home page, 299 product records and a sitemap listing all
300 pages. I counted a finding once per report code and URL path. Both sides
of a canonical loop count as affected pages. A repeated alert for the same
code and page counts once.

| Report | Positive cases |
| --- | --- |
| `site.crawl` | Five indexing exclusions on sitemap URLs and four pages sharing titles |
| `site.canonicals` | Two URLs in one canonical cycle |
| `site.hreflang` | Three sources missing return links |
| `site.internal-links` | Three sitemap-only pages without incoming links |
| `site.schema-validate` | Three invalid JSON-LD blocks on distinct pages |
| `site.freshness` | Three pages with old modification dates using a fixed clock and a 365-day threshold |
| `site.template-audit` | Six pages with fewer than 80 visible words |
| `site.redirects` | Two legacy paths with three redirects each |
| `site.schema-match` | Three product prices differing from visible prices |
| `site.bot-access` | Two disallowed AI search crawler paths |
| `ai.llms-coverage` | Two links returning HTTP 404 or 410 |
| `site.render-compare` | Two pages that insert navigation links with JavaScript |

The crawl and site-wide checks use sitemap discovery. The template check
has a 200-page limit. I supplied the same sample of ten offers to the render
and price checks, plus five legacy paths and three bot paths to their respective
reports. These are targeted checks with known test inputs. They do not
demonstrate automatic discovery of every legacy URL or rendered link.

The previous build flagged four controls as Google indexing exclusions. Three
were image-preview directives and one was a Bing-specific header. The candidate
left them out. Inspect `T1.byCode` for extra paths and misses. Warnings outside
the 13 selected codes, such as missing date signals, appear separately in
`unscoredFindings`. I did not classify those as true or false positives.
A report marked partial still has acquisition or interpretation limits.

## T2. Did the fix stay deployed?

Run `node scripts/benchmark/fix-loop.mjs` after building the source. The [checkpoint exercise](outcomes.md#what-if-similar-pages-gained-more) includes five declining pages, two shared comparison pages, deployment checks, missing evidence, repeat runs and a regression. The scheduled job runs against fixtures at simulated dates. These results cannot establish real traffic lift.

## T3. Can someone review an AI scorecard?

Run `node scripts/benchmark/answer-review.mjs` for 120 planned attempts with four provider formats and scripted decisions. See the [independent worksheet procedure](answer-review.md) for the separate human review and evidence limits.

## T4. Does a bot have access?

Twenty local HTTP configurations stand in for domains. Each uses its own
robots policy and file availability. For six crawler names and three paths per
configuration, the harness compares the report's policy answer with a rule
table built independently of the robots parser. It also checks whether
`ai.llms-coverage` recognized a present or absent `llms.txt`.

In the archived version 2 comparison, independent test requests sent each user-agent string to the loopback server.
In 48 cases robots allowed the path and the server returned 403. Those
responses came from a synthetic HTTP rule, outside the report's policy
evaluation. Neither build independently measured that HTTP barrier. A
successful robots result says nothing about whether a real assistant fetched,
indexed or cited a page. No live WAF, public bot traffic or vendor identity
was tested.

### Version 3 response reconciliation

The harness now supplies each observed status, crawler token, loopback URL and fixture timestamp to builds that accept `responseSample`. The engine reads the fixture policy independently. A second pass checks the classified observations against the fixture rules. Each origin has 18 GET responses, covering three distinct paths for six crawler names. Across all 20 origins the fixture expects 288 successes and 72 denials, 48 of them on allowed paths.

Inspect `T4.httpComparison` before comparing builds. An older release with no sample input has zero classified responses and null for `httpAllowedButDeniedFromEngine`. A zero there would falsely imply it tested for conflicts. A supported build must return all 360 individual decisions. The verifier rejects swapped paths, changed timestamps, missing classifications and altered counts even if a grand total still matches. See [how to interpret a response sample](crawler-responses.md). These rows are controlled HTTP observations. The experiment tests reconciliation and cannot verify real crawler identity.

The archived version 2 file remains useful for policy-only comparisons. The `--require-http` option rejects that older evidence for a current test.

## T5. Which crawler claims held up?

The generated combined access log contains 4,000 valid Googlebot hits,
4,000 valid GPTBot hits, 500 false claims split equally between those names,
and 1,500 ordinary browser requests. A fixed permutation interleaves them.
The verifier runs against injected address ranges and DNS answers using
documentation-only IP addresses. A forward-confirmed crawler hostname is a
positive control. A forward-confirmed tenant hostname under a shared hosting
suffix is a negative control.

The earlier build accepted 125 false claims from that tenant hostname. The
candidate rejected them. The harness checks flagged counts against each
family and IP and requires the sampled addresses to account for every flagged
request. A small set of synthetic IPs deliberately stays inside the reporting
limit. This does not test address churn, stale vendor feeds or real DNS failures.

## T11. Can a number elsewhere on the page hide a price mismatch?

The harness sends 30 independent pages to `site.schema-match` in three batches
of ten. It checks 68 structured claims. Ten claims differ from visible text,
including four prices, three ratings and three authors. Each false claim must
match the expected property and path. The other 20 pages are controls.

One offer claims $49 while its text shows $39 and “49 pieces.” The previous
build found the unrelated number and missed the mismatch. The candidate
caught it. This case informed a fix during development, so it is a regression
test with known answers. The fixture does not cover hidden CSS, dynamically
inserted prices or pages selling multiple products.

## T12. How long did a useful first result take?

The harness starts five fresh Node processes per build. Each gets an empty
temporary home and working directory, no inherited provider keys and telemetry
disabled. It measures process start through JSON parsing for one `audit`
command. The process must return HTTP 200, identify the exact noindex page and
supply a verification step. The harness uses `--allow-private` solely for the
local fixture.

These timings start **after installation**. The machine already had Node,
dependencies and browser binaries. They cannot establish the time needed for
a fresh install, public DNS lookup, network transfer or manual onboarding.

## Repeat with an agent

```text
Use the local @getwickedgrowth/seo source checkout. Review scripts/benchmark
and docs/benchmark.md. Run the fixture harness against my built candidate,
with a separate trusted local GWG SEO baseline only if I provide one. Save
the new JSON to a fresh file and run scripts/benchmark/verify.mjs against it
with --require-observations --require-http --require-integrity. Explain any failed reconciliation before scoring.
Report missed cases and false positives by report code, the measured CLI
times and any missing browser coverage. Separate policy from HTTP behavior.
Do not call paid APIs, connect accounts, modify production or publish results.
```
