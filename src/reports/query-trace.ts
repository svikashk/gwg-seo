// Local only. Shared by Node and the browser. Never infer query wording from
// model text, retrieved or cited URLs, billing events or a Google SERP.
type Row = Record<string, unknown>
const record = (x: unknown): x is Row =>
  x !== null && typeof x === 'object' && !Array.isArray(x)
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}
const text = (x: unknown): x is string =>
  typeof x === 'string' && x.trim().length > 0
const validCount = (n: unknown, max: number): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n <= max
const key = (provider: string, prompt: string) =>
  JSON.stringify([provider, prompt])
const manualProvider = (provider: string) =>
  /^(manual|fixture)(:|$)/i.test(provider)
const secondary = (provider: string) =>
  provider.startsWith('judge:') || ['ai-overview', 'ai-mode'].includes(provider)
function asArray(x: unknown) {
  if (x === undefined) return []
  check(
    Array.isArray(x),
    'Use arrays for answers, Google surfaces and failures.',
  )
  return x as unknown[]
}
function promptOf(value: unknown) {
  const prompt = record(value) ? value.text : value
  check(
    text(prompt) && prompt.length <= 1000,
    'Each scheduled question needs a text prompt of up to 1000 characters.',
  )
  return prompt.trim()
}
function providerOf(value: unknown) {
  check(
    text(value) && value.length <= 100,
    'Every observation needs a text prompt and provider or surface.',
  )
  return value.trim().toLowerCase()
}
function counts() {
  return {
    received: 0,
    failed: 0,
    incomplete: 0,
    manual: 0,
    modelOnly: 0,
    unconfirmed: 0,
    observed: 0,
    undisclosed: 0,
    disclosed: 0,
    limited: 0,
    uniqueQueries: 0,
    repeatedQueries: 0,
  }
}
type Example = { answerIndex: number; queryIndex: number; answers: number }
function group(provider: string, prompt: string, planned: number | null) {
  return {
    provider,
    prompt,
    planned,
    ...counts(),
    missing: null as number | null,
    answerIndexes: [] as number[],
    examples: [] as Example[],
  }
}
type Group = ReturnType<typeof group>

function traceQueries(value: unknown) {
  if (value == null) return []
  check(
    Array.isArray(value),
    'Keep queryFanOut and evidence lists as arrays or null in the JSON snapshot.',
  )
  check(
    value.length <= 30,
    'Use the original trace of up to 30 provider queries per answer.',
  )
  const queries = new Map<string, number>()
  for (const [index, q] of value.entries()) {
    check(
      text(q) && q.length <= 300 && !/\p{Cs}/u.test(q),
      'Each reported query needs 1 to 300 characters. Check the original provider result.',
    )
    const query = q.trim().replace(/\s+/gu, ' ')
    if (!queries.has(query)) queries.set(query, index)
  }
  return [...queries]
}

// Early saved runs silently clipped query text at 300 UTF-16 units and
// stopped at 30 distinct queries. A coincident prefix cannot prove reuse.
export function disclosedTrace(a: {
  queryFanOut?: unknown
  queryTraceLimited?: unknown
  queryTraceVersion?: unknown
}) {
  const list = traceQueries(a.queryFanOut)
  const old = a.queryTraceVersion !== 1
  const safe = old
    ? list.filter(([, i]) => (a.queryFanOut as string[])[i]?.length !== 300)
    : list
  return {
    queries: safe,
    limited:
      a.queryTraceLimited === true ||
      safe.length !== list.length ||
      (old && Array.isArray(a.queryFanOut) && a.queryFanOut.length === 30),
  }
}

