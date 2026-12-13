# Choose the GA4 event that counts for this project

See [project setup and recovery](project-safety.md) for conflicting command options, changes of property and exact event names missing from the discovery list.

## What did the downloaded count include?

I tested a fictional property with 21 combinations of landing page, source and channel. The response showed one combination with six occurrences and five key events. GA4 marked the response as subject to thresholding. The CSV kept the property, exact event, selection source, start and end dates, and the coverage fields beside the counts.

| Field | How I read it |
| --- | --- |
| `selectionSource` | `project` used the saved event. `input` used the name I requested. Discovery left the selection empty. |
| `returnedRows` and `totalRows` | One of 21 rows was visible. An unknown total stays blank in the CSV. |
| `countScope` | `returned-rows` limited the six occurrences to the supplied breakdown. I checked `thresholded`, `truncated`, `sampled` and `groupedOther` before comparing periods. |
| `summaryOnly` | I kept channel totals and omitted paths and sources with this setting. I still checked the property and exact event before using the file. |

A single person can trigger an event more than once. I would confirm which completed action the business values and where the event fires before treating it as a conversion. With no usable rows, the export contains a summary with `shown=0` and blank counts. A zero in a measured count is a separate result.


A pricing page can gain traffic while completed bookings fall. Start with the action your business actually needs to see. If a sales team wants booked demos, check which event fires **after** the booking succeeds. A click on the calendar button measures an earlier step.

GWG SEO reads events already collected by your Google Analytics 4 property. The choice lives in one local GWG project. It does not create a tag, mark an event as a GA4 key event or change Google Ads settings. Reporting uses the Google Analytics Data API with read-only access. Setup requires no paid research or model provider.

## Set up a choice in the terminal

Connect your own Google account with permission to read the property. If Google access already works, skip the login command. Replace the example project and numeric GA4 property ID with yours. A measurement ID that starts with `G-` belongs to a different field.

```sh
gwg-seo auth login --client /absolute/path/to/desktop-client.json
```

For a new project, create the local record first. Run this only when the name is unused.

```sh
gwg-seo project add example --url https://www.example.com/ --property 123456789
```

When you provide a GA4 property in an interactive terminal, project creation offers the event choice. You can skip it and return later. If you already have a project, run the following command directly. Omit `--property` to reuse the configured ID.

```sh
gwg-seo project conversions example --property 123456789
```

1. The setup command reads the 28 calendar days ending three days before today. It lists recent event names in descending order of occurrences. It never chooses the first row automatically.
2. Choose the number beside the event or type the exact name, preserving case. Use `n` to advance through longer lists. At the event prompt, Enter cancels the selection.
3. Inspect the event preview. Confirm the property, dates, count, key events and any warnings. Give the action a short business label, such as “Confirmed demo booking”. Leave customer names, email addresses, URLs and identifiers out of the label.
4. Confirm the exact project, property and event before saving. Declining leaves the existing choice intact. A missing event or zero occurrences also leaves that choice intact.

If you already know the event name, preview it explicitly. In an interactive terminal this path still asks for confirmation. Non-interactive use without `--confirm` returns a preview.

```sh
gwg-seo project conversions example --event demo_submit --label "Confirmed demo booking"
```

For an approved, unattended setup, supply the exact property, event and confirmation together. This command can replace a previously configured GA4 property and its choice. Review the property ID first.

```sh
gwg-seo project conversions example --property 123456789 --event demo_submit --label "Confirmed demo booking" --confirm
```

To clear only the local event and label while retaining the property, run `gwg-seo project conversions example --clear --confirm`. A GA4 administrator still controls which events Google records and marks as key events.

## Discover events and preview a selection without saving

`analytics.conversions` accepts a numeric `property` string or a `project` name. A saved choice applies only when the project’s configured property matches the selected property. Supplying a different property without an explicit event starts discovery. Supplying a different event previews that event without attaching the saved label. Pass `discovery: true` to see the choices again. Leave out `eventName` during discovery.

```sh
gwg-seo reports run analytics.conversions --project example --params '{"discovery":true}'
gwg-seo reports run analytics.conversions --project example --params '{"eventName":"demo_submit","startDate":"2026-11-01","endDate":"2026-11-30","limit":100}'
```

