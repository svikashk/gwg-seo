# Check a domain’s registration date and a page’s favicon

Use these two public checks before a migration, after a rebrand or while reviewing a new domain. Both use the same identifiers and inputs in the CLI, Node library and MCP catalog. Both have `requires: ["web"]` and `providerCostUsd: 0`. They require no credentials. Normal network charges, registry quotas and site access policies still apply.

## Read a public registration record

```sh
gwg-seo reports run site.registration --params '{"domain":"getwickedgrowth.com"}'
```

Start with the exact registered name from the registrar. For a site at `https://www.shop.example.co.uk/pricing`, enter `example.co.uk` if that is the name on the registration receipt. The input accepts a bare Unicode or ASCII name. The report converts internationalized names to ASCII and removes a final root dot. It deliberately preserves labels like `www`. That keeps a record for one name from being silently attributed to another.

The engine requests the [IANA bootstrap list](https://data.iana.org/rdap/dns.json), matches the longest label suffix per [RFC 9224](https://www.rfc-editor.org/rfc/rfc9224.html#section-4), then asks one listed public HTTPS registry for that exact domain. It accepts only a matching domain object and an unambiguous [RDAP registration event](https://www.rfc-editor.org/rfc/rfc9083.html#section-4.5). It ignores renewal dates, registrar transfers, attached contacts and dates on nested objects. It never uses the oldest date anywhere in the response as a substitute.

### Four public records checked on December 13, 2026

These were live, unauthenticated GETs. Timestamps are UTC. The registry links show current records, which can change. The table rounds times for readability. The calculation used the full timestamps.

| Registry response | Registered | Checked | Full days elapsed |
| --- | --- | --- | ---: |
| [getwickedgrowth.com](https://rdap.verisign.com/com/v1/domain/getwickedgrowth.com) | 2025-01-09 08:23:18 | 05:28:16 | 702 |
| [example.com](https://rdap.verisign.com/com/v1/domain/example.com) | 1995-08-14 04:00:00 | 05:30:18 | 11,444 |
| [nodejs.org](https://rdap.publicinterestregistry.org/rdap/domain/nodejs.org) | 2009-09-29 14:50:55 | 05:30:20 | 6,283 |
| [iana.org](https://rdap.publicinterestregistry.org/rdap/domain/iana.org) | 1995-06-05 04:00:00 | 05:30:22 | 11,514 |

The first row illustrates why calendar subtraction can differ by one day. The check ran almost three hours before that day’s registration anniversary. The formula was `floor((asOf - registeredAt) / 86,400,000)` in milliseconds. `ageDays` advanced only after another full 24 hours. The two .org records also carried fractional seconds, which the calculation retained to the millisecond.

For a migration, save the source and destination results with `asOf`, `registeredAt` and `registryUrl`. Compare the registration history with your invoices, DNS changes and deployment records. A public registration event alone cannot date the website launch, identify previous owners, establish continuity of use or explain a ranking change.

| If you see | Next step |
| --- | --- |
| `ageDays: null` and no `registryUrl` | Check the suffix and registry directly. The bootstrap list failed or lacked a supported HTTPS service. |
| HTTP 404 | Check for an extra subdomain and confirm the exact name with the registrar. A 404 cannot establish availability. |
| HTTP 429 | Stop retrying and respect the registry’s rate limit. |
| HTTP 200 and `coverage.status: "unavailable"` | Read `coverage.reasons`. The response may be malformed, mismatched, missing a date, internally inconsistent or dated in the future. Retain the unknown value. |
| A very recent registration for an old brand | Verify whether the business moved domains or the registration lapsed. Preserve records before drawing conclusions. |

**Privacy and boundaries.** IANA receives a bootstrap request. The selected registry receives the normalized name. Neither endpoint is caller-configurable. The report declines redirects and referrals, refuses private destinations and reads at most 2,000,000 bytes of bootstrap data and 1,000,000 bytes of registry data. It omits raw records, entity details and contact information from its output. Keep confidential acquisition targets out of public lookups.

### Copy this prompt for a registration check

> Use @getwickedgrowth/seo to run site.registration with {"domain":"getwickedgrowth.com"}. Report the normalized name, registry URL, HTTP status, UTC registration event, check time and whole days elapsed. If age is unknown, quote the coverage reason and suggest the next verification step. Keep registrar contacts private. Do not infer website age, domain availability or SEO value. Use only this free lookup.

## Inspect a homepage icon

```sh
gwg-seo reports run page.favicon --params '{"url":"https://www.getwickedgrowth.com/"}'
```

Begin with the public homepage on the exact host that should appear in search. Check `pageUrl` after any same-origin redirects. The report reads the server HTML, resolves the first base URL and looks for `icon`, `shortcut icon`, `apple-touch-icon`, `apple-touch-icon-precomposed` and `mask-icon` link relations. It treats `shortcut icon` as `icon`. If the HTML lacks a standard icon declaration, it also probes `/favicon.ico` and labels that row `fallback`.

### Four homepages checked on December 13, 2026

| Public page | What the check observed | What to do with that evidence |
| --- | --- | --- |
| [GWG](https://www.getwickedgrowth.com/) | [AVIF](https://www.getwickedgrowth.com/favicon.avif), HTTP 200, 8,336 bytes, 256 × 256 | The declared type, server type and primary item agreed. Confirm the design remains legible at browser-tab size. |
| [Node.js](https://nodejs.org/) | The homepage led to `/en`. Its [PNG](https://nodejs.org/static/images/favicons/favicon.png) returned HTTP 200, 1,130 bytes, 32 × 32. | This square icon cleared the minimum below. Consider a larger original for high-density displays. |
| [IANA](https://www.iana.org/) | A single [ICO](https://www.iana.org/static/img/bookmark_icon.e14a2530b3e9.ico) returned HTTP 200 and 7,406 bytes. Its directory listed 16 × 16, 32 × 32 and 48 × 48. | Preserve all useful sizes when replacing a multi-image file. Counting links alone would miss two sizes. |
| [Example.com](https://example.com/) | The HTML contained one inline data URL. The report skipped the payload. The robots request also returned 404. | Inspect the embedded icon locally. If you need a separately fetchable asset, link a public image. An omitted payload supplies no evidence of a broken file. |

[Google’s favicon guidance](https://developers.google.com/search/docs/appearance/favicon-in-search) calls for a square icon at least 8 × 8 pixels and recommends a size larger than 48 × 48. A 32 × 32 square therefore meets the minimum. The report flags smaller raster dimensions or the absence of a square size. Search engines make their own display decisions.

| State or finding | How to verify and fix |
| --- | --- |
| `observed` | The image header was recognized. Read `issues` as well. A 200 response can have the wrong type, an incorrect `sizes` declaration or a non-square image. |
| `failed` | Check for an empty link, malformed URL, 404, 410, HTML error page, empty body or an invalid ICO directory. Correct the asset path or server routing before changing the image. |
| `unknown` | Verify the HTTP status, robots policy and content type. Recheck the complete file locally if the header was inconclusive. |
| `skipped` | Inspect inline data in browser developer tools. For an external host, verify that you trust it before enabling `includeExternal`. |
| Fallback only | A browser might locate the root file. Add an explicit link in the homepage head so consumers can discover a stable URL. |

For example, if the actual file is a 64 × 64 PNG, the corresponding HTML can be as simple as this.

```html
<link rel="icon" href="/favicon-64.png" type="image/png" sizes="64x64">
```

Update the site icon in WordPress, the theme favicon in Shopify, site favicon settings in Webflow or the domain’s branding settings in HubSpot CMS. For Next.js, inspect the root layout’s icon metadata or the App Router icon file. Check the final deployed HTML after caching and redirects. Verify the actual file and dimensions before copying the example values. A local preview can use a different host or asset path.

### Scope and repeatability

- The first ten matching declarations are inspected in document order. Duplicate requests share a response. The report retains each declaration so you can spot conflicting metadata.
- Each icon request reads at most 65,536 bytes. `bytesRead` is the amount inspected. When `bodyComplete` is false, the total file size remains unknown. A session allows up to 32 requests including robots and redirects, with up to five redirect hops per asset. It honors the GWG-SEO robots policy. It cannot prove that Googlebot-Image fetched the icon.
- The checker reads PNG, GIF, JPEG, WebP and ICO headers, SVG roots and primary AVIF item properties. It reports numeric SVG width and height when available. A viewBox alone supplies no intrinsic pixel size. Complex containers, oversized metadata, incomplete headers and unsupported images can remain inconclusive. The checker never decodes pixels, executes JavaScript, reads web app manifests or tests browser display.
- URL fields omit query strings and fragments. The server can still receive the original query. Use only public URLs. Cross-origin asset requests and icon redirects require `"includeExternal":true`. The shared crawler separately handles robots redirects.

### Copy this prompt for an icon audit

> Use @getwickedgrowth/seo to run page.favicon with {"url":"https://www.getwickedgrowth.com/"}. Show each declared icon and any fallback separately. Compare HTTP response, MIME type, header format, measured dimensions and declared sizes. Identify incomplete checks and explain the smallest correction supported by the evidence. Give me the exact command for rechecking after deployment. Keep cross-origin assets disabled, use no paid APIs and make no edits.

### Reproduce the local checks

```sh
npm run build
node --test test/identifiers.test.mjs
```

The automated suite mocks the registry transport and serves local HTTP fixtures. It covers exact-name matching, Unicode, suppression, unsupported suffixes, malformed records, rate limits, credential rejection, cross-origin redirects, blocked assets, primary AVIF dimensions and conflicting image metadata. The dated public examples above came from separate live checks.
