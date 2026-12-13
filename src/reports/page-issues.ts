import type { IssueEntry } from './shared.js'

/** Verification guidance for page checks and structured data suggestions. */
export const issues: IssueEntry[] = [
  {
    code: 'page-http-error',
    meaning: 'The requested page returned an HTTP status of 400 or higher.',
    whyItMatters:
      'An error template can have its own title and headings. Its content tells you little about the intended page.',
    verify:
      'Open the exact URL while signed out. Follow the redirects in the network panel, check the final status and confirm the expected content loads before rerunning the page check.',
    falsePositives:
      'An intentionally retired URL can correctly return 404 or 410. A temporary outage or access restriction may affect only some requests.',
  },
  {
    code: 'meta-title-missing',
    meaning:
      'The fetched HTML has no document title or the first title contains no text.',
    whyItMatters:
      'Readers use the title to find the right browser tab or bookmark. A blank first title leaves the page hard to identify.',
    verify:
      'Open the original response and find the first title outside SVG images and templates. Check the page title field and the template that prints it. Confirm one descriptive title reaches the browser.',
    falsePositives:
      'A script may supply the title after loading. A second title can hide an empty first one during a visual check.',
  },
  {
    code: 'meta-title-truncation',
    meaning:
      'The first title exceeds an estimated 600 pixels at the report’s 20-pixel font size.',
    whyItMatters:
      'A shortened title may hide the one detail that distinguishes a product or article from its neighbors.',
    verify:
      'Read the opening words beside a similar page title. Move any distinguishing model, place or task earlier. Rerun the width estimate and compare the actual result on the devices you care about.',
    falsePositives:
      'The budget models a desktop result. Font, screen width and the title a search engine chooses can change what readers see.',
  },
  {
    code: 'meta-title-multiple',
    meaning:
      'The HTML contains more than one document title. The width check uses the first.',
    whyItMatters:
      'A theme and a plugin may supply different page names. Editing one can leave the other in place.',
    verify:
      'Find every title in the original response, excluding SVG and template content. Trace each to its source. Keep a single owner and check two pages that use the same layout.',
    falsePositives:
      'Identical copies may leave the displayed title unchanged. Check the document titles separately from image labels.',
  },
  {
    code: 'meta-description-missing',
    meaning:
      'The first meta description is absent or has an empty content value.',
    whyItMatters:
      'This leaves no usable summary in that field for a service that reads it.',
    verify:
      'Search the page source for meta tags named description. Read the first content value and check for an empty default before a populated duplicate. Confirm the published summary describes this specific page.',
    falsePositives:
      'A useful search snippet can come from the page copy. A populated social description belongs to a different field.',
  },
  {
    code: 'meta-description-truncation',
    meaning:
      'The first description exceeds an estimated 920 pixels at a 14-pixel font size.',
    whyItMatters:
      'A reader may miss the answer or a condition placed only at the end.',
    verify:
      'Read the first sentence alone. Move a material limit such as location or eligibility into that sentence, then compare the revised width and a real result for the target query.',
    falsePositives:
      'The estimate uses a desktop layout. A service may choose a different passage, font or number of lines.',
  },
  {
    code: 'h1-missing',
    meaning: 'The fetched HTML contains no H1 heading.',
    whyItMatters:
      'A visitor navigating by headings may struggle to find the page topic even when the headline looks prominent.',
    verify:
      'Inspect the main headline in the source and the browser’s accessibility tree. Check whether a styled paragraph serves as the headline. Confirm the appropriate heading appears in the page outline.',
    falsePositives:
      'JavaScript may add the H1 after the initial response. An accessible heading supplied through ARIA can also fall outside this element check.',
  },
  {
    code: 'h1-multiple',
    meaning: 'The fetched HTML contains more than one H1 element.',
    whyItMatters:
      'Several competing top headings can make it hard to tell where the main content starts.',
    verify:
      'Read the headings in document order. Check whether the logo, page headline and related cards all claim the top level. Inspect the accessible outline on mobile and desktop before changing shared templates.',
    falsePositives:
      'Different layouts may include hidden copies. Independent sections can also have distinct top headings that make sense in context.',
  },
  {
    code: 'heading-level-skip',
    meaning:
      'The outline starts below H1 or moves down more than one level at once, such as H2 to H4.',
    whyItMatters:
      'A reader following the outline may look for a parent section that never appears.',
    verify:
      'Locate the quoted heading and the heading before it. Identify the section each belongs to. Correct the level if needed, use styles for size and check the order again in the accessibility tree.',
    falsePositives:
      'Hidden menus or a heading inserted by a script can make the fetched order differ from what readers encounter.',
  },
  {
    code: 'page-noindex',
    meaning:
      'A robots rule that applies to Googlebot asks it to exclude the page from the index.',
    whyItMatters:
      'If the page should attract search visits, this instruction conflicts with that goal.',
    verify:
      'Check the final response for X-Robots-Tag and the source for robots and googlebot meta tags. Look for noindex or none. Confirm the intended policy with the page owner and verify the live URL in Search Console after any change.',
    falsePositives:
      'Teams often exclude confirmation pages, duplicate filters or staging sites deliberately. Check the actual index status separately.',
  },
  {
    code: 'page-nosnippet',
    meaning:
      'A robots rule for Googlebot includes nosnippet or sets max-snippet to zero.',
    whyItMatters:
      'Readers may see a result without the text that explains why the page is useful.',
    verify:
      'Inspect both response headers and robots meta tags for the restrictive rule. Confirm the publication policy before editing it. Request the final URL again and check all applicable rules together.',
    falsePositives:
      'A publisher may intentionally limit excerpts. A missing snippet for a single query can also have other causes.',
  },
  {
    code: 'canonical-conflict',
    meaning:
      'HTML link tags and HTTP Link headers together name more than one distinct canonical URL.',
    whyItMatters:
      'Different preferred destinations make it harder to establish which page should represent the content.',
    verify:
      'Collect every canonical in the final headers and source. Resolve relative paths against the page URL and compare host, scheme, path and parameters. Check the intended destination loads and both sources agree on its URL.',
    falsePositives:
      'Two addresses may redirect to the same final page. That reduces the practical difference even though the declarations still disagree.',
  },
  {
    code: 'image-alt-missing',
    meaning:
      'At least one image element lacks an alt attribute. The report counts an empty attribute separately.',
    whyItMatters:
      'Someone who cannot see an informative image may miss its message or the purpose of an image link.',
    verify:
      'Find the reported image in context. Describe the relevant information or link action. For a purely decorative image, set alt to an empty string. Check the accessible name of any enclosing link or button.',
    falsePositives:
      'A decorative image may carry no information. A surrounding control may already have a suitable accessible name.',
  },
  {
    code: 'viewport-missing',
    meaning:
      'The first viewport meta tag is missing or has an empty content value.',
    whyItMatters:
      'A phone may display a wide layout shrunk to fit, making labels and controls hard to read.',
    verify:
      'Inspect the original head and test the page at a narrow width. Check for a viewport setting that uses the device width. Retest text size, side scrolling and zoom on a phone.',
    falsePositives:
      'A script may supply the setting later. The tag check alone cannot establish whether the page is usable on mobile.',
  },
  {
    code: 'lang-missing',
    meaning: 'The root HTML element has no usable lang value.',
    whyItMatters:
      'Assistive software may choose an unexpected pronunciation for the page language.',
    verify:
      'Read the main copy and compare it with the lang value on the opening HTML tag. Set the correct language for that version of the page and check a second locale after publication.',
    falsePositives:
      'A translation script can update lang after load. A language declared on a section can help with that section while the root value remains missing.',
  },
  {
    code: 'social-image-unreachable',
    meaning:
      'The selected share image returned a status other than 200 or the check received no response.',
    whyItMatters:
      'A preview service may have no usable image even when a signed-in visitor sees it.',
    verify:
      'Check whether twitter:image or the Open Graph fallback supplied the URL. Open that exact address without a session. Review the final status, image content and any fetch error in the report.',
    falsePositives:
      'A temporary timeout, request limit or crawler restriction can affect this check differently from the intended preview service.',
  },
  {
    code: 'social-image-format',
    meaning:
      'The downloaded bytes do not identify a JPEG, PNG, WebP or GIF in the report’s card check.',
    whyItMatters:
      'A link can point to an SVG, a login page or an unexpected file even when its name ends in .jpg.',
    verify:
      'Save the response and inspect the actual file type. If the server returns HTML, fix access first. Otherwise export a supported image, update the selected image tag and check its bytes again.',
    falsePositives:
      'A short or incomplete response may prevent identification. An image service can also return different formats to different clients.',
  },
  {
    code: 'social-image-content-type',
    meaning:
      'The file looks like a recognized card image but the server supplied no image Content-Type.',
    whyItMatters:
      'A service relying on headers may treat the file as something other than an image.',
    verify:
      'Compare the final response header with the detected file type. Check the file settings at the origin and the public CDN. Confirm the public URL now returns the correct image type, such as image/png for a PNG.',
    falsePositives:
      'A browser may display the bytes correctly despite a generic header. A cached response can differ from the current origin.',
  },
  {
    code: 'social-image-heavy',
    meaning:
      'The reported image size reaches or exceeds the card check’s 5,242,880 byte limit.',
    whyItMatters:
      'A preview service with a file size limit may skip the image even if its dimensions look right.',
    verify:
      'Download the complete file at the selected image URL. Compare its size in bytes with Content-Length. Compress the asset and check the published version falls below the limit. The bytesRead field may cover only the start of the file.',
    falsePositives:
      'An inaccurate length header or a different image variant served by the CDN can change the comparison.',
  },
  {
    code: 'social-image-small',
    meaning:
      'At least one image dimension falls below the report’s minimum of 144 by 144 pixels for a summary or 300 by 157 for a large image card.',
    whyItMatters:
      'An undersized thumbnail may lose detail or fail to fill the intended preview.',
    verify:
      'Read the effective card type. Check both dimensions of the downloaded image, including any resize parameters in its URL. Choose a sufficiently large source file and retest the exact URL in the card tags.',
    falsePositives:
      'The report uses summary dimensions for card types other than summary_large_image. Other preview layouts can have different needs.',
  },
  {
    code: 'social-image-oversize',
    meaning: 'The share image exceeds 4,096 pixels in width or height.',
    whyItMatters:
      'A file may pass the byte limit yet exceed the card check’s dimension limit.',
    verify:
      'Open the downloaded image properties and check both sides. Resize the longer side to 4,096 pixels or less, preserve the intended crop and verify the dimensions served by the final URL.',
    falsePositives:
      'The image host may resize files per request. A smaller preview variant can differ from the asset this check received.',
  },
  {
    code: 'social-image-aspect',
    meaning:
      'The width to height ratio differs by more than 10% from the expected square summary or 2 to 1 large image layout.',
    whyItMatters:
      'A center crop could cut off a product name, face or important label.',
    verify:
      'Check the effective card type and crop a copy to its expected shape. Inspect the edges at thumbnail size. If a key detail disappears, move it inward or provide a separate image for that card.',
    falsePositives:
      'A deliberate safe margin can absorb the crop. The calculation cannot tell what the picture contains or predict the exact preview.',
  },
  {
    code: 'social-image-invalid',
    meaning:
      'An Open Graph or X image value could not be resolved into a usable web URL.',
    whyItMatters:
      'The preview reader may have no address from which to request the image.',
    verify:
      'Read the first og:image and the selected twitter:image in the original HTML. Look for an unfinished template value or unsupported scheme. Supply a full public HTTPS address without credentials and retest both tags.',
    falsePositives:
      'One image source can fail while the other still works. A script may also replace a placeholder in the browser.',
  },
  {
    code: 'og-required-missing',
    meaning:
      'At least one of og:title, og:type, og:image and og:url has no usable value in the fetched tags.',
    whyItMatters:
      'A service may have to guess the title, destination or image for the shared page.',
    verify:
      'Read the missingRequired list. Find each named property in the page source and confirm its content is populated with the correct page value. Check another page using the same template for empty defaults.',
    falsePositives:
      'A service can build a preview from other metadata. Tags added after the initial response can appear in the browser alone.',
  },
  {
    code: 'twitter-card-missing',
    meaning: 'The report found no populated twitter:card tag.',
    whyItMatters:
      'A link may use a different preview layout from the one the publisher designed.',
    verify:
      'Check the raw tags and the effective card type. If the design depends on a large image, confirm twitter:card specifies summary_large_image and review the selected file against that layout.',
    falsePositives:
      'An Open Graph title can lead the report to assume a summary fallback. That estimate cannot confirm what X actually displays.',
  },
  {
    code: 'og-image-relative',
    meaning:
      'The first Open Graph image resolves against the page URL but lacks an explicit HTTP or HTTPS scheme.',
    whyItMatters:
      'A preview reader that expects a full address may fail to locate the asset.',
    verify:
      'Copy the original og:image value from the response. Compare its resolved host and path with the intended image. Use the full HTTPS URL and recheck a nested page as well as the home page.',
    falsePositives:
      'The browser and some preview services can resolve a relative path. A separate full twitter:image can also work independently.',
  },
  {
    code: 'social-image-alt-missing',
    meaning:
      'The report resolved a share image but found no description in twitter:image:alt or its og:image:alt fallback.',
    whyItMatters:
      'Readers who rely on an image description may miss information visible only in the preview.',
    verify:
      'Inspect the selected share image and the two alt tags in the source. Describe the important visual detail in plain language. If X and Open Graph use different pictures, check each description against its own image.',
    falsePositives:
      'A decorative image may add little beyond the title. An alt attribute on an image inside the page belongs to a different context.',
  },
  {
    code: 'text-short',
    meaning:
      'The URL check found between 1 and 299 words of body text in the fetched HTML.',
    whyItMatters:
      'A short response can signal missing instructions or a page that relies on scripts for its main answer.',
    verify:
      'Compare the fetched text with the rendered page. Ask a reader to complete the intended task using the current copy. Add only the information they needed and could not find.',
    falsePositives:
      'A contact page, calculator or concise definition can answer its question in very few words. Navigation and footer text also affect this count.',
  },
  {
    code: 'text-hard-to-read',
    meaning: 'The estimated Flesch reading ease score falls below 30.',
    whyItMatters:
      'Long sentences and words with many syllables can make instructions harder to follow.',
    verify:
      'Read the longest examples in context. Split one complex instruction into steps, then ask a reader to follow them. Rerun the check on the main copy alone to isolate the effect of navigation or tables.',
    falsePositives:
      'The formula targets English and estimates syllables. Specialist terms, lists and other languages can produce a low score even for useful copy.',
  },
  {
    code: 'keyword-repetition',
    meaning:
      'Words in exact, non-overlapping matches of the chosen phrase account for more than 3% of the analyzed words.',
    whyItMatters:
      'Repeated phrasing may interrupt the explanation or reveal duplicated template text.',
    verify:
      'Multiply the exact match count by the number of words in the phrase and divide by the total word count, then multiply by 100. Compare the resulting percentage with the report. Read each repeated passage before deciding what to change.',
    falsePositives:
      'Product names in comparison tables and repeated navigation labels can raise the percentage. Use this threshold only to choose passages to review.',
  },
  {
    code: 'keyword-not-in-title-h1',
    meaning:
      'The URL check found no whole-word match for the chosen phrase in the title or any checked H1.',
    whyItMatters:
      'A reader scanning the page may have trouble confirming that it addresses the intended task.',
    verify:
      'Compare the phrase with the title and main heading in the original HTML. Check whether a reader would recognize the same intent. If the topic is unclear, rewrite one heading naturally and review the result in context.',
    falsePositives:
      'A synonym, inflection or different word order may express the topic clearly. A heading added after load may also escape this check.',
  },
  {
    code: 'schema-suggestion-incomplete',
    meaning:
      'The proposed structured data has fields that the generator could not fill from the fetched page.',
    whyItMatters:
      'Publishing an incomplete draft or guessing missing values can misrepresent what readers see.',
    verify:
      'Read the entity’s toFill list and compare its sources with the public page. Confirm the entity fits the page. Add verified facts to visible content where appropriate, regenerate the draft and validate the markup before publishing.',
    falsePositives:
      'A byline or date can appear in an unexpected element or after a script runs. This finding concerns a generated suggestion and does not establish that existing markup is invalid.',
  },
]