function validateRow(
  a: Row,
  provider: string,
  captured: boolean,
  surface: boolean,
) {
  for (const k of [
    'searchObserved',
    'incomplete',
    'queryTraceLimited',
    'present',
  ]) {
    check(
      a[k] === undefined || typeof a[k] === 'boolean',
      `Use true or false for ${k}.`,
    )
  }
  check(
    a.searchCalls == null ||
      a.searchCalls === 0 ||
      validCount(a.searchCalls, Number.MAX_SAFE_INTEGER),
    'Use a non-negative integer or null for searchCalls.',
  )
  check(
    a.mode === undefined ||
      a.mode === 'search' ||
      a.mode === 'model-only' ||
      a.mode === 'manual',
    'Use the original answer mode.',
  )
  const { queries, limited } = disclosedTrace(a)
  const evidence = a.evidence ?? {}
  check(record(evidence), 'Use the evidence object from the original report.')
  const nonempty = (k: string) => {
    const items = evidence[k]
    check(
      items == null || Array.isArray(items),
      'Keep queryFanOut and evidence lists as arrays or null in the JSON snapshot.',
    )
    return !!items?.length
  }
  const [retrieved, cited, verified, generated] = [
    'retrievedSources',
    'citedSources',
    'verifiedCitations',
    'generatedUrls',
  ].map(nonempty)
  const trace =
    (Array.isArray(a.queryFanOut) && a.queryFanOut.length) || a.searchCalls
  const search = trace || retrieved || cited || verified
  const manual = captured || manualProvider(provider) || a.mode === 'manual'
  if (surface) {
    check(
      !trace && !a.queryTraceLimited && a.searchObserved == null && !manual,
      'Google surface results cannot supply model search traces. Use the original Google surface row.',
    )
    check(
      a.present !== false || (!cited && !verified && !retrieved),
      'An absent Google answer cannot supply citations or retrieval.',
    )
  } else if (manual) {
    check(
      !search &&
        !a.queryTraceLimited &&
        !generated &&
        !a.searchObserved &&
        (!a.mode || a.mode === 'manual'),
      'A manual or fixture capture cannot report searches or provider evidence. Keep the original captured text only.',
    )
  } else if (a.mode === 'model-only') {
    check(
      !search && !a.queryTraceLimited && !a.searchObserved,
      'A model-only answer cannot report searches, retrieved sources or provider citations. Check the original snapshot.',
    )
  } else if (a.searchObserved === false) {
    check(
      !search,
      'Search evidence conflicts with searchObserved set to false. Check the original snapshot.',
    )
  }
  return { queries, manual, limited }
}

/** Pass the data of one original ai.prompt-run or ai.prompt-changes.
 * Examples point into answers instead of making additional copies of search
 * strings. A reported phrase is one vote per distinct attempt in this group.
 */
