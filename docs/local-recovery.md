# Recover a saved keyword list

I opened a temporary store with four fictional lists. One held a single query, one was empty, one had a name that disagreed with its file and one contained truncated JSON. I got two usable entries and `unreadable: 2`. The report counted the empty list as a list with zero terms. Neither damaged record appeared in the inventory. I restored a valid copy before adding new terms.

## Check the inventory locally

```sh
gwg-seo reports run keywords.lists --params '{"action":"list"}' --format json
```

| Result | What I would check |
| --- | --- |
| Complete, zero lists and zero unreadable | Confirm the local store and machine before creating a new list. |
| Partial | Use the verified summaries. Check `data.unreadable` before relying on a total. |
| Unavailable | Every candidate failed validation or reading. Preserve the original files before attempting recovery. |
| `LIST_MISSING` | Check the requested name. Only add can create a missing list. |
| `LIST_INVALID` or a store read error | Keep the original untouched. Verify the format, permissions and backup first. |

The inventory omits unreadable record names and contents. A valid summary still includes the list name, term count and saved date when available. A separate `show` request reveals the selected keywords. Keep that output private.

## Recover one list

1. Check the local storage folder selected by `GWG_SEO_HOME`. Its default is `~/.gwg-seo`. Preserve a private backup and pause local writers before restoring a file.
2. Match the name to the file. For `keywords-core.json`, the saved name must be `core` if present. A record contains a `keywords` array and optional `name` and `updatedAt` fields. I used `{"name":"core","keywords":["pottery class","clay supplies"],"updatedAt":"2026-12-11"}` as an example. The reader accepts a calendar date or an ISO timestamp with a timezone. Older records can omit both metadata fields.
3. Check for unknown fields and duplicate terms after spaces and case are normalized. A list can hold up to 1,000 unique terms, each 1 to 200 characters after trimming. An empty array is valid. A missing array leaves the contents unknown.
4. Restore a verified copy with permission. Repeat the inventory and check the list locally. A successful check only establishes that the saved structure is usable. Compare with the original source to verify that every expected term survived.

## Recover two other local requests

I tested a dismissal without a reason and a future shipment date. Both failed and left the original issue intact. After a valid dismissal, I had to reopen the issue before recording a shipment. Confirm the actual release date before making any change in a real ledger. For an unknown issue ID, inspect `issues.list` for the selected project.

An unknown finding code returned `ISSUE_UNKNOWN`. I ran `site.finding-guide` without a code, selected `community-query-weak` from the returned list and requested that entry again. The guide explains how to verify a finding. It cannot establish that a site exhibits it.

## Prompt to copy

> Use @getwickedgrowth/seo locally. Run keywords.lists with action list. Report coverage, the number of usable lists and data.unreadable. Keep names and terms private. Explain how to verify a backup if a record failed. Stop before opening a list, editing files, changing an issue, contacting a provider or spending money.
