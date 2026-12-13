# Why did an allowed page return 403?

I tested five fictional requests against two paths. The robots file allowed pricing and disallowed the members section. Both addresses returned a 403 and a 200 at different times. Editing robots.txt would do little to explain why the same client got different responses one minute apart.

## Replay the five responses offline

Save the following fictional inputs as `policy.json`. The [AI crawler access checker](https://www.getwickedgrowth.com/seo/tools/ai-crawler-access-checker/) includes the same exercise in this development build.

```json
{
  "url": "https://shop.example/",
  "paths": [
    "/pricing",
    "/members"
  ],
  "robotsText": "User-agent: *\nDisallow: /members",
  "responseSample": {
    "source": "fixture",
    "rows": [
      {
        "agent": "GPTBot",
        "url": "https://shop.example/pricing",
        "status": 403,
        "observedAt": "2026-11-20T10:00:00Z"
      },
      {
        "agent": "GPTBot",
        "url": "https://shop.example/pricing",
        "status": 200,
        "observedAt": "2026-11-20T10:01:00Z"
      },
      {
        "agent": "GPTBot",
        "url": "https://shop.example/pricing",
        "status": 429,
        "observedAt": "2026-11-20T10:02:00Z"
      },
      {
        "agent": "GPTBot",
        "url": "https://shop.example/members",
        "status": 403,
        "observedAt": "2026-11-20T10:03:00Z"
      },
      {
        "agent": "GPTBot",
        "url": "https://shop.example/members",
        "status": 200,
        "observedAt": "2026-11-20T10:04:00Z"
      }
    ]
  }
}
```

```sh
GWG_SEO_TELEMETRY=0 gwg-seo reports run site.bot-access --params-stdin < policy.json
GWG_SEO_TELEMETRY=0 gwg-seo reports run site.bot-access --params-stdin --format csv < policy.json
```

| Path | Selected policy | Supplied responses | What I would check |
| --- | --- | --- | --- |
| /pricing | Allowed | 403, 200, 429 | Compare the first two request times with the application and edge logs. Review rate limiting separately. |
| /members | Disallowed | 403, 200 | Confirm which client made the successful request. Check whether this content needed authentication. |

The five observations represent two crawler and URL pairs. The report counts two denials, one on an allowed path. Both pairs also recorded success. Review the first source row for pricing. In JSON that is `data.http.rows[0]`. In the default CSV it is source row 1. The mixed results call for investigation before changing a rule.

## Choose the evidence

- `robotsText` evaluates a complete pasted policy of up to 500 KiB without requesting the site. Keep the collection time alongside it. Omit this field to read the public robots file with same-origin redirects only. The report never sends a crawler request to the page URLs to generate a sample.
- `responseSample.source` takes one of `fixture`, `probe` or `log`. Use separate runs for fictional rows, controlled observations and log claims. None verifies a visitor. A server response cannot establish indexing or citation.
- Supply 1 to 500 GET records for 1 to 50 distinct selected paths on one origin. Use absolute HTTP or HTTPS addresses in the records. Keep the original slash, query and parameter order. Exclude fragments and credentials. Match a single recognized HTTP crawler token to each row. [Google's crawler documentation](https://developers.google.com/crawling/docs/crawlers-fetchers/google-common-crawlers#google-extended) and [Apple's Applebot documentation](https://support.apple.com/en-ie/119829) explain why Google-Extended and Applebot-Extended are policy controls. The comparison excludes those names as HTTP clients.
- Use UTC times ending in Z, including seconds and up to three fractional digits. The same token, URL and timestamp may appear only once. If a log lacks precision for simultaneous requests, use the log workflow below. Never invent times to make duplicates pass.
- Keep IP addresses, cookies, raw headers, tokens and private query values out of samples. Policy reports and full JSON, HTML, Markdown and evidence CSV exports can include complete URLs. The response comparison CSV uses row and pair numbers in place of URLs. It still includes timestamps and agent names. Inspect it before sharing.
- The standard 2 MB output limit applies even within the row limits. For very long addresses, divide the work by origin and complete crawler and URL pairs so repeated observations stay together.

## Interpret the counts

`observations` counts requests. `pairs` counts distinct crawler tokens and exact URLs. `success` counts HTTP 2xx. `denied` counts 401, 403 and 451. `redirect` counts 301, 302, 303, 307 and 308. A 429 increments `rateLimited`. Other statuses, including 304 and 5xx, increment `other`. Inspect each row for the actual status.

`allowedButDenied` counts denied responses on allowed paths. `allowedButDeniedPairs` counts the affected pairs once each. `mixedPairs` includes any pair with both a denial and a 2xx. Missing or invalid policy evidence leaves permissions and the all-unknown conflict totals null. Check `unknownPolicy` before interpreting agreement. The original policy-only report retains its documented empty-policy fallback for missing files.

## Verify the requester separately

For an approved local log and site, run `site.ai-bot-fetches` after confirming that public policy and sitemap requests are appropriate. Use `verify: true` only when external range and DNS checks are authorized. These checks can disclose information about the request address to a resolver. A family-level network match does not prove why an agent requested a page.

```sh
GWG_SEO_TELEMETRY=0 gwg-seo reports run site.ai-bot-fetches --params '{"url":"https://shop.example/","file":"./access.log","verify":true}'
```

Look for `data.evidence` before reading `data.httpEvidence`. When verification is enabled, spoofed and unverifiable requests drop out first. Use a single-host log when no host is recorded. A single recognized token, exact sitemap path and query, a GET and HTTP 200 are required for a counted fetch. Similar labels, multiple product tokens, a HEAD request and a different query cannot establish that fetch.

`httpEvidence.sample` shows up to 50 allowed pairs with denials. Check `lastDeniedDay`, `ok200` and `rateLimited`. The field `alsoFetched` counts affected pairs with a 200. If verified requests are absent or the sitemap failed, report insufficient coverage. If a log omits edge denials, the sample cannot establish access at the edge.

## Copy into your agent

> Use @getwickedgrowth/seo to compare my dated robots.txt copy with sanitized GET observations. Ask for the exact origin, paths and source type first. Keep the inputs local and use site.bot-access with robotsText and responseSample. Return the observed response counts, unknown policy rows, denied pairs on allowed paths and mixed pairs. Point to source rows without sharing raw URLs. Explain which request to investigate first and why. Treat crawler identities as claims. Ask before using a live policy, log file, vendor ranges or DNS. Do not change access settings.

### Which name did the log actually contain?

I tested eight fictional requests from one address in a fixture range. Only one supplied a single supported vendor product, GPTBot/1.0. A link ending in /GPTBot, a longer name such as notGPTBot and a line naming both GPTBot and Googlebot all failed the vendor check. Repeated mentions of the same product count once per request. The parser also declines vendor attribution for agent strings over 4,096 characters. A generic bot suffix can appear under Other bots without receiving vendor credit. Keep the full user agent and original client address when exporting logs. A missing product or an address belonging to a proxy limits what the report can verify.
