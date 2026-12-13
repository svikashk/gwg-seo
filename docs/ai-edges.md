# How to read a missing answer or structured-data discrepancy

I used fictional pages and mocked Search Console responses to separate content checks from evidence of retrieval. Run these exercises from the source checkout after installing dependencies.

```sh
npm run build
node --test test/ai-edges.test.mjs
```

## What did the HTML actually say?

In a pottery lesson I put a nine-word answer inside a wrapper after the question. I hid an unrelated sentence with an inline style. The answerability check found the answer and excluded the only external link because it appeared in the footer. The workshop time supplied no publication date. A byline class contained “Powered by Pottery Systems”. The credit earned no author points. After I added a second byline with a writer’s name, the citation checklist picked it up.

Check the body in an actual browser before attributing a missed passage to the writer. These reports skip navigation, footers, hidden attributes and common inline hiding styles. A stylesheet can still change what a reader sees. A match shows text structure and cannot verify the claim, authorship or the likelihood of an assistant citing the page.

## Which pages went into the draft?

I supplied five distinct addresses in a different order from the alphabet, including a duplicate link and a starting URL that the checker excluded. With a limit of three, the first and third selected pages returned useful HTML. The second returned a 404.

| Output | Result | How I interpreted it |
| --- | ---: | --- |
| selection.candidates | 5 | Distinct candidate addresses observed for the selected source |
| selection.selected | 3 | Addresses selected after sorting |
| selection.omitted | 2 | Observed addresses outside the requested limit |
| pages | 2 | Usable entries in the draft |

The discovery limit and the selection limit answer different questions. When discovery stopped at 2,000 sitemap URLs, selecting one address left 1,999 observed omissions. Other addresses could still exist. For homepage fallback I checked the first 1,000 anchors in the starting response. Check selection.discoveryComplete and the coverage reasons. Review the draft before publishing, including titles, destinations and the order in which buyers need information.

## Is a missing query evidence of a missing answer?

With no returned queries, or no comparable terms, ai.query-coverage returns unavailable and leaves the missing-term list empty. I used comparableQueries to tell whether the comparison had a denominator. A capped query read or canonical mismatch leaves the sample available for inspection and withholds findings. Compare the property, exact address and dates before changing the page.

I ran search.faq-brief twice with three questions and identical text. The first read hit the provider limit. The second had room for more rows. Both showed three lexical misses, but only the second raised a finding. Check sampleOnly before prioritizing the draft. When check.clipped is true, a positive match can survive while an unmatched question remains unknown. The unanswered count stays empty for that page. A matching heading alone still needs a human check of the answer beneath it.

## Why did the dates agree?

I checked 00:15 on November 2 at UTC+14 and 23:15 on October 31 at UTC−11. Both describe 10:15 UTC on November 1. The local day of each field matched its own printed date and the timestamps had equal ordering. An empty time element offered no visible evidence. I also compared a price of 1299.50 EUR with “1 299,50 €”. The numeric amount matched, but replacing the displayed currency with USD raised a discrepancy. Confirm the selected product variant, locale and currency in a browser.

The separate structural check validates a bounded subset of JSON-LD. Read the coverage reasons for traversal and display limits. A valid FAQ structure can still carry a separate availability notice. The report exposes faqEligibilitySource so the reader can review the [Google Search Central update](https://developers.google.com/search/updates#removing-faq-rich-result) associated with the existing notice.
