# Review organic and AI pipeline with Salesforce

Use this guide to answer two questions. Which pages first attracted contacts who later appeared on open opportunities? Which assistant referrals brought in people who met your qualification rule?

Both reports support live, read-only Salesforce queries when you explicitly set `provider` to `salesforce`. They apply the same attribution rules as the HubSpot and offline versions in [the CRM guide](crm.md). They examine contacts **created in the date window** and the **current** values of linked opportunities. They do not measure cash received, historical stage changes or the causal effect of an SEO investment.

**Verification scope.** Local fixtures exercised the Salesforce response shapes, field mapping, shared opportunities, permissions failures, pagination, currency rules and report calculations. No live Salesforce tenant was used for these checks. The steps below let an authorized owner reconcile a small sample before relying on the numbers.

## 01 / Confirm what the integration may read

Use an approved OAuth access token for a Salesforce integration user with API access. Restrict that user to read access for the records and fields in scope. Keep the token in a local secret manager or the process environment. Avoid putting it in command arguments, prompts, browser tools, committed files or shared logs. Access to a Salesforce account does not by itself authorize an agent to run these reports.

| Object | What GWG SEO requests | What the observation means |
| --- | --- | --- |
| [Contact](https://developer.salesforce.com/docs/platform/field-reference/references/field-reference/salesforce-field-reference-contact.html) | Id, CreatedDate and the fields you map | A contact belongs to the cohort according to its creation timestamp. A first visit can predate that record. |
| [OpportunityContactRole](https://developer.salesforce.com/docs/platform/field-reference/references/field-reference/salesforce-field-reference-opportunitycontactrole.html) | ContactId and OpportunityId for contacts in the cohort | An explicit role links a contact and an opportunity. Sharing an account is insufficient. |
| [Opportunity](https://developer.salesforce.com/docs/platform/field-reference/references/field-reference/salesforce-field-reference-opportunity.html) | Id, Amount, IsClosed, IsWon and CurrencyIsoCode where available | A snapshot of each linked opportunity visible to the integration user. The query includes all roles, including secondary contacts. |

The connector uses GET requests to Salesforce REST API v64.0. It issues [SOQL queries and follows result locators](https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_res/dome_query.htm) and reads [Opportunity metadata](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-sobject-describe.html) when opportunities are present. It has no create, update, delete or token-refresh operation. Reads consume Salesforce API quota. Check authorization, plan access and available quota before running them. The examples omit Google and paid research providers.

Configure these two environment variables on the **local process** that runs GWG SEO.

- `SALESFORCE_INSTANCE_URL` must identify the authorized [Salesforce My Domain](https://developer.salesforce.com/docs/platform/salesforce-cli-reference/guide/cli_reference_org_login_web.html) origin. For example, `https://acme.my.salesforce.com` or `https://acme--qa.sandbox.my.salesforce.com`. Use the domain associated with the token. Login hosts, instance aliases, custom ports, path prefixes and alternate cloud domains are outside this connector’s supported scope.
- `SALESFORCE_ACCESS_TOKEN` must contain only the token for that same organization. GWG SEO supplies the Bearer prefix. Renew expired tokens through your approved authorization flow.

Inspect the installed schemas locally before reaching the provider.

```sh
GWG_SEO_TELEMETRY=0 gwg-seo reports describe crm.organic-pipeline
GWG_SEO_TELEMETRY=0 gwg-seo reports describe crm.ai-referral-pipeline
```

Look for `provider` and `salesforceFields`. If either field is missing, install a build that exposes them. Omitting the provider on a live request selects HubSpot.

## 02 / Map facts that your org actually records

Consider a fictional store. The site records an initial landing page on the Contact, a separate page where the visitor requested a trial, and a controlled lifecycle picklist. The sales team uses “Sales accepted” for contacts who meet its sales qualification test. Copy this example into a local `salesforce-cohort.json`, then replace every field name, category, date and business rule with the values your administrator confirms. Remove unused properties. This file contains configuration only.

```json
{
  "provider": "salesforce",
  "startDate": "2026-11-01",
  "endDate": "2026-11-30",
  "maxContacts": 50,
  "qualifiedStage": "sql",
  "attribution": "first-contact",
  "currency": "CAD",
  "icpIndustries": ["Software"],
  "salesforceFields": {
    "landingPage": "First_URL__c",
    "conversionPage": "Trial_Page__c",
    "referrer": "Original_Referrer__c",
    "source": "LeadSource",
    "stage": "Lifecycle__c",
    "industry": "Sector__c",
    "keywordGroup": "Keyword_Segment__c",
    "sourceMap": {
      "SEO landing page": "ORGANIC_SEARCH",
      "Chat assistant": "AI_REFERRALS"
    },
    "stageMap": {
      "Sales accepted": "sql",
      "New lead": "lead"
    }
  }
}
```

Use the exact API names of direct Contact custom fields ending in `__c`. The source mapping also accepts `LeadSource`. Relationship paths, SOQL expressions, arbitrary standard fields and common sensitive field names are rejected. Only map non-personal values that your organization has approved for aggregate reporting. A field name cannot guarantee that its contents are safe.

- **Landing and conversion URLs.** Use an absolute public URL for each. The first visit and the trial request are two views of the same person. Preserve both when known. The report drops query strings and fragments when grouping pages. A recognized assistant host in `utm_source` can still provide a separate tag signal.
- **Source and stage.** A map takes exact, case-sensitive labels after trimming source values. Include every label you want to recognize. An unmatched label stays unknown. If a map is absent, only canonical values such as `ORGANIC_SEARCH` and `sql` qualify. A generic “Web” value could include paid clicks, referrals or direct visitors. Never assign it wholesale to organic search.
- **Qualification.** Choose from `lead`, `mql`, `sql`, `opportunity` and `customer`. A mapped later stage implies the earlier stages under the shared funnel model. If your lifecycle permits skipping qualification, use a dedicated reporting field that reflects your real definition. An opportunity role alone does not qualify a contact.
- **ICP and keyword group.** Map a non-personal industry category on Contact. A keyword group must be a preclassified lowercase label such as `installation`, with at most 48 letters, digits or hyphens and a letter first. Omit it if you lack first-party evidence. Search Console cannot identify a buyer’s query. Keep free text and personal identifiers out of these fields.
- **AI referrals.** The report can use a recognized first referrer, a recognized assistant hostname in the first URL’s source tag or a mapped AI referral label. A tagged URL is weaker evidence than a recorded referrer. Neither establishes the question, the answer or a verified citation. The connector never fetches those landing or referrer URLs.

**Single-currency organizations.** Salesforce documents that [CurrencyIsoCode is specific to multicurrency orgs](https://developer.salesforce.com/docs/platform/object-reference/guide/field-types.html). If Opportunity metadata lacks it, confirm the org currency and permissions with the administrator. Only then add `"singleCurrency": "CAD"` inside `salesforceFields` for this example. Without confirmation, leave it unset and amounts with unknown currency stay unavailable. The outer `currency` selects which stored amounts to report. It never supplies a missing record currency or performs a conversion. When the field exists, each opportunity’s own currency wins, even if the configuration also includes a single-currency assumption.

## 03 / Reconcile one authorized run

Start with one report and a small window. A CLI run reads the non-secret mapping and the two local environment variables. The command below sends requests to Salesforce after you run it.

```sh
GWG_SEO_TELEMETRY=0 gwg-seo reports run crm.organic-pipeline --params "$(cat salesforce-cohort.json)"
```

Review the all-source totals first. Add `"organicOnly": true` at the top level for the organic slice. For an assistant review, omit that filter and select `crm.ai-referral-pipeline`. Each run performs fresh reads. Keep the same time window and compare the observed timestamps.

For a local Node workflow, use this alternative to run just the assistant report. It prints selected aggregate fields.

```js
import { readFile } from 'node:fs/promises'
import { runReport } from '@getwickedgrowth/seo'

const input = JSON.parse(await readFile('salesforce-cohort.json', 'utf8'))
const report = await runReport('crm.ai-referral-pipeline', input)
console.log(report.coverage, report.data.evidence, report.data.totals)
console.table(report.data.byAssistant)
```

For local MCP, configure the same environment on the local server. Use `seo_describe` before `seo_run`. Send the mapping as parameters and keep credentials outside the tool call. The public browser tools do not accept CRM secrets.

### A shared opportunity changed the result

The independent fixture used two contacts in this window. The earlier contact came from organic search, met the SQL threshold and had a recorded software industry. The later contact had a ChatGPT referrer and a lead stage. Both held roles on a CAD 400 won opportunity. Only the later contact had a role on a separate CAD 250 open opportunity.

| View | Credited won | Credited open | Interpretation |
| --- | ---: | ---: | --- |
| All sources, first contact | CAD 400 | CAD 250 | The two opportunities count once each. |
| AI signals, first contact | CAD 0 | CAD 250 | The shared opportunity exists, but the earlier organic contact receives its credit. |
| AI signals, last contact | CAD 400 | CAD 250 | Changing the model moves the shared credit. The later contact still falls short of SQL. |

The date order refers to creation in Salesforce. An earlier participant outside the cohort could change this interpretation. A missing role, restricted visibility or a delayed import can change the observed relationships. Keep a reconciliation against a Salesforce report with the same user visibility, contact creation dates, role restrictions and currency. Avoid adding the all-source view to either subset.

### Check failure modes before acting

| Observation | What to do next |
| --- | --- |
| A generic Web source and a won deal | Leave the channel unknown. Inspect first-touch capture before claiming organic revenue. |
| A missing lifecycle stage | Review the mapping and the real sales definition. Keep qualified amounts unknown where qualification is unresolved. |
| A contact has no visible opportunity role | Check a known opportunity with the sales owner. A complete role query can still miss relationships never entered in Salesforce. |
| Amounts are null | Inspect incompleteness, status, amount, currency and sharing rules. A recorded zero amount is different from a missing price. |
| The first query fails | Check the authorized tenant, token, API quota, field spelling, object permissions and time window. Avoid repeated retries after rate limits. |
| Later pages fail or records are omitted | Keep the returned observations and mark the total incomplete. Verify access or narrow the cohort before drawing conclusions. |

The provider accepts 1 to 10,000 contacts. It orders by creation time and ID and requests up to one extra row to detect truncation. That row never enters attribution. It groups at most 200 IDs per role or opportunity query, bounds the join to 50,000 role rows and 5,000 distinct opportunities, and stops after 200 requests. Individual reads time out after 15 seconds. Query responses are limited to 4 MB and Opportunity metadata to 12 MB. Truncation, invalid continuations, missing requested opportunities and failed association reads suppress complete monetary totals. An empty result describes the authorized user’s visibility only.

The provider uses contact and opportunity IDs in requests to Salesforce, then replaces them with run-local join keys. Aggregate reports omit those IDs. The endpoint never follows redirects and accepts only relative continuation locators on the pinned query route. Avoid logging request URLs because Salesforce queries contain record IDs. Review reported public paths and small cohorts before sharing exported reports.

**Copy this prompt**

> Use @getwickedgrowth/seo locally. Inspect the schema for crm.organic-pipeline and crm.ai-referral-pipeline. Check my local Salesforce mapping for unsupported field names, generic channel labels and missing currency evidence. Keep tokens, contact records, API URLs and IDs private. Before any live read, confirm the approved tenant, date window, report and request scope with me. Use provider salesforce and only the approved local mapping. Return aggregate evidence, coverage gaps, qualification rules, association counts and credited values separately. Explain how shared opportunity credit affects the conclusion and identify one check the business owner can reproduce. Never treat a campaign tag as a verified referral or revenue as causal impact. Do not modify Salesforce, contact anyone, use paid providers or publish the result.
