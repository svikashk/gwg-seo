import type { IssueEntry } from './shared.js'

/** Verification guidance for public DNS, HTTP, TLS and favicon observations. */
export const issues: IssueEntry[] = [
  {
    code: 'spf-missing',
    meaning: 'The resolver returned no SPF policy for this exact name.',
    whyItMatters:
      'The mail owner needs the right sending domain to assess which senders the policy covers.',
    verify:
      'Confirm the envelope sender domain with the mail owner. Compare its complete TXT answer with the checked name and review any lookup errors.',
    falsePositives:
      'A web-only host may never send mail. Inbound MX records alone cannot establish outbound use.',
  },
  {
    code: 'spf-multiple-records',
    meaning:
      'The lookup returned multiple TXT records beginning with the SPF version marker.',
    whyItMatters:
      'Several policies at one name can prevent a receiver from evaluating an intended policy.',
    verify:
      'Count complete SPF records after joining the text fragments of each individual record. Compare that count with a fresh answer for the same domain.',
    falsePositives:
      'A single long TXT record can appear as several quoted fragments in a DNS viewer.',
  },
  {
    code: 'spf-lookup-limit',
    meaning:
      'The static expansion counted more than ten SPF terms that can require DNS lookups.',
    whyItMatters:
      'A sender whose evaluation reaches too many such terms can encounter a policy error.',
    verify:
      'Compare directLookups with totalLookups. Trace the included domains and active redirects, check expansionNotes and ask the mail owner which terms a representative sender reaches.',
    falsePositives:
      'An earlier match can end the evaluation. The static count cannot prove a delivery failure.',
  },
  {
    code: 'spf-pass-all',
    meaning:
      'The first all mechanism in the SPF record allows any sender that reaches it.',
    whyItMatters:
      'The catch-all can accept sources outside the mail owner’s intended sender list.',
    verify:
      'Locate the first all term in the original policy. Read its qualifier and the mechanisms that precede it, then compare the resulting scope with the documented sender policy.',
    falsePositives:
      'An unqualified all also means pass. A sender may have already matched another mechanism.',
  },
  {
    code: 'dmarc-multiple-records',
    meaning: 'Several DMARC policy records appeared at the same lookup name.',
    whyItMatters:
      'The receiving service may have no single unambiguous policy to apply.',
    verify:
      'Confirm the exact domain after the _dmarc prefix. Count separate policy records in the complete TXT answer and compare them with the owner’s records.',
    falsePositives:
      'A viewer may split a single policy into quoted chunks. Other TXT records can share the name.',
  },
  {
    code: 'dmarc-missing',
    meaning: 'The exact _dmarc lookup returned no recognized policy.',
    whyItMatters:
      'The report cannot establish the intended handling of mail for this name from that answer alone.',
    verify:
      'Confirm the domain shown to recipients. Check the exact lookup result, errors and any applicable parent policy with the mail administrator.',
    falsePositives:
      'A subdomain may inherit policy from its organizational domain. A website alias may have no mail role.',
  },
  {
    code: 'dmarc-policy-none',
    meaning:
      'The published DMARC policy requests no quarantine or rejection through its main policy field.',
    whyItMatters:
      'The domain owner may expect an enforcement policy while the observed record requests monitoring.',
    verify:
      'Compare the main policy with the mail owner’s current rollout stage. Review subdomain policy and reporting destinations separately.',
    falsePositives:
      'A monitoring phase can be intentional. A receiving service may apply independent filtering.',
  },
  {
    code: 'dmarc-no-reports',
    meaning:
      'The report found no aggregate reporting destination in the DMARC record.',
    whyItMatters:
      'The team cannot rely on this record to direct aggregate reports to a known mailbox.',
    verify:
      'Inspect the complete rua field with the mail administrator and confirm how the team checks for aggregate reports. Keep reporting addresses out of public notes.',
    falsePositives:
      'The team may use other monitoring. A forensic reporting address serves a different purpose.',
  },
  {
    code: 'dkim-selector-missing',
    meaning:
      'A supplied selector returned no recognized key or an empty public key indicating revocation.',
    whyItMatters:
      'The checked selector may no longer identify a usable key for its signing domain.',
    verify:
      'Compare the selector and signing domain from a recent authorized message with the requested pair. Read found, revoked and any lookup errors together.',
    falsePositives:
      'The service may have rotated a key or signed through another domain. An old selector can be deliberately retired.',
  },
  {
    code: 'caa-missing',
    meaning: 'The resolver returned no CAA records at the exact hostname.',
    whyItMatters:
      'That one answer cannot establish which certificate issuers the domain permits.',
    verify:
      'Check the exact hostname, the returned aliases and any applicable parent policy with the certificate owner. Record the lookup time and errors.',
    falsePositives:
      'A parent policy can apply without a separate CAA record at this hostname.',
  },
  {
    code: 'redirect-loop-detected',
    meaning: 'The redirect chain requested a URL it had already visited.',
    whyItMatters:
      'A visitor following this path may never reach the intended page.',
    verify:
      'Read the first repeated address and the Location values leading back to it. Compare the host, scheme and path at both visits and repeat the original request once.',
    falsePositives:
      'Cookie-dependent or locale-specific routing can behave differently in a browser with an existing session.',
  },
  {
    code: 'redirect-limit-reached',
    meaning:
      'The header check followed ten redirects and still had another destination to follow.',
    whyItMatters:
      'The last observed response cannot establish the final status or content.',
    verify:
      'Review the ordered hops and the last Location value. Compare the next target with the approved destination map and verify it separately if it falls within scope.',
    falsePositives:
      'A deliberately long campaign path can exceed the report limit and still reach a working page.',
  },
  {
    code: 'redirect-location-missing',
    meaning: 'A redirect response lacked a usable Location value.',
    whyItMatters: 'The checker had no address for the next step.',
    verify:
      'Inspect the last recorded GET response and confirm the status and raw Location header. Repeat the original URL under the same public conditions.',
    falsePositives:
      'A browser may navigate through a script or a page refresh even when the HTTP response supplies no target.',
  },
  {
    code: 'url-status-error',
    meaning:
      'The last HTTP response in a completed chain had a status of 400 or higher.',
    whyItMatters:
      'The tested request reached an error response even if an earlier redirect worked.',
    verify:
      'Check the final address and status against the intended destination. Compare a fresh anonymous request with the original chain and record whether the same error recurs.',
    falsePositives:
      'An intentionally retired page, sign-in requirement or temporary rate limit may explain the response.',
  },
  {
    code: 'redirect-chain-multi',
    meaning:
      'The request followed more than one redirect before reaching a response below 400.',
    whyItMatters:
      'Each hop adds a request and another opportunity for an unintended destination.',
    verify:
      'Compare the ordered Location values with the intended domain, locale and path changes. Confirm that the final URL resolves to the correct item.',
    falsePositives:
      'A deliberate domain migration followed by a language choice may require separate steps.',
  },
  {
    code: 'redirect-https-downgrade',
    meaning: 'An HTTPS response pointed to a plain HTTP destination.',
    whyItMatters:
      'The observed path includes a step that requests an unencrypted address.',
    verify:
      'Find the exact hop that changes the scheme and inspect its Location header. Check whether the following URL returns to HTTPS and record both steps.',
    falsePositives:
      'A browser with a remembered HTTPS policy can mask the intermediate HTTP address during a manual visit.',
  },
  {
    code: 'hsts-missing',
    meaning:
      'The inspected HTTPS response carried no Strict-Transport-Security value.',
    whyItMatters:
      'This response supplied no instruction to remember HTTPS for this host.',
    verify:
      'Check the header on the exact HTTPS destination and a second public page on the same hostname. Compare the results with the delivery owner’s policy.',
    falsePositives:
      'A parent policy or a previously stored policy may already cover this host.',
  },
  {
    code: 'hsts-max-age-invalid',
    meaning:
      'The checker could not read one valid HSTS lifetime from the HTTPS response.',
    whyItMatters:
      'The reported header provides no dependable duration for the browser’s HTTPS policy.',
    verify:
      'Inspect the original response for a missing, duplicate, malformed or unusually large max-age value. Compare the result with the header the delivery owner intended.',
    falsePositives:
      'A proxy or header viewer can combine multiple fields into one line. Review the individual values before assigning the cause.',
  },
  {
    code: 'hsts-disabled',
    meaning:
      'The HTTPS response specified a strict transport lifetime of zero.',
    whyItMatters:
      'A zero lifetime asks a browser to remove the remembered policy for this host.',
    verify:
      'Confirm the returned max-age value on a second public path and compare the observation with the service owner’s intended policy for this host.',
    falsePositives:
      'A temporary withdrawal can be deliberate. A parent policy may still cover the hostname.',
  },
  {
    code: 'security-headers-missing',
    meaning:
      'The response lacked one or more headers in the report’s review list.',
    whyItMatters:
      'The owner needs to compare the response with the protections expected for this resource.',
    verify:
      'Read the listed names alongside the content type and raw headers. Check the applicable policy for that page type, including any framing directive already present.',
    falsePositives:
      'A document, image and API response can have different requirements. This presence check cannot establish an exploitable defect.',
  },
  {
    code: 'compression-missing',
    meaning:
      'A text response lacked Content-Encoding despite a request that accepted compression.',
    whyItMatters:
      'A large uncompressed response can require more transfer data than necessary.',
    verify:
      'Confirm the final content type and accepted encodings. Compare transferred size with decoded size for that same public resource in a browser network record.',
    falsePositives:
      'Small responses may gain little from compression. A header-only check cannot quantify savings.',
  },
  {
    code: 'charset-header-missing',
    meaning:
      'The HTML response did not specify a readable character set in Content-Type.',
    whyItMatters:
      'Readers may see corrupted characters if the document also lacks a clear encoding declaration.',
    verify:
      'Inspect the raw Content-Type and the first 1,024 bytes of HTML for a charset declaration. Check a page with accented or non-Latin characters in a browser.',
    falsePositives:
      'An early declaration inside the HTML may already identify the intended encoding.',
  },
  {
    code: 'favicon-declaration',
    meaning: 'The fetched HTML contained no ordinary icon declaration.',
    whyItMatters:
      'The page leaves a client to discover a fallback icon or rely on another source.',
    verify:
      'Look for a link with icon in its relation tokens in the public source. Compare any touch or mask icons with the separate fallback row for the root favicon file.',
    falsePositives:
      'A browser can display a working fallback icon or a cached icon without an ordinary declaration.',
  },
  {
    code: 'favicon-asset',
    meaning:
      'The icon check recorded an issue with a declared or fallback asset.',
    whyItMatters:
      'An inaccessible file or inaccurate image declaration can make an icon difficult to use.',
    verify:
      'Read the state and issues for that row. Compare the declared type and sizes with the observed file header and status. Verify the actual artwork separately when available.',
    falsePositives:
      'The checker skips some external or inline assets. A bounded header read can leave dimensions unknown even when a browser displays the image.',
  },
  {
    code: 'tls-no-certificate',
    meaning: 'The connection returned no peer certificate details to inspect.',
    whyItMatters:
      'The report cannot confirm which certificate covers this host or when it expires.',
    verify:
      'Confirm the requested host and port, record the resolved address and compare with the certificate a browser shows for that same public endpoint. Ask the host to reconcile any difference.',
    falsePositives:
      'A different service port or delivery address may have answered. One observation cannot describe every endpoint.',
  },
  {
    code: 'tls-host-mismatch',
    meaning: 'The presented certificate did not match the requested hostname.',
    whyItMatters:
      'Visitors to that exact name may encounter a warning before a redirect can run.',
    verify:
      'Compare the requested name with the certificate’s listed names and the expected domain assignment. Repeat the check for the original hostname and the redirect destination separately.',
    falsePositives:
      'The input may be an obsolete alias or an unrelated preview domain. Another address for the same name may serve a different certificate.',
  },
  {
    code: 'tls-not-yet-valid',
    meaning: 'The certificate’s validity starts after the report clock.',
    whyItMatters:
      'A client using that time may reject the certificate even if its hostname matches.',
    verify:
      'Compare validFrom with the observation time in UTC. Confirm the checking machine’s clock and compare the certificate fingerprint with the intended release.',
    falsePositives:
      'A clock error or a certificate rotation between checks can explain conflicting observations.',
  },
  {
    code: 'tls-expired',
    meaning: 'The certificate’s end time had already passed when checked.',
    whyItMatters:
      'Clients reaching this endpoint may reject the connection despite a valid replacement elsewhere.',
    verify:
      'Compare validTo with the UTC observation time. Check the host, port, address and fingerprint against the certificate the provider says is serving traffic.',
    falsePositives:
      'The clock may be incorrect. One delivery address may still present an older certificate after other locations have updated.',
  },
  {
    code: 'tls-expiring-soon',
    meaning:
      'The certificate has between zero and fourteen whole days remaining.',
    whyItMatters:
      'The delivery owner has a limited window to confirm that renewal reaches the public endpoint.',
    verify:
      'Read the exact validTo timestamp, compare it with the expected renewal schedule and record the fingerprint. Repeat the check after the scheduled rollout.',
    falsePositives:
      'The report rounds partial days down. Short-lived certificates can routinely enter this window before automatic renewal.',
  },
  {
    code: 'tls-untrusted-chain',
    meaning:
      'The checking runtime did not accept the certificate chain and reported a trust error.',
    whyItMatters:
      'Some clients may reject the connection even when the hostname appears in the certificate.',
    verify:
      'Read authorizationError and compare the presented subjects and issuers with the hosting owner’s intended chain. Record the trust result from another approved client for the same host.',
    falsePositives:
      'Different clients can use different trusted roots. An expired certificate may also explain a trust failure.',
  },
  {
    code: 'tls-old-protocol',
    meaning:
      'The observed connection negotiated SSL or an older TLS version through TLS 1.1.',
    whyItMatters:
      'The negotiated version may fall outside the service owner’s supported connection policy.',
    verify:
      'Check the negotiated protocol for this hostname, address and port. Compare it with the documented client requirements and a second approved connection to the same service.',
    falsePositives:
      'One handshake reflects the client and server together. It cannot list every version the service supports.',
  },
  {
    code: 'http-redirect-incomplete',
    meaning:
      'The HTTP root check stopped before establishing a final response.',
    whyItMatters:
      'The report cannot tell whether a visitor starting on HTTP reaches a working HTTPS destination.',
    verify:
      'Inspect the recorded status sequence and error. Look for a repeated address, an absent target or another hop after the five redirects allowed by this check.',
    falsePositives:
      'A longer route may reach a valid page beyond the limit. A null result leaves the final destination unresolved.',
  },
  {
    code: 'http-redirect-target-error',
    meaning:
      'The HTTP root led to an HTTPS response with a status of 400 or higher.',
    whyItMatters:
      'The request reached HTTPS but the destination did not supply a successful public response.',
    verify:
      'Read the final hostname, path and status. Compare them with the intended homepage and check the destination directly as an anonymous visitor.',
    falsePositives:
      'A restricted homepage or temporary service error can produce this finding even when the certificate is valid.',
  },
  {
    code: 'http-not-redirected',
    meaning: 'The completed root request ended on a plain HTTP address.',
    whyItMatters:
      'A visitor starting with HTTP may remain on an unencrypted URL.',
    verify:
      'Read the starting URL and final chain row. Compare a direct HTTPS request and inspect the exact public path a customer used if it differs from the root.',
    falsePositives:
      'A browser can remember an HTTPS policy and upgrade locally. The reported HTTP request may follow a different path.',
  },
]
