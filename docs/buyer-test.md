# Agent buyer test

`ai.buyer-test` asks eight questions a buyer's AI agent asks about a B2B software
company and shows what your site lets it answer. It uses fixed rules. No language
model runs, no paid API is called and no form is submitted.

```sh
gwg-seo reports run ai.buyer-test --params '{"url":"https://www.example.com/"}'
```

| Question | Evidence it accepts |
| --- | --- |
| What is it and who is it for? | A category or audience phrase in the H1, meta description, JSON-LD, title, opening text or llms.txt |
| How much does it cost? | A currency amount beside a plan name or billing unit |
| What do the plans include or limit? | Quantities with a plan unit on the pricing page |
| Is there a free trial or free plan? | Trial or free plan wording, a zero-price plan, or a pricing FAQ that answers yes or no |
| Does it integrate with my tools? | Two known tools on the integrations page, or three in another passage about integrations |
| Is it secure and compliant? | SOC 2, ISO 27001, ISO 42001, HIPAA, PCI DSS or FedRAMP; GDPR and CCPA on a security page only |
| Is there documentation or an API? | A docs site, or a developer, API or help-centre page with at least two API signals such as keys, endpoints or webhooks |
| How do I talk to sales or book a demo? | A form with two or more fields, a booking link, an email address or a phone number |

## Statuses

- `answerable`: a rule matched text in the server response.
- `conflicting`: the same plan name and currency has a different amount in JSON-LD,
  the Markdown version or llms.txt. Monthly and annual versions of one price agree.
- `javascript-only`: found after rendering, or a known form script with no form in the HTML.
- `blocked`: the page refused the request, or robots.txt disallows ChatGPT-User,
  Claude-User and Perplexity-User on it.
- `not-published`: the pricing page has no amounts and asks buyers to contact sales.
  Billing wording or price values inside scripts withhold this status.
- `not-found`: no rule matched. Treat it as unknown. It never proves absence.

## Inputs

- `render: true` opens pages with unanswered questions in a local Chromium. It needs
  the optional Playwright package.
- `pricingUrl` replaces the discovered pricing page. It must be on the same site.
- `maxPages` defaults to 10 and `timeBudgetMs` to 45 seconds. The report honors
  robots.txt and Crawl-delay, so a site with a long delay gets fewer pages.

## Retrieval

Pages are split at headings into passages of up to 260 words and ranked with BM25 for
one fixed query per question. `factRank` is the position of the first passage holding
the fact. `buyer-answer-buried` appears below rank 3. AI products use other retrieval
methods, so use the rank to compare your own pages over time.

## Known gaps

The rules recognise English. Product names come from a fixed dictionary. Documentation
the homepage does not link to is often missed. Prices in images, PDFs or
calculators are not read.
