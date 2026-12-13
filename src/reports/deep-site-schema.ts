/**
 * Structured-data checks written from Google Search Central's published
 * structured-data feature guides. Google changes eligibility over time; these
 * rules check property presence and basic formats, not rich-result eligibility.
 */

/** A required entry that is an array means "at least one of these". */
type Rule = {
  required: (string | string[])[]
  recommended: string[]
  /** Properties holding dates that must parse as ISO 8601. */
  dates?: string[]
  /** Properties holding URLs that should be absolute. */
  urls?: string[]
  /** Rich-result availability note shown as a review finding. */
  restricted?: string
  /** This type only gets the nested checks when it is not top-level. */
  nestedOnly?: boolean
}

const article: Rule = {
  required: [],
  recommended: ['headline', 'image', 'datePublished', 'dateModified', 'author'],
  dates: ['datePublished', 'dateModified'],
  urls: ['image'],
}
const localBusiness: Rule = {
  required: ['name', 'address'],
  recommended: [
    'telephone',
    'url',
    'geo',
    'openingHoursSpecification',
    'priceRange',
    'image',
  ],
  urls: ['url', 'image'],
}
const software: Rule = {
  required: ['name', 'offers', ['aggregateRating', 'review']],
  recommended: ['applicationCategory', 'operatingSystem'],
}

// Source for the existing FAQ availability note, separate from field validity.
export const FAQ_SOURCE =
  'https://developers.google.com/search/updates#removing-faq-rich-result'
export const RULES: Record<string, Rule> = {
  Article: article,
  NewsArticle: article,
  BlogPosting: article,
  FAQPage: {
    required: ['mainEntity'],
    recommended: [],
    restricted:
      'Google stopped showing FAQ rich results on May 7, 2026. FAQPage markup is still valid and machine-readable, but it earns no rich result.',
  },
  Question: {
    required: ['name', 'acceptedAnswer'],
    recommended: [],
    nestedOnly: true,
  },
  Answer: { required: ['text'], recommended: [], nestedOnly: true },
  HowTo: {
    required: ['name', 'step'],
    recommended: ['image', 'totalTime', 'supply', 'tool', 'estimatedCost'],
    restricted:
      'Google deprecated HowTo rich results in 2023; the markup no longer produces a rich result.',
  },
  HowToStep: {
    required: [['text', 'itemListElement']],
    recommended: ['name', 'url', 'image'],
    nestedOnly: true,
  },
  Product: {
    required: ['name', ['offers', 'review', 'aggregateRating']],
    recommended: ['image', 'description', 'sku', 'brand', 'gtin', 'mpn'],
    urls: ['image'],
  },
  Offer: {
    required: [['price', 'priceSpecification']],
    recommended: ['priceCurrency', 'availability', 'url', 'priceValidUntil'],
    dates: ['priceValidUntil'],
    nestedOnly: true,
  },
  AggregateOffer: {
    required: ['lowPrice', 'priceCurrency'],
    recommended: ['highPrice', 'offerCount'],
    nestedOnly: true,
  },
  AggregateRating: {
    required: ['ratingValue', ['ratingCount', 'reviewCount']],
    recommended: ['bestRating', 'worstRating'],
  },
  Review: {
    required: ['author', 'reviewRating'],
    recommended: ['datePublished', 'itemReviewed'],
    dates: ['datePublished'],
  },
  Rating: { required: ['ratingValue'], recommended: [], nestedOnly: true },
  BreadcrumbList: { required: ['itemListElement'], recommended: [] },
  ListItem: {
    required: ['position', ['name', 'item']],
    recommended: [],
    nestedOnly: true,
  },
  Organization: {
    required: [],
    recommended: ['name', 'url', 'logo', 'sameAs'],
    urls: ['url', 'logo'],
  },
  LocalBusiness: localBusiness,
  Restaurant: localBusiness,
  Store: localBusiness,
  ProfessionalService: localBusiness,
  MedicalBusiness: localBusiness,
  Dentist: localBusiness,
  Person: {
    required: ['name'],
    recommended: ['url', 'sameAs', 'jobTitle'],
    urls: ['url'],
  },
  Event: {
    required: ['name', 'startDate', 'location'],
    recommended: [
      'endDate',
      'eventStatus',
      'eventAttendanceMode',
      'image',
      'description',
      'offers',
      'organizer',
      'performer',
    ],
    dates: ['startDate', 'endDate'],
  },
  Recipe: {
    required: ['name', 'image'],
    recommended: [
      'author',
      'datePublished',
      'description',
      'prepTime',
      'cookTime',
      'totalTime',
      'recipeYield',
      'recipeIngredient',
      'recipeInstructions',
      'nutrition',
      'aggregateRating',
      'keywords',
      'recipeCategory',
      'recipeCuisine',
    ],
    dates: ['datePublished'],
    urls: ['image'],
  },
  VideoObject: {
    required: ['name', 'thumbnailUrl', 'uploadDate'],
    recommended: ['description', 'duration', 'contentUrl', 'embedUrl'],
    dates: ['uploadDate'],
    urls: ['thumbnailUrl', 'contentUrl', 'embedUrl'],
  },
  SoftwareApplication: software,
  MobileApplication: software,
  WebApplication: software,
}

export type EntityCheck = {
  type: string
  path: string
  topLevel: boolean
  errors: string[]
  warnings: string[]
  restricted?: string
}

const present = (v: unknown) =>
  v !== undefined &&
  v !== null &&
  !(typeof v === 'string' && !v.trim()) &&
  !(v && typeof v === 'object' && !Object.keys(v).length)

const isoDate =
  /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/

