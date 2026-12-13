# Did the action that matters change after a release?

Suppose a pricing edit went live on November 1. Search clicks rose the following week. Before you credit the edit with new bookings, check whether the booking confirmation event also rose in sessions that started on that page through organic search.

## Choose your event and scope

1. Ask the owner which completed action matters. A form view, a submit attempt and a confirmed booking describe different steps. Verify the trigger on a successful completion and a rejected submission. Check that a refresh does not fire it again.
2. Use an authorized Analytics property and the [event picker](conversions.md). The terminal shows recently observed names. Choose the case-sensitive name and confirm its business label. You can use existing read-only service-account access.
3. Confirm the property measures one origin and distinct paths identify the pages. Stop if the same path represents different products through parameters or appears across domains. The landing-page report cannot distinguish those visits safely.
4. Enable outcome checks separately. The command previews the property, event and origin and asks permission before changing the local profile. This lets subsequent outcome runs read historical and new windows. It installs no scheduler.

```sh
gwg-seo project conversions example
gwg-seo project checkpoints example
gwg-seo reports run issues.outcomes --project example --params '{"record":false}'
```

The preview makes the authorized reads and leaves the ledger alone. To persist the checkpoints, run again without the preview flag. An installed weekly job uses the same setting. You can stop future comparisons without deleting any measurements or clearing the separate all-channel summary.

```sh
gwg-seo project checkpoints example --clear
```

## Preview one issue from an agent

The CLI, local MCP and Node library accept the same report parameters. The example below uses a fictional issue ID. Set the numeric property, event and origin to the values already confirmed for your project. To opt in for one run, pass the object directly to `issues.outcomes`. To opt out for this run, use `outcomeGoal: null`. To enable future reads, pass the object to `project.profile` with `action: "set"` only after approval.

```js
import { runReport } from '@getwickedgrowth/seo'
const report = await runReport('issues.outcomes', {
  project: 'example',
  ids: ['123456789abc'],
  record: false,
  outcomeGoal: {
    property: '123456',
    eventName: 'booking_confirmed',
    singleOrigin: 'https://www.example.com'
  }
})
console.log(report.data.conversionUpdates)
```

## Interpret the comparison

| Window | Before a November 1, 2026 release | After the release | Earliest check |
| --- | --- | --- | --- |
| 7 days | Oct 25 to 31 | Nov 2 to 8 | Nov 11 |
| 28 days | Oct 4 to 31 | Nov 2 to 29 | Dec 2 |
| 56 days | Sep 6 to Oct 31 | Nov 2 to Dec 27 | Dec 30 |
| 90 days | Aug 3 to Oct 31 | Nov 2 to Jan 30, 2027 | Feb 2, 2027 |

The dates exclude shipping day. Each interval ends at least three days before today. Search Console and Analytics can interpret dates in different time zones. The event filter is exact and case-sensitive. The channel filter uses session default channel group equal to Organic Search. That includes organic search engines beyond Google. The landing page is where a session began. A booking can happen elsewhere in the session.

**Worked examples with fictional counts**

- Five bookings before and eight after produced a change of three, or 60%. Ask who changed tracking, whether a promotion ran and how often people booked twice. This small sample cannot establish the effect of the edit.
- An observed zero before and four after produced a change of four. The percentage stayed empty because the denominator was zero. An absent row would leave both changes unknown.
- A template fix touched three pages. One page disappeared from the second breakdown. The first count stayed available and the comparison remained unknown. Inspect that page's tracking and landing URL. Retry missing windows with `recheckMissingEvents: true` when the export is complete.

## Coverage and recovery

The report requests at most 24 distinct GA4 date windows in one run, reusing each across issues. It withholds comparisons when a window reaches the 5,000-row ceiling, shows sampling, grouping or thresholding, or has ambiguous or unusable paths. An unavailable window has an explanation in `conversion.before.reason` or `conversion.after.reason`. Changing the project event, property or origin requires a matching confirmation. An existing measurement keeps its own scope.

Temporary failures and deferred windows retry independently. A successful window retains its original count and observation time. To narrow a retry, pass a list of issue IDs. A GA4 retry leaves a completed deployment check and its Search Console dates intact. A new shipment archives the earlier checkpoints. The current weekly summary shows recently computed checks individually. Never sum across overlapping pages, issues or windows. A repeated occurrence is possible, and a positive count cannot establish unique leads, deal value or a causal lift. GA4 counts do not determine deployment status or train the search ranking model.

## Prompt to copy

> Use @getwickedgrowth/seo locally. Ask which completed action to measure. Confirm the exact saved GA4 event, single-origin property, affected URLs and actual shipment date. Ask before reading account data. Preview issues.outcomes with record false. Show the before and after windows, organic event counts, missing rows, deployment result and Search Console comparison separately. Explain any change in plain language and list competing explanations. Do not save, schedule, send or deploy anything without my approval.
