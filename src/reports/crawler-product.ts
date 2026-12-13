// Shared by the log parser, browser verifier and sitemap coverage.
// Family labels describe claims. Identity requires separate address evidence.
const groups: [string, string][] = [
  [
    'Google AdsBot',
    'adsbot-google adsbot-google-mobile adsbot-google-mobile-apps apis-google mediapartners-google',
  ],
  [
    'Google',
    'googlebot googlebot-image googlebot-video googlebot-news googlebot-mobile google-inspectiontool googleother googleother-image googleother-video storebot-google',
  ],
  ['Bing', 'bingbot bingpreview msnbot msnbot-media'],
  ['OpenAI GPTBot', 'gptbot'],
  ['OpenAI SearchBot', 'oai-searchbot'],
  ['OpenAI ChatGPT-User', 'chatgpt-user'],
  ['Anthropic', 'claudebot claude-searchbot claude-user anthropic-ai'],
  ['Perplexity', 'perplexitybot perplexity-user'],
  ['Apple', 'applebot'],
  ['Common Crawl', 'ccbot'],
  ['ByteDance', 'bytespider'],
  ['Meta', 'meta-externalagent facebookexternalhit meta-externalfetcher'],
  ['Amazon', 'amazonbot'],
  ['DuckDuckGo', 'duckduckbot'],
  [
    'Yandex',
    'yandexbot yandeximages yandexvideo yandexmobilebot yandexaccessibilitybot yandexrenderresourcesbot yandexsearchshop',
  ],
  ['Baidu', 'baiduspider baiduspider-image baiduspider-video baiduspider-news'],
  ['SEO tools', 'ahrefsbot semrushbot mj12bot dotbot'],
]
const products = new Map(
  groups.flatMap(([family, names]) =>
    names.split(' ').map((name) => [name, family] as const),
  ),
)
export function crawlerProduct(agent: string) {
  if (!agent || agent.length > 4096) return
  let product: string | undefined
  let other = false
  for (const part of agent.matchAll(
    /(?:^|[\s(;,])([a-z][a-z\d_-]*)(?=\/|[\s);,]|$)/gi,
  )) {
    const token = part[1]?.toLowerCase()
    if (!token) continue
    if (token === 'google-extended' || token === 'applebot-extended') return
    if (!products.has(token)) {
      if (/(?:bot|crawler|spider|slurp)$/.test(token)) other = true
      continue
    }
    if (product && product !== token) return
    product = token
  }
  if (other) return product ? undefined : { product: '', family: 'Other bots' }
  if (product) return { product, family: products.get(product) as string }
}
