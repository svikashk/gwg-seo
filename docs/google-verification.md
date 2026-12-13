# Verify Search Console and GA4 reads

## What has actually been checked?

The [December 13, 2026 service-account notes](../README.md) record live
Search Console and GA4 landing-page rows, overview changes and one URL
Inspection response. Decay and assistant referrals had no qualifying rows
that week. The [conversion notes](conversions.md) record a separate live
discovery and `page_view` count comparison. Neither record establishes a
positive business key event, a live interactive OAuth login, Google AI
feature coverage or an assistant-driven conversion.

I ran the expanded verifier on December 13 using the existing GWG read-only service account. For December 2 through 8, 2026, discovery returned eight events. The technical control, `page_view`, reconciled across discovery, a separate exact query, 136 landing and source rows, and the channel totals. There were no positive key events for that control. Search Console reached its 100-row sample limit. Both decay and AI referrals had no qualifying results. No business action was selected or saved.

I ran `node scripts/verify-event-windows.mjs` with the same control. This separate read requires GA4_PROPERTY_ID, GOOGLE_APPLICATION_CREDENTIALS and GWG_TEST_EVENT. It checks two seven-day windows around a calendar boundary twelve days ago. Comparing the Organic Search filter with the all-channel breakdown matched all 18 recorded paths in November 24 through 30 and all 23 in December 2 through 8. December 1 was a technical boundary. No deployment was assumed. The [full workflow](organic-checkpoints.md) used fixtures for real-world edge cases, retries and longer windows.
From a built source checkout, `node --test test/verify-google.test.mjs`
uses synthetic responses. It needs no credentials.

## Run an authorized read-only check

Set `GSC_SITE`, `GA4_PROPERTY_ID` and an authorized service-account file
path in `GOOGLE_APPLICATION_CREDENTIALS`, or use a short-lived
`GWG_GOOGLE_ACCESS_TOKEN`. Keep secrets outside the checkout. The verifier
uses temporary local storage and cannot test a saved interactive login.
Supply `GWG_TEST_EVENT` only after choosing the exact case-sensitive event.
Without it, the verifier checks discovery and skips the selected-event test.

```sh
node scripts/verify-google.mjs
```

The script uses Google API quota. It reads seven inclusive days ending five
UTC calendar days ago. Search Console and GA4 interpret those dates in their
respective reporting time zones. URL Inspection reads one recorded verdict
for an HTTPS result without a query string. It never requests indexing.
No project selection, tag or Google setting changes. Output contains fixed
check names, statuses, aggregate row counts and coverage signals. It omits
properties, URLs, event names and provider error messages.

## Interpret the result

| Status | What to do |
| --- | --- |
| `ok` | The specific check passed on the returned rows. Check `coverage` and `rowLimitReached` before treating a sample as exhaustive. |
| `empty` | No qualifying decay or assistant rows appeared. Repeat with a property that has known examples before relying on positive-case behavior. |
| `skipped` | No event was chosen. Use [event setup](conversions.md) to identify the action before requesting an exact check. |
| `incomplete` | Check missing dates, limited rows, sampling, privacy thresholds, grouped values, unavailable key events or an absent event. Repeat on a property with sufficient observations. |
| `failed` | Check permissions, input or API errors. For a count mismatch, reproduce the same dates and exact event in GA4 before relying on the report. |

Exit code 1 means a failure, 2 means incomplete evidence without a failure
and 0 means neither condition occurred. A zero exit can include skipped
or empty checks.

The test compares discovery with a separate exact event-name query, the
landing-page and source rows, channel sums and preview totals. In one
fixture, eight plus four occurrences reconciled to 12 and fractional key
events of 2.25 plus 1.25 reconciled to 3.5. A complete count of 15 in the
independent query failed. Returning only one of two landing rows made
the check incomplete. A successful comparison with `positiveKeyEvents:
false` establishes only the observed zero. Counts cannot establish
distinct leads, revenue or correct tag timing.

**Copy this prompt**

> Use @getwickedgrowth/seo from a local source checkout. Run the offline Google verifier fixtures. For a live read, wait for authorization and my chosen GA4 event. Return the status of each check, distinguish empty, skipped and incomplete evidence, and tell me whether a positive key-event count reconciled. Keep identifiers private. Do not save a goal or change Google settings.

## December 13, 2026 read-only check

I used authorized service-account access. Search Console returned 100 rows at the configured cap, one URL inspection and 20 overview rows with coverage limits. The decay sample returned no candidates. GA4 returned 25 analytics rows and eight event names. I filtered on `page_view` as a technical control and reconciled 136 breakdown rows and two distinct seven-day Organic Search windows with 18 and 23 paths respectively. I saved no goal. The sample had no positive key-event count for this control and no assistant referrals. Positive examples for those branches still rely on fixtures. This check did not exercise desktop OAuth.