export function analyzeQueryTrace(data: unknown) {
  check(
    record(data) && !data.estimateOnly,
    'Supply one original answer run, not a cost preview.',
  )
  const answers = asArray(data.answers),
    surfaces = asArray(data.googleAi),
    failures = asArray(data.failures)
  check(
    Array.isArray(data.answers) || Array.isArray(data.googleAi),
    'Supply the original answers or googleAi array.',
  )
  check(
    answers.length + surfaces.length <= 500 && failures.length <= 500,
    'Use up to 500 answer and Google surface records and up to 500 failures.',
  )
  const captured = data.capture != null || data.mode === 'manual'
  const scheduled =
    data.providers !== undefined &&
    data.prompts !== undefined &&
    data.samples !== undefined
  check(
    data.samples === undefined || validCount(data.samples, 10),
    'Use 1 to 10 planned samples per prompt and provider.',
  )
  const planned = scheduled ? (data.samples as number) : null
  const groups = new Map<string, Group>()
  const attempts = new Set<string>()
  const implicitSamples = new Set<string>()
  const queriesByGroup = new Map<Group, Map<string, Example>>()
  const pooled = new Set<string>()
  const summary = {
    ...counts(),
    groups: 0,
    surfaces: surfaces.length,
    unassignedFailures: 0,
    otherFailures: 0,
    planned: null as number | null,
    missing: null as number | null,
  }
  if (data.providers !== undefined)
    check(
      Array.isArray(data.providers) && data.providers.length <= 500,
      'Supply a bounded list of planned providers.',
    )
  if (data.prompts !== undefined)
    check(
      Array.isArray(data.prompts) && data.prompts.length <= 500,
      'Supply a bounded list of planned prompts.',
    )
  if (scheduled) {
    const providers = asArray(data.providers).map(providerOf)
    const prompts = asArray(data.prompts).map(promptOf)
    check(
      providers.length &&
        prompts.length &&
        new Set(providers).size === providers.length &&
        new Set(prompts).size === prompts.length,
      'Use distinct scheduled prompts and providers.',
    )
    const total = providers.length * prompts.length * (planned as number)
    check(total <= 500, 'Supply at most 500 planned answer attempts.')
    summary.planned = total
    for (const prompt of prompts)
      for (const provider of providers) {
        check(
          !secondary(provider),
          'Keep Google surfaces and judge calls separate from model providers.',
        )
        groups.set(key(provider, prompt), group(provider, prompt, planned))
      }
  }
  const samples = data.samples
  function claim(row: Row) {
    const provider = providerOf(row.provider)
    const prompt = promptOf(row.prompt)
    check(
      !secondary(provider),
      'Keep Google surfaces and judge calls separate from model answers.',
    )
    const sample =
      row.sample === undefined && (samples === undefined || samples === 1)
        ? 1
        : row.sample
    check(
      validCount(sample, typeof samples === 'number' ? samples : 10),
      'Use a positive integer sample number within the plan (1 to 10).',
    )
    const id = key(provider, prompt)
    check(
      !scheduled || groups.has(id),
      'An attempt is outside the supplied prompt and provider schedule.',
    )
    check(
      !implicitSamples.has(id) &&
        !(row.sample === undefined && groups.get(id)?.answerIndexes.length) &&
        !(row.sample === undefined && groups.get(id)?.failed),
      'Duplicate or ambiguous attempt. Include the original sample numbers for repeated questions.',
    )
    if (row.sample === undefined) implicitSamples.add(id)
    const slot = JSON.stringify([provider, prompt, sample])
    check(
      !attempts.has(slot),
      'Duplicate or conflicting attempt. Keep one answer or failure per provider, prompt and sample number.',
    )
    attempts.add(slot)
    const g = groups.get(id) ?? group(provider, prompt, planned)
    groups.set(id, g)
    return g
  }
  for (const [answerIndex, a] of answers.entries()) {
    check(
      record(a) &&
        text(a.provider) &&
        text(a.prompt) &&
        a.surface === undefined,
      'Every observation needs a text prompt and provider or surface.',
    )
    const g = claim(a)
    if (data.mode === 'provider-default') {
      const expected = ['gemini', 'perplexity'].includes(g.provider)
        ? 'search'
        : 'model-only'
      check(
        a.mode === expected,
        'Answer mode conflicts with provider defaults. Keep the original run.',
      )
    }
    const { queries, manual, limited } = validateRow(
      a,
      g.provider,
      captured,
      false,
    )
    check(
      !data.mode || data.mode === 'provider-default' || data.mode === a.mode,
      'Answer mode conflicts with the supplied run. Use the original snapshot.',
    )
    g.answerIndexes.push(answerIndex)
    g.received++
    if (a.incomplete) {
      g.incomplete++
      continue
    }
    if (manual) {
      g.manual++
      continue
    }
    if (a.mode === 'model-only') {
      g.modelOnly++
      continue
    }
    if (a.mode !== 'search' || a.searchObserved !== true) {
      g.unconfirmed++
      continue
    }
    g.observed++
    if (limited) g.limited++
    if (!queries.length) {
      g.undisclosed++
      continue
    }
    g.disclosed++
    const freq = queriesByGroup.get(g) ?? new Map<string, Example>()
    queriesByGroup.set(g, freq)
    for (const [query, queryIndex] of queries) {
      pooled.add(query)
      const item = freq.get(query) ?? { answerIndex, queryIndex, answers: 0 }
      item.answers++
      freq.set(query, item)
    }
  }
  const googleSlots = new Set<string>()
  for (const s of surfaces) {
    check(
      record(s) &&
        text(s.surface) &&
        text(s.prompt) &&
        s.provider === undefined,
      'Every Google surface needs a text prompt and surface.',
    )
    const surface = providerOf(s.surface)
    const id = key(surface, promptOf(s.prompt))
    check(
      !googleSlots.has(id),
      'Duplicate Google surface and prompt. Paste one original run.',
    )
    googleSlots.add(id)
    validateRow(s, surface, false, true)
  }
  for (const f of failures) {
    check(record(f), 'Use failure records from the original run.')
    if (text(f.provider) && secondary(providerOf(f.provider))) {
      if (!providerOf(f.provider).startsWith('judge:') && text(f.prompt)) {
        const id = key(providerOf(f.provider), promptOf(f.prompt))
        check(
          !googleSlots.has(id),
          'Duplicate or conflicting Google surface and prompt.',
        )
        googleSlots.add(id)
      }
      summary.otherFailures++
      continue
    }
    if (!text(f.provider) || !text(f.prompt)) {
      summary.unassignedFailures++
      continue
    }
    const g = claim(f)
    // Manual capture uses an explicit placeholder for an empty slot.
    if (f.code !== 'MISSING_OBSERVATION' || !captured) g.failed++
  }
  for (const g of groups.values()) {
    const freq = queriesByGroup.get(g)
    if (freq) {
      g.uniqueQueries = freq.size
      const ordered = [...freq.values()].sort(
        (a, b) =>
          b.answers - a.answers ||
          a.answerIndex - b.answerIndex ||
          a.queryIndex - b.queryIndex,
      )
      g.repeatedQueries = ordered.filter((item) => item.answers > 1).length
      g.examples = ordered.slice(0, 3)
    }
    if (g.planned !== null) g.missing = g.planned - g.received - g.failed
    for (const field of Object.keys(counts()) as (keyof ReturnType<
      typeof counts
    >)[])
      summary[field] += g[field]
  }
  summary.groups = groups.size
  summary.uniqueQueries = pooled.size
  if (summary.planned !== null)
    summary.missing = summary.planned - summary.received - summary.failed
  return { summary, groups: [...groups.values()] }
}
