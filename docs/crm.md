# Which pages brought in qualified pipeline?

## Which contacts met both conditions?

The first question I ask is which industry values the team actually stores on a contact. The second is how far that same contact must have progressed. For a local example project, approve the following rule only if Software and sales qualification match the business definition.

```sh
gwg-seo reports run project.profile --project example --params '{"action":"set","customerFit":{"industries":["Software"],"qualifiedStage":"sql"}}'
```

Use `customerFitProject` with that project name on either CRM report. Keep `qualifiedStage` and `icpIndustries` out of that request. For a one-off analysis you can instead pass the latter two together. A stored rule accepts up to 50 exact values, trimming whitespace and ignoring case. The minimum reached stage can be `lead`, `mql`, `sql`, `opportunity` or `customer`. Set `customerFit` to `null` to clear the rule. Confirm it again if the project origin changes.

| Fictional contact | Minimum stage SQL and industry Software | What to check |
| --- | --- | --- |
| Software, opportunity | One in qualifiedIcp | Verify that the stage mapping puts opportunity after SQL. |
| Retail, missing stage | Zero | The known industry rules this contact out. |
| Missing industry, SQL | One in qualifiedIcpUnknown | Check the contact property before comparing this page. |

Inspect `qualifiedIcp` and `qualifiedIcpUnknown` together. The latter counts rows where missing evidence could change the answer. A CRM with only company-level industry data may have little usable coverage. A matching industry cannot prove budget, intent or buying authority. [See the daily ranking example](commercial-priority.md#match-industry-and-stage).

When comparing saved reports, keep the provider, scope, attribution, currency, stage, industry rule, period length and host inventory consistent. Incomplete cohorts can prevent comparison. A descriptive comparison of unbound inputs cannot pass a project regression gate. For that gate bind both reports to the same project and origin. Verify the CRM account yourself, since matching settings cannot prove account identity.

## How should I interpret pipeline?

Three measures answer different questions. A deal association tells you a contact was linked to a deal. An attribution model chooses which contact gets the credit. A comparison of search performance and credited deal value helps you decide which page to inspect first. None of those observations establishes how much revenue a change generated.

Use `crm.organic-pipeline` for a landing page and channel breakdown. It retains **all CRM sources by default** so you can compare them. Set `organicOnly: true` for organic search alone. Use `crm.ai-referral-pipeline` for assistant signals. The reports use the same contact cohort and assign credit before filtering by channel.

## 01 / Run a fictional November cohort locally

Save the JSON below as `cohort.json`. These are fictional records for November 2026. They exercise two contacts linked to the same deal, two hosts with the same path, an assistant referral, a ranking decline and a page cost. The export needs no credentials.

```json
{
  "startDate": "2026-11-01",
  "endDate": "2026-11-30",
  "currency": "USD",
  "icpIndustries": ["Software"],
  "offline": {
    "complete": true,
    "contacts": [
      {
        "id": "a", "createdAt": "2026-11-02T00:00:00Z",
        "landingPage": "https://acme.example/guide/",
        "source": "ORGANIC_SEARCH", "stage": "sql", "industry": "Software",
        "keywordGroup": "migration-tools", "dealIds": ["won", "open"]
      },
      {
        "id": "b", "createdAt": "2026-11-03T00:00:00Z",
        "landingPage": "https://acme.example/pricing",
        "referrer": "https://chatgpt.com/",
        "source": "AI_REFERRALS", "stage": "mql", "dealIds": ["won"]
      },
      {
        "id": "c", "createdAt": "2026-11-04T00:00:00Z",
        "landingPage": "https://another.example/guide",
        "source": "DIRECT_TRAFFIC", "stage": "lead", "industry": "Retail",
        "dealIds": []
      }
    ],
    "deals": [
      {"id": "won", "status": "won", "amount": 5000, "currency": "USD"},
      {"id": "open", "status": "open", "amount": 2000, "currency": "USD"}
    ]
  },
  "pages": [
    {"page": "https://acme.example/guide", "clicks": 140, "impressions": 700, "position": 7},
    {"page": "https://acme.example/guide/?variant=b", "clicks": 10, "impressions": 300, "position": 9}
  ],
  "previousPages": [
    {"page": "https://acme.example/guide", "clicks": 200, "impressions": 1000, "position": 4}
  ],
  "investments": [
    {"page": "https://acme.example/guide", "amount": 1000, "currency": "USD"}
  ]
}
```

Run the example from a project with `@getwickedgrowth/seo` installed. The script reads the file locally. It prints only aggregate fields.

```js
import { readFile } from 'node:fs/promises'
import { runReport } from '@getwickedgrowth/seo'

const input = JSON.parse(await readFile('cohort.json', 'utf8'))
for (const id of ['crm.organic-pipeline', 'crm.ai-referral-pipeline']) {
  const { coverage, data } = await runReport(id, input)
  console.log(id, coverage, data.scope, data.evidence, data.totals)
  console.table(data.landingPages)
  console.table(data.byAssistant)
  console.table(data.rankingExposure)
}
```

For this fictional example you can also run `GWG_SEO_TELEMETRY=0 gwg-seo reports run crm.organic-pipeline --params-stdin < cohort.json`. Keep real exports out of command arguments, shared terminals, agent transcripts and version control. Prefer local Node execution for private inputs. The tool does not transmit offline data to a CRM or Google. Any agent or remote server you send your inputs to can still read them.

**Copy this prompt**

> Use @getwickedgrowth/seo locally with the fictional cohort in docs/crm.md. Run both CRM reports without credentials. Reconcile the unique deals, credited deals, qualified contacts and page totals. Explain why the two reports cannot be added. Do not display individual contacts, call providers or save exports.

## 02 / Decide whether the guide needs work

The guide at acme.example had **$2,000 in qualified open pipeline** and **$5,000 in closed-won deal value**. Its only organic contact had reached the sales-qualified stage and matched the requested industry. Open and won deals are separate. Adding them would overstate current pipeline.

## Check the declining pages before adding amounts

The guide slipped from position 4 to 7.6. The calculation weighted position 7 by 700 impressions and position 9 by 300, then divided the sum by 1,000. Clicks fell from 200 to 150. The report included the guide in `rankingExposure` because both windows had measurable positions, clicks declined, average position worsened and credited qualified organic pipeline was positive.

Read `exposureReview` before summing rows. In this example the amount was USD 2,000. The review counts organic first-landing groups with a current and preceding measurement and usable qualified open credit. Search rows use the same host and path. The calculation sums clicks and weights average position by impressions, then compares positions at two decimal places. Confirm that query strings and trailing slashes do not change the product. Check the variant counts in `landingPages[].comparison`. An increase in lower-ranking variants can shift the average without any existing URL losing position.

| Status | Meaning | What I would do |
| --- | --- | --- |
| complete | All organic landing groups were compared, including any beyond the display limit. | Inspect the largest matched page. If observedPipeline is zero, check which condition failed. |
| partial | At least one group was comparable but coverage or numeric precision limited the total. | Read excluded and the amount warning. Quote only the measured subset. |
| unavailable | No eligible comparison. The amount stays null. | Check the original exports and deal associations before changing the page. |

In each comparison, `exposed` requires fewer clicks, a worse average position and positive qualified open credit on that page. A `clear` page contributes zero to this particular measure. An `excluded` page has no usable value. The same open deal cannot earn credit twice across two landing pages. A different attribution method can move the credit. Never sum the two methods.

The organic report compares CRM contact creation dates with search activity. Those dates do not prove when a buyer first arrived. For supplied search rows, the displayed periods are assumed from the request. Confirm the original exports yourself. No inference about a keyword, a buyer or lost revenue follows from the page comparison. To use this evidence in the issue ledger, [review the two periods together](commercial-priority.md#review-pipeline-on-declining-pages).

Start the investigation with this page. Split its search data by query, device and country. A change in query mix can move average position even when rankings for your most valuable query hold steady. Inspect indexing and recent edits before rewriting. The open deal may still close. The $2,000 describes the page's commercial context and gives no estimate of lost revenue.

The other host's guide had a direct contact and no matching search row. Its clicks were unknown. The join uses the host, including a nondefault port, and the case-sensitive path. It strips trailing slashes, query strings and fragments and treats HTTP and HTTPS on the same host alike. Keep separate reports for sites where query parameters identify distinct products or where protocol changes matter.

| Result | How to read it | What to check next |
| --- | --- | --- |
| `evidence.rankingPagesCompared` is zero | No eligible pair of windows supported a comparison | Check exports, host names, impressions, positions and CRM coverage |
| One qualified contact and one ICP match | Both counts can refer to different people | Check `qualifiedIcp` for their intersection |
| `clicks: null` | The search extract had no usable row for that page | Confirm property, date window, URL variants and row limits |
| `openPipeline: null` | Evidence could not support a complete amount | Inspect missing associations, unknown deal states, unpriced deals and currency |
| `per1000Clicks.pipeline` | Organic open plus won value divided by observed clicks, multiplied by 1,000 | Read the two underlying amounts before using this combined comparison |
| `attributedWonValuePerCost: 5` | $5,000 in credited won deal value divided by $1,000 in supplied cost | Check margins, sales effort, prior investment and the baseline before making budget decisions |

A cost comparison is descriptive. The report sums supplied costs on the same normalized page. It omits a comparison when the page has a mismatched currency. A closed-won deal amount can differ from cash received, realized revenue, gross profit and incremental return.

**Copy this prompt**

> Use @getwickedgrowth/seo and my authorized local cohort to run crm.organic-pipeline with organicOnly true. Compare equal search windows. Rank pages by qualified open pipeline among those with declining clicks and worse positions. Include both periods, the number of comparable pages and one diagnostic step per page. Report unmatched data as unknown. Do not estimate lost revenue.

## 03 / Reconcile assistant and keyword credit

The fictional assistant report counted one ChatGPT contact with one associated deal. Under the default `first-contact` model the earlier organic contact received all $5,000. The assistant had zero credited deals. Its association still existed, so the report avoided a misleading warning that the assistant had no pipeline connections.

Change `attribution` to `last-contact` and rerun both reports. The later contact now receives the $5,000. Its marketing-qualified stage falls short of the default sales-qualified threshold. Set `qualifiedStage` to `mql` to include it in qualified won value. Keep the threshold fixed for real comparisons. A large shift between attribution models is a reason to examine buying committee participation.

The report resolves ties in contact creation time by stable ID order. Missing dates on a shared deal leave credit unresolved. Both models consider only contacts in the creation window. Earlier relationships outside that window and ad impressions can change the interpretation. Contact creation order is an imperfect substitute for interaction order.

The assistant breakdown checks first referrer, first URL's utm_source, source drill-down, then the CRM's AI source label. `evidence.aiSignals` counts which signal won for each contact. A campaign tag alone cannot prove a visit from an assistant. A referrer cannot show the question asked, what an assistant answered or which link it cited. Missing referrers can hide traffic. A conflicting CRM source triggers a review. The same contact may appear in both views, so avoid adding their totals. Google search clicks never serve as an AI conversion denominator.

The guide also appeared under `migration-tools` because the fictional export explicitly assigned that keyword group. Supply a nonpersonal label only when you have first-party evidence, such as an approved customer survey coded against a controlled list. The tool cannot verify that classification. Omit the label when unknown. Search Console's page totals cannot tie a particular organic query to a deal.

**Copy this prompt**

> Use @getwickedgrowth/seo to run crm.ai-referral-pipeline on my authorized offline cohort twice, using first-contact and last-contact. Keep the qualification stage and currency fixed. For each assistant compare associated deals, credited deals, qualified contacts and won value. Separate observed referrers from tags or CRM labels. Identify where a shared deal changes the conclusion. Keep all contact data private.

## 04 / Choose one CRM source

For Salesforce, see the [read-only setup and field mapping guide](salesforce.md). Select `provider: "salesforce"` explicitly. For HubSpot use `provider: "hubspot"` or the existing default. Supply `offline` for a provider-free run. Use [GA4 event discovery](conversions.md) separately if your question concerns measured actions on the site.

### Prepare an export or an authorized HubSpot read

For another CRM, map the export into the JSON shape above. Create opaque join IDs locally. Drop names, email addresses, notes, contact identifiers and private URL segments. Deduplicate each contact and deal and retain all associations, including contacts with no deals. Use one row per original search URL per period. Leave missing amounts absent and use `unknown` for a deal status you cannot classify. Mark `offline.complete` false for a partial cohort. Mark `incompleteSearch` true for partial search exports. Offline mode rejects `site` to prevent accidental network requests.

The dates select contacts created during inclusive UTC days. Deal state reflects the supplied snapshot or the current CRM read. The default window covers 90 days ending yesterday. Specify dates explicitly for search comparisons. Use a final reporting day at least three days old. Search Console's reporting calendar can differ from UTC. For November 1 through 30, supply October 2 through 31 as the preceding 30 days.

For a live read, use only an authorized environment with `HUBSPOT_ACCESS_TOKEN` and read access to contacts and deals. Use an authorized Search Console connection only if you need the optional page join. The following commands read provider data. Replace the example property and dates first.

```sh
gwg-seo reports describe crm.organic-pipeline
gwg-seo reports run crm.organic-pipeline --params '{"startDate":"2026-11-01","endDate":"2026-11-30","organicOnly":true,"qualifiedStage":"sql","icpIndustries":["Software"],"currency":"USD","site":"sc-domain:acme.example","compareRankings":true}'
gwg-seo reports run crm.ai-referral-pipeline --params '{"startDate":"2026-11-01","endDate":"2026-11-30","qualifiedStage":"sql","currency":"USD"}'
```

The reader requests the contact industry property only if you specify `icpIndustries`. It compares trimmed, case-insensitive values. Check the stored codes against your own portal. A missing industry counts as unknown. Industry alone rarely captures a complete ideal customer profile.

Choose `lead`, `mql`, `sql`, `opportunity` or `customer` for qualification. Standard stage dates or a later current stage count as reaching a threshold. That rule can include skipped stages. Map custom stages before importing. Missing or unfamiliar stages can prevent a qualified amount from being calculated.

## 05 / Resolve missing evidence before prioritizing

- The HubSpot reader defaults to 2,000 contacts, oldest first. It accepts up to 10,000 and reads at most 5,000 unique associated deals. A failed batch, missing association result or unfinished page can leave positive observations in the report while full amounts remain unknown. Narrow the window or obtain a complete export and deduplicate across it.
- Set one currency explicitly for comparisons. Without it the analysis chooses the most common valid currency among credited deals and breaks ties alphabetically. It never converts currencies. `observedAmounts` preserves priced observations from incomplete groups.
- A no-contact alert needs at least 500 observed clicks by default, a known landing host and sufficient cohort coverage. A no-deal review needs at least ten contacts on the same page with zero associations. Confirm consent, data quality and sales lag before changing the page.
- A Google request failure leaves CRM evidence available. Recent, empty or capped search reads suppress efficiency ratios and exposure comparisons. Search reads stop at 10,000 rows per window. Supplied page arrays accept up to 25,000 rows each.
- The report deliberately includes coverage caveats even for a successful run. Read them before acting. Review small groups, host names and retained paths for sensitive information before sharing. Automatic URL screening cannot guarantee anonymity.

**Copy this prompt**

> Use @getwickedgrowth/seo to inspect crm.organic-pipeline and crm.ai-referral-pipeline for missing evidence in approved aggregate results. Identify contact caps, unpriced deals, omitted associations, source mismatches and search coverage gaps. Explain what would resolve each one. Do not send a webhook, change the CRM, reveal identifiers or contact providers without approval.

## Reproduce the checks

Run `npm run build` and `node --test test/crm.test.mjs`. The tests use fictional records and simulated HubSpot and Search Console responses. They exercise pagination, rate limiting, partial batches, attribution, qualification, mixed currencies, missing pages, privacy, ranking comparisons and offline execution. Live account access and field mappings still require verification in an authorized environment.

## 06 / Distinguish the conversion page from the first visit

A reader first visited a guide and later signed up on a pricing page. In this fictional example the acquisition report credits the guide. The conversion view shows the pricing page. Adding those two rows would count one signup twice. If consent or tracking left the initial visit blank, keep it unknown even when the pricing page was recorded.

For a HubSpot property that stores a complete URL, supply `conversionPageProperty` with its internal name, for example `subscribed_from_url`. Offline exports use `contacts[].conversionPage`. The `byConversionPage` rows use the same qualification rules and deal credit as the landing view. The `evidence.recordedConversionPages` count measures contacts with usable URLs before row limits. Query parameters and fragments are dropped. The report excludes sensitive paths and ignores tags on conversion URLs for first-touch classification.

If a batch returned an incomplete list, set `individualAssociations` to true and set `maxContacts` to 25 or fewer. This makes one read per contact. A successful empty list confirms no linked deals for that contact. A paginated result, failed read or malformed link leaves full amounts unknown. Use a complete export for larger cohorts.

With a separately authorized private app token in `HUBSPOT_ACCESS_TOKEN`, run `node scripts/verify-hubspot.mjs`. Set `GWG_VERIFY_SUBSCRIPTIONS=1` only if that portal uses the subscription field above. The check caps reads at 25 contacts, reuses responses for both reports and prints aggregate counts only. A live empty cohort cannot validate positive deal values or assistant attribution.

**Copy this prompt**

> Use @getwickedgrowth/seo with my approved offline CRM export. Run crm.organic-pipeline with the conversionPage field preserved. Compare first visits and conversions for qualified contacts. Explain any missing first visits, keep shared deals counted once and identify the smallest next tracking check. Keep unknown channels unknown. Return aggregate rows only.

## Compare credited value with page costs

For a page with approved cohort costs in `investments`, set `grossMarginPct` to the estimated gross margin from zero to 100. Use the same currency, time basis and traffic scope for both costs and attributed deals. The fictional first-contact organic example above with a 75% margin credits 5,000 of won value to the guide. That gives 3,750 of attributed gross profit and 2,750 of contribution after 1,000 of costs. Its 2,000 in open opportunities contributes nothing to that figure. The modeled break-even won value is about 1,333.33. The same page under last-contact credit receives zero won value and shows a negative contribution of 1,000. Neither number measures incremental return.

The report withholds the comparison for missing landing-page evidence or unavailable credited won totals. With a zero margin, break-even value stays unknown. Check channel and cohort maturity before comparing pages. Never deduct a shared cost twice across overlapping cohorts. Use [investment scenarios](investment.md) for forward planning.
