import { z } from 'zod'
import { pageMeta } from './page-meta.js'
import { socialCards } from './page-social.js'
import { pageText } from './page-text.js'
import { define, url } from './shared.js'
import { dnsCheck } from './site-dns.js'
import { httpHeaders } from './site-headers.js'
import { generateSitemap } from './site-sitemap-generate.js'
import { tlsCheck } from './site-tls.js'

const hostname = z
  .string()
  .min(1)
  .max(300)
  .describe('Hostname or URL, for example www.example.com')

export const reports = [
  define({
    id: 'page.meta',
    category: 'site',
    description:
      'Check one page’s title and meta description (characters, approximate pixel width, desktop and mobile truncation risk), robots meta and X-Robots-Tag rules, canonical, H1 to H6 outline with level skips, images without alt text, lang and viewport. From the fetched HTML and headers.',
    requires: ['web'],
    schema: z.strictObject({ url }),
    run: (input, ctx) => pageMeta(input, ctx),
  }),
  define({
    id: 'page.social-cards',
    category: 'site',
    description:
      'Check Open Graph and X card tags for one page: required and recommended properties, what X falls back to, and the share image itself (status, type, size, dimensions read from the file header, aspect ratio against card limits).',
    requires: ['web'],
    schema: z.strictObject({ url }),
    run: (input, ctx) => socialCards(input, ctx),
  }),
  define({
    id: 'site.http-headers',
    category: 'site',
    description:
      'Redirect chain, status and response headers for a URL: security headers, HSTS, caching, content type and charset, compression, X-Robots-Tag, canonical Link headers and Server-Timing. Optionally a status check for up to 50 URLs.',
    requires: ['web'],
    schema: z
      .strictObject({
        url: url.optional().describe('URL to inspect in detail'),
        urls: z
          .array(url)
          .max(50)
          .optional()
          .describe('Up to 50 URLs for a bulk status and redirect check'),
      })
      .refine((v) => v.url || v.urls?.length, {
        message: 'Provide url or urls.',
      }),
    run: (input, ctx) => httpHeaders(input, ctx),
  }),
  define({
    id: 'site.tls',
    category: 'site',
    description:
      'Inspect a host’s TLS certificate with one handshake: issuer, names covered and whether the host matches, validity dates and days to expiry, chain trust, protocol and cipher, plus whether http:// redirects to https://.',
    requires: ['web'],
    schema: z.strictObject({
      host: hostname,
      port: z
        .number()
        .int()
        .min(1)
        .max(65535)
        .optional()
        .describe('Defaults to 443'),
    }),
    run: (input, ctx) => tlsCheck(input, ctx),
  }),
  define({
    id: 'site.dns',
    category: 'site',
    description:
      'Look up A, AAAA, CNAME, MX, NS, TXT, CAA and SOA records for a domain and check email authentication: SPF (with the 10-lookup limit counted through includes), DMARC policy and reporting, and DKIM for selectors you name.',
    requires: ['web'],
    schema: z.strictObject({
      domain: hostname,
      dkimSelectors: z
        .array(z.string().regex(/^[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})*$/i))
        .max(10)
        .optional()
        .describe('DKIM selectors to check, for example google or s1'),
    }),
    run: (input, ctx) => dnsCheck(input, ctx),
  }),
  define({
    id: 'page.text',
    category: 'site',
    description:
      'Readability and term analysis of a page’s visible text or pasted text: words, sentences, Flesch reading ease and grade level, longest sentences, a passive-voice estimate, top one to three word terms with density, and optional keyword density and placement in the title, H1, first 100 words and subheadings.',
    requires: ['web'],
    schema: z
      .strictObject({
        url: url.optional(),
        text: z
          .string()
          .min(1)
          .max(200_000)
          .optional()
          .describe('Plain text to analyze instead of a URL'),
        keyword: z
          .string()
          .min(1)
          .max(100)
          .regex(/[\p{L}\p{N}]/u)
          .optional(),
      })
      .refine((v) => !v.url !== !v.text, {
        message: 'Provide exactly one of url or text.',
      }),
    run: (input, ctx) => pageText(input, ctx),
  }),
  define({
    id: 'site.sitemap-generate',
    category: 'site',
    description:
      'Build an XML sitemap from crawled HTTP 200 HTML pages with no detected noindex and either no canonical or a single self-canonical. Include declared modification dates and explain exclusions.',
    requires: ['web'],
    schema: z.strictObject({
      url,
      maxPages: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe('Defaults to 50'),
      maxDepth: z
        .number()
        .int()
        .min(0)
        .max(10)
        .optional()
        .describe('Defaults to 5'),
    }),
    run: (input, ctx) => generateSitemap(input, ctx),
  }),
]
