# Keep GA4 choices attached to the right project

I tested these scenarios with two fictional sites, a temporary local store and simulated GA4 responses. The example IDs and event names are placeholders. Use a project you control and a property you have permission to read.

## Check the project first

```sh
gwg-seo project show sample
```

Check the URL, Search Console site and GA4 property together. A property can serve several sites. An event name alone cannot tell you which site collected it. Ask the person responsible for the funnel which completed action counts and whether a retry should count again.

I used `book_demo` for a confirmed booking in the example below. An event fired when someone opened the form would answer a different question. Check the actual trigger before saving the name.

## Keep existing settings during setup

I supplied the Search Console site again on an existing project with the same URL.

```sh
gwg-seo project add sample --url https://sample.example/ --site sc-domain:sample.example
gwg-seo project show sample
```

The second command still showed property `123`, event `book_demo` and label “Demo booked”. The command preserved those fields because I omitted them. If an existing name points to another URL, inspect it and choose a separate name for the other site. The saved history belongs to the original project.

To preview a different property, specify the exact event as well.

```sh
gwg-seo project conversions sample --property 456 --event Demo_Confirmed --label "Completed meeting"
```

In an interactive terminal, inspect the event, property, dates, coverage warning and count before accepting the final prompt. Press Enter at confirmation to decline. In a noninteractive run this command returns a preview. Use `--confirm` only after the owner approves that exact change. A successful save changes the local property and weekly event choice. It leaves Google's settings untouched.

| What happened in the exercise | What to do next |
| --- | --- |
| Discovery showed a partial list without `Demo_Confirmed`. | Type the exact name, preserving case, or use the command above. The tool requests that event directly. A missing row still leaves its count unknown. |
| Six occurrences appeared, with zero reported key events. | Check whether the six actions recorded the intended outcome and whether repeats are acceptable. A zero in the key events column cannot settle how Google is configured today. |
| GA4 returned a 403 or no matching rows during an existing project's replacement. | Check property access, dates and spelling. Keep the previous choice until a positive preview and approval. |
| Two projects shared a property, but the command selected one and its JSON named the other. | Correct the project before retrying. The CLI refused the conflicting request before reading Google or changing either record. |

For an existing project, `project add` also stages a supplied event before replacing its settings. A property-only change to a different saved GA4 property stops with instructions to preview an event. A brand-new project can still be created when event setup fails. When the first explicit event preview returns `projectCreated: true` with `saved: false`, the project exists but the weekly event remains unset. Inspect `observed`, `totals.count`, `organicOccurrences`, `countScope` and `nextStep`. An unavailable provider returns an error and a recovery command. A second attempt can use the same project. Check `project show` and retry `project conversions` before relying on weekly totals.

## Use a single source for each explicit choice

When running a report, use the command flags or the JSON for project, site, URL, GA4 property, event and dates. If you supply an explicit field twice, both values must agree. This includes JSON passed to `--params-stdin`. Project defaults still fill omitted fields. An explicit property override for a read does not transfer the saved event to that property.

```sh
gwg-seo reports run analytics.conversions --project sample --params '{"discovery":true}'
gwg-seo reports run analytics.conversions --project sample --params '{"eventName":"Demo_Confirmed","summaryOnly":true}'
```

Review aggregate counts before requesting landing paths. For a Node integration, use actual booleans for `configureConversions` options `confirm` and `clear`. A string such as `"false"` raises an input error. For a local MCP integration, read [the exact event and save parameters](conversions.md) before using `remember`.

## Copy this request into your agent

> Use @getwickedgrowth/seo locally. Show the current project, URL, property and saved conversion choice. Ask which completed business action matters and whether repeats count. Ask before reading the specified GA4 property. Show recent choices and warn me if discovery is incomplete. Wait for my exact event name. Preview that event with summaryOnly enabled and include dates, coverage, Organic Search occurrences and key events. Keep missing numbers unknown. Ask before changing any saved choice. If the project or property is ambiguous, stop and ask me to resolve it.

To replay the offline tests in a built checkout, run `node --test test/project-safety.test.mjs`.

## Retire a project without transferring permissions

`gwg-seo project remove sample` removes the project configuration and disables scheduled notifications. The local profile, saved webhook address and issue history remain. Changing the origin through the Node library also disables scheduled notifications. A local record keeps the original origin so another site cannot inherit that name. Remove any installed schedule separately. Recreating the original project can bring back its history. Review its profile before enabling notifications again. Confirm organic GA4 tracking separately. For a different site or a name with older unbound history, choose a fresh name.

Before applying a project change, the CLI checks that an output file is new and its directory is writable. If a race or a disk failure prevents writing after a change, use `project show` and `project.profile` to check the saved state before retrying.

## Check setup offline

Run `gwg-seo project status demo` before a handoff. Replace demo with the saved
name. Keep the output local if the list of configured providers is sensitive.
The report omits saved names, URLs, property IDs, labels and credential values.
It checks environment flags and local settings. It cannot confirm Google access,
a working event trigger, successful past runs or a scheduled job.

For example, suppose a team switched from a form click to a completed booking.
The weekly event could read `selected` while the checkpoint state reads
`paused`. Verify that a confirmed booking fires once. Count resubmissions
separately and check whether one person can book twice. Ask the owner which
action counts. A GA4 event count alone cannot establish how many buyers converted.

| Saved status | Next step |
| --- | --- |
| Event unset or invalid | Agree on the completed action. Ask permission for a GA4 preview with `gwg-seo project conversions demo`. |
| Checkpoints off | Leave them off unless the owner wants organic outcome measurement. |
| Checkpoints paused | Confirm the exact property, event and single origin again with `gwg-seo project checkpoints demo`. |
| Checkpoints active | Verify the job and completed runs separately. Active describes permission only. |
| Unknown | Check the project name and saved profile privately. Recover a valid copy and rerun status before any connected check. |

For local MCP, use this prompt with @getwickedgrowth/seo.

> Run seo_run with {"id":"setup.status","params":{"project":"demo","localOnly":true}}.
> Explain whether I selected a weekly GA4 event and whether I separately approved
> organic follow-ups. Ask which completed action matters and how repeat actions
> should count. Keep settings private. Stop before network reads or saved changes.

A connected check can read Search Console and the website. Setting
`checkGoogle: false` alone still allows robots.txt and sitemap requests
for a URL or saved project. Use `localOnly: true` to skip both.