export function schemaDate(value: string) {
  const v = value.trim()
  if (!isoDate.test(v)) return Number.NaN
  const day = Date.parse(v.slice(0, 10))
  if (
    !Number.isFinite(day) ||
    new Date(day).toISOString().slice(0, 10) !== v.slice(0, 10)
  )
    return Number.NaN
  return Date.parse(v)
}

const first = (v: unknown) => (Array.isArray(v) ? v[0] : v)

function typesOf(obj: Record<string, unknown>): string[] {
  const t = obj['@type']
  return (Array.isArray(t) ? t : [t])
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.replace(/^https?:\/\/schema\.org\//, '').slice(0, 100))
}

/**
 * Walk JSON-LD blocks and check every typed entity that has a rule. Nested
 * entities (offers, mainEntity questions, list items...) are checked in place.
 */
export function validateJsonLd(blocks: unknown[], maxEntities = 200) {
  const checks: EntityCheck[] = [],
    unknownTypes = new Set<string>()
  let missingContext = 0,
    visited = 0,
    truncated = false
  const visit = (
    value: unknown,
    path: string,
    topLevel: boolean,
    depth = 0,
  ) => {
    if (visited++ >= 3000 || depth > 64 || checks.length >= maxEntities) {
      truncated = true
      return
    }
    if (Array.isArray(value)) {
      if (value.length > 100) truncated = true
      for (const [i, v] of value.slice(0, 100).entries())
        visit(v, `${path}[${i}]`, topLevel, depth + 1)
      return
    }
    if (!value || typeof value !== 'object') return
    const obj = value as Record<string, unknown>
    if (obj['@graph']) visit(obj['@graph'], `${path}.@graph`, true, depth + 1)
    const types = typesOf(obj)
    for (const type of types) {
      if (checks.length >= maxEntities) {
        truncated = true
        break
      }
      const rule = Object.hasOwn(RULES, type) ? RULES[type] : undefined
      if (!rule) {
        unknownTypes.add(type)
        continue
      }
      if (rule.nestedOnly && topLevel) {
        unknownTypes.add(type)
        continue
      }
      const check: EntityCheck = {
        type,
        path,
        topLevel,
        errors: [],
        warnings: [],
      }
      for (const req of rule.required) {
        const options = Array.isArray(req) ? req : [req]
        if (!options.some((p) => present(obj[p])))
          check.errors.push(`missing required ${options.join(' or ')}`)
      }
      const missingRec = rule.recommended.filter((p) => !present(obj[p]))
      if (missingRec.length)
        check.warnings.push(`missing recommended ${missingRec.join(', ')}`)
      for (const p of rule.dates ?? []) {
        const v = first(obj[p])
        if (
          present(v) &&
          (typeof v !== 'string' || !Number.isFinite(schemaDate(v)))
        )
          check.errors.push(`${p} is not an ISO 8601 date`)
      }
      for (const p of rule.urls ?? []) {
        const raw = first(obj[p])
        const v =
          raw && typeof raw === 'object'
            ? (raw as Record<string, unknown>).url
            : raw
        if (typeof v === 'string' && v && !/^https?:\/\//i.test(v.trim()))
          check.warnings.push(`${p} is not an absolute URL`)
      }
      if (type === 'BreadcrumbList') {
        const items = obj.itemListElement
        if (present(items) && !Array.isArray(items))
          check.errors.push('itemListElement must be a list')
        if (Array.isArray(items)) {
          const positions = items
            .map((i) => Number((i as Record<string, unknown>)?.position))
            .filter(Number.isFinite)
          const sortedOk =
            positions.length === items.length &&
            positions.every((p, i) => p === i + 1)
          if (!sortedOk)
            check.warnings.push('ListItem positions are not 1..n in order')
        }
      }
      if (type === 'AggregateRating' && present(obj.ratingValue)) {
        const value = Number(obj.ratingValue),
          best = Number(obj.bestRating ?? 5),
          worst = Number(obj.worstRating ?? 1)
        if (!Number.isFinite(best) || !Number.isFinite(worst) || best <= worst)
          check.errors.push('invalid rating scale')
        else if (!Number.isFinite(value) || value > best || value < worst)
          check.errors.push(
            `ratingValue ${String(obj.ratingValue)} is outside ${worst}-${best}`,
          )
      }
      if (rule.restricted) check.restricted = rule.restricted
      checks.push(check)
    }
    for (const [key, child] of Object.entries(obj)) {
      if (!key.startsWith('@') && child && typeof child === 'object') {
        if (visited >= 3000 || checks.length >= maxEntities) {
          truncated = true
          break
        }
        visit(child, `${path}.${key.slice(0, 100)}`, false, depth + 1)
      }
    }
  }
  blocks.forEach((block, i) => {
    const b = block as Record<string, unknown> | unknown[]
    const ctxOk = (o: unknown) => {
      const c = (o as Record<string, unknown>)?.['@context']
      return (
        typeof c === 'string'
          ? [c]
          : Array.isArray(c)
            ? c.filter((x) => typeof x === 'string')
            : c && typeof c === 'object'
              ? [String((c as Record<string, unknown>)['@vocab'] ?? '')]
              : []
      ).some((x) => /^https?:\/\/schema\.org\/?$/i.test(x.trim()))
    }
    if (Array.isArray(b) ? !b.every(ctxOk) : !ctxOk(b)) missingContext++
    visit(block, `block[${i}]`, true)
  })
  return {
    checks,
    unknownTypes: [...unknownTypes].sort().slice(0, 50),
    missingContext,
    capped: truncated || unknownTypes.size > 50,
  }
}