Without a local project, use `--params '{"property":"123456789","discovery":true}'`. The event name must start with a letter and use up to 40 Unicode letters, numbers or underscores. The exact filter distinguishes `Demo_Submit` from `demo_submit`. Google documents [event naming rules](https://support.google.com/analytics/answer/13316687) and [collection limits](https://support.google.com/analytics/answer/9267744).

### Example 1. The busiest event was a page view

These fictional rows come from the local test suite. The values illustrate a decision, without exposing any customer account.

| Event name | Event occurrences | GA4 key events | What to verify |
| --- | ---: | ---: | --- |
| `page_view` | 845 | 0 | A view indicates that a page loaded. Check which action someone took next. |
| `sign_up` | 19 | 0 | Does the event fire after successful account creation or on the first form step? |
| `demo_submit` | 12 | 10 | Does the trigger record a booked appointment, a submitted enquiry or an attempted submission? |

A trial team might select `sign_up` after verifying its trigger. A demo team might select `demo_submit`. The key-event column alone cannot make that choice. Google’s [GA4 API schema](https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema) distinguishes `eventCount` from `keyEvents`. Marking an event as a key event affects subsequent reporting. A historic zero cannot establish the current configuration. If the counts differ, check the effective date and the event’s counting settings before interpreting the difference.

### Example 2. Where the 12 actions came from

This fictional performance fixture uses the selected event and the same two metric columns.

| Landing path | Session source | GA4 default channel | Occurrences | Key events | Group |
| --- | --- | --- | ---: | ---: | --- |
| /pricing | google | Organic Search | 6 | 5 | organic |
| /demo | chatgpt.com | Referral | 3 | 3 | assistant |
| /pricing | newsletter | Email | 2 | 1 | other |
| /article | (not set) | AI Assistant | 1 | 1 | assistant |

The two pricing rows accounted for eight occurrences, six from organic search. The assistant group contained four occurrences. Only three had a recognizable ChatGPT source. The other row had a channel label without a named assistant. Crediting all four to ChatGPT would invent source evidence.

The total was 12 occurrences and 10 key events across the returned combinations. A person can trigger the same event more than once. The report has no deduplicated leads, confirmed attendance, sessions denominator or CRM revenue. For a qualification check, reconcile an authorized aggregate CRM cohort with the same dates, campaign rules and definition of success. Keep the GA4 counts separate.

Google defines [landing page and session source](https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema) at session scope. The landing path comes from the first pageview. A visitor who entered on pricing and booked on a calendar page can therefore appear against pricing. This report cannot prove that the entry page caused the action. A shared GA4 property with multiple hosts can combine identical paths across sites. Check the property scope before crediting one host.

### How channel grouping works

- `organic` means the GA4 session default channel was Organic Search.
- `assistant` includes the GA4 AI Assistant channel and Referral rows whose session source matches a recognized assistant host in GWG SEO’s source list. The optional `assistant` name is a separate host-based hint.
- `unknown` covers missing, grouped, redacted or unassigned channel values. `other` covers remaining assigned channels, including paid traffic. A recognizable host on a paid or organic session does not override the assigned channel.
- A campaign parameter can influence GA4’s source. A matching host cannot prove that an assistant cited a specific page. Google AI feature clicks in Search Console, GA4 session sources and server-log crawler requests measure different activity.

### Example 3. Three occurrences in a limited report

A fixture set `limit` to 1. GA4 reported nine available combinations and returned one row with three occurrences and 2.5 key events. The report preserved that fractional metric, marked coverage partial and showed `truncated: true`. The defensible statement is “Three occurrences appeared in the one returned row.” The remaining eight combinations could change the total and channel mix.

Read the following fields before using the preview in a decision.

| Evidence | Interpretation and next action |
| --- | --- |
| `observed: false` and null totals | No usable performance rows came back. Verify access, event spelling, date window and the trigger. Keep the metric unknown. Discovery also leaves totals null because no single event is selected. |
| `observed: true` and a count of 0 | GA4 returned a row with zero occurrences. The setup process requires a positive count to save a new choice. |
| `thresholded`, `sampled` or `groupedOther` | GA4 reported thresholding, sampling metadata or grouping under `(other)`. Inspect [Google’s response metadata](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/ResponseMetaData) and compare with the same GA4 report scope. |
| `truncated: true` | The requested limit omitted combinations. Increase the limit up to 500 or narrow the window. Do not scale a top-row result proportionally to all rows. |
| `keyEvents: null` | If Google rejects the combined metric request with HTTP 400, the report retries once with event count alone. Missing key events stay unknown. Permission, quota and service errors propagate. |
| `[redacted]` | Some paths or source values contained potentially sensitive information. Multiple distinct original rows can share a redacted label. |

In discovery, `events` contains selectable names and `observed` indicates whether any were returned. In performance mode, `rows` contains landing-path, session-source and channel combinations. `totals` and `byChannel` aggregate only those rows. A missing channel supplies no measured zero. Both modes default to a maximum of 500 rows, ordered by event count. If a rare action falls outside discovery, preview its known exact name directly.

Dates use [inclusive GA4 date ranges](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/DateRange). GWG chooses the default end date from the UTC calendar and backs off three days to allow for processing. On December 13, 2026 the default ran November 13 through December 10. GA4 reports its property’s calendar days. Check the property time zone when comparing CRM or server timestamps. Supplying just an end date selects the 28 days ending on that date.

## Check what will change

If discovery returns an empty list, type the confirmed event name or cancel. The picker requests that event directly and keeps the previous choice if it cannot verify a positive count. A preview shows `wouldPauseCheckpoints`. After saving, inspect `checkpointStatus` in the setup result or a successful `remember` response. [Review the separate approval for organic checks](organic-checkpoints.md#when-the-weekly-choice-changes) before expecting the next follow-up to read GA4.

## Use the event in a daily priority decision

Inspect [rankingScope](priority-scope.md#why-the-same-name-can-describe-an-earlier-choice) in the full report, CSV or brief. Only a complete breakdown tied to the current project can inform the organic event adjustment. A matching name alone cannot establish this. Confirm with the owner before storing a breakdown that contains landing paths and sources.

## Use the saved choice in a weekly review

```sh
gwg-seo reports run reporting.progress --project example
gwg-seo reports run analytics.conversions --project example --params '{"startDate":"2026-12-04","endDate":"2026-12-10"}'
```

The default progress window for the saved goal covers seven days ending three days ago. In the December 13 fixture that meant December 4 through December 10. `conversionGoal` shows the saved event, business label, dates and **all-channel** counts. Use the second report with matching dates to inspect organic and assistant rows. Changing the selected event changes the definition of success. Keep the cutover date in your notes before comparing weekly summaries. If Google access fails, progress preserves the local choice and leaves its counts unknown.

## Use Node or a local MCP agent

The Node helper returns up to 500 recent choices sorted by count. Pass an authorized Google context or use your existing local login. Use the full report to see coverage flags as well.

```js
import { conversionEvents, runReport } from '@getwickedgrowth/seo'

const property = '123456789'
const choices = await conversionEvents(property, {})
console.table(choices)

// Supply the exact name only after a person chooses it.
const preview = await runReport('analytics.conversions', {
  property,
  eventName: 'demo_submit',
})
console.log(preview.coverage, preview.data.byChannel)
```

For a local MCP client, use `seo_describe` and `seo_run` with report ID `analytics.conversions`. To persist an explicitly approved choice, supply an existing project with the same configured GA4 property, the exact event name and `remember: true`. The optional `conversionLabel` belongs only on a save request. A positive observation is required. The report returns `remembered: true` after saving. To change the project’s property, use the CLI setup flow.

```json
{
  "project": "example",
  "eventName": "demo_submit",
  "conversionLabel": "Confirmed demo booking",
  "remember": true
}
```

### Copy this prompt

> Use @getwickedgrowth/seo locally. Ask for my project or numeric GA4 property ID. Run analytics.conversions with discovery enabled. Show recent exact event names, occurrence counts, key events, dates and coverage warnings. Ask which event records my completed business action and what it means. Wait for my choice. Preview only that exact event. Separate organic search, assistant signals, other and unknown channels by landing page. Explain missing evidence and repeat-event risk. Ask before saving the event to my local project. Do not change GA4, expose personal data or equate event counts with qualified leads or revenue.

## Verification and privacy

The report requests aggregate counts, landing paths without query strings, session sources and default channels. It requests no user IDs, event parameters, form contents or transaction records. It also strips query strings and fragments from returned paths and masks common personal routes and suspicious identifiers. Such filtering cannot recognize every private slug or campaign name. Inspect the output before sharing, keep labels generic and store reports locally.

The examples use fixtures. Run `npm run build` and `node --test test/conversions.test.mjs` to reproduce discovery, exact filtering, protected project choices, partial responses, redaction and weekly progress. These tests do not establish live compatibility with a particular GA4 property. For a live check, compare the same exact event, property, time zone, dates, channel dimensions and counts in an authorized GA4 report. Verify the tag against a successful action and a failed or duplicate attempt before relying on it.

On December 13, 2026, I also tested a live read-only property. Discovery returned events and an exact page_view filter reconciled with the event total across the returned landing-page and source rows. This tested the filter. It did not select a business conversion or establish a positive key-event case. Set GA4_PROPERTY_ID and authorized Google credentials, then run `node scripts/verify-conversions.mjs` from a built source checkout. Supply GWG_TEST_EVENT to use an explicitly chosen name for the smoke test. The script prints status and aggregate checks and keeps no goal.

## Preview a goal without returning the landing list

```sh
gwg-seo reports run analytics.conversions --project example --params '{"eventName":"Request_Demo","summaryOnly":true}'
```

Use the same parameters with the Node library or local MCP. This reads the breakdown locally. With an exact event, it returns an empty `rows` list while preserving `returnedRows`, `totals`, `byChannel` and `triggerCheck`. In the daily ranking fixture the guide had one event and pricing had ten. The preview showed eleven organic occurrences. A summary alone cannot weight individual pages. Request a full breakdown only with permission.

Check `rowCountKnown` before comparing `totalRows` with `returnedRows`. When GA4 omitted the count, the returned length supplies a lower bound. With `countScope: "returned-rows"`, sampling, thresholds, grouping, truncation or missing totals may limit the count. Reserve whole-breakdown claims for `requested-breakdown`. Even then, test the trigger before equating occurrences with completed actions.

## Which assistants referred sessions with my selected event?

I used a fictional booking service to test this. Its booking page fired `form_start` on entry and `Booking_Done` after confirmation. I chose the latter after checking that an abandoned attempt could not trigger it. Confirm the equivalent action on your property before measuring it.

1. Ask which completed action matters and whether retries count. Use `analytics.conversions` to list the exact event names with permission. A property can have many unrelated key events.
2. Confirm one case-sensitive name and the measurement dates. To count assistant signals for that event, replace the fictional property ID, event and dates in the second command. Omit eventName to review traffic alone.
3. Read selectedEvent.current and selectedEvent.previous separately. Check gaps and triggerCheck before comparing counts. A missing observation leaves the count unknown. An explicit zero can be measured.

```sh
gwg-seo reports run analytics.conversions --params '{"property":"123456789","discovery":true}' --format json
gwg-seo reports run search.ai-referrals --params '{"property":"123456789","eventName":"Booking_Done","startDate":"2026-11-01","endDate":"2026-11-28"}' --format json
```

The selected event adds two filtered reads with a maximum of 500 rows each. The report combines an exact event name with a channel or referral condition using the [GA4 filter expression](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/FilterExpression). A rejected metric combination can trigger an event-count-only retry. The same matching rules are available in the monthly report CSV picker. Supply both Session source and Session default channel group. Keep identifiers out of the export.

| Fictional booking event evidence | Count | How I used it |
| --- | ---: | --- |
| ChatGPT in AI Assistant | 3 | Included in channelCount |
| ChatGPT in Referral | 1 | Included in referralCount |
| Claude in Referral | 2 | Included once |
| Unknown source in AI Assistant | 1 | Included without naming a provider |
| ChatGPT tag on Paid Search | 6 | Excluded from the assistant event subset |

I counted seven eligible occurrences. The broad traffic table answers a different question and can include paid sessions. Dividing these occurrences by the broad session count would mix populations. I kept paths with no usable landing page in unassignedCount and the event total. I used summaryOnly on analytics.conversions when I needed to withhold page and source details. No change appears when event reads are incomplete or recent days could still be processing. Review preliminary before quoting any session difference.

I verified the read on an authorized property with page_view as a control. The observed response established that the filter worked. A page view cannot confirm a qualified visitor or a sale.

## Follow a booking from setup through day 90

I ran this exercise with a temporary project, simulated GA4 responses and a
fictional pottery workshop. I used the real report catalog, conversion prompts,
issue ledger and weekly job runner. The test replaced the page and provider
responses locally. No Google account or scheduler installation was involved.

From a built source checkout, run the following command.

```sh
node scripts/benchmark/onboarding.mjs
```

The event list put `page_view` first. I picked `Booking_Completed`, declined
the first save and checked that the project still had no event. On the second
attempt I reviewed 308 occurrences across all channels over 28 days. Of those,
168 came from Organic Search. I saved the choice for weekly reporting and
separately approved organic checks for a single site. I accepted a title issue,
changed the simulated HTML, recorded June 1 as the shipment date and checked
the updated page.

| Days on each side of June 1 | Organic before | Organic after | Difference | Latest seven days across all channels |
| --- | ---: | ---: | ---: | ---: |
| 7 | 14 | 21 | +7 | 84 |
| 28 | 56 | 84 | +28 | 84 |
| 56 | 112 | 168 | +56 | 84 |
| 90 | 180 | 270 | +90 | 84 |

I excluded June 1 from both sides. I checked the seven days after shipment on
June 11, allowing three days for data to arrive. Each day had three organic
events on the repaired page, four on another page and five paid events. That
explains both 21 and 84. The longer windows overlapped, so adding their
differences would count the same days several times. The title change and
the higher counts coincided. These observations cannot establish cause.

I repeated each job. The seven-day summary refreshed, and the same eight
organic requests covered all four pairs. Clearing organic approval kept the
four historical checks. Clearing the weekly event then stopped the summary
read. See [recovery when settings change](scheduled-evidence.md#when-settings-change-during-a-job).

**Copy this prompt**

> Use @getwickedgrowth/seo in the local source checkout. Inspect scripts/benchmark/onboarding.mjs
> and run it against the compiled fixture only. Explain the difference between
> 21 organic occurrences and 84 weekly occurrences. Check whether the runner
> counted any window twice. Keep the exercise separate from my account, ask
> which completed business action matters, and wait before any real read or write.
