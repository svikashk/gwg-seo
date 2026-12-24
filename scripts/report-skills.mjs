// One skill per report, named after its ID: site.redirects -> site-redirects.
// The wording lives in report-skills.json; inputs come from the live schema, so
// a skill cannot describe a field its report does not have.
import { readFileSync } from 'node:fs'
import { describeReport } from '../dist/index.js'

export const REPORTS = JSON.parse(
  readFileSync(new URL('./report-skills.json', import.meta.url), 'utf8'),
)
export const skillName = (id) => id.replaceAll('.', '-')

const oneLine = (text) => text.replace(/\s+/g, ' ').replaceAll('|', '/').trim()
const firstSentence = (text) =>
  text.match(/^.*?[.!?](?=\s+[A-Z]|$)/s)?.[0] ?? text

export function reportDescription(id) {
  const { name, question } = REPORTS[id]
  return `${name}. ${oneLine(firstSentence(describeReport(id).description))} Use when someone asks: ${question}`
}

const kinds = {
  array: 'A list. See `describe` for its format.',
  object: 'A group of fields. See `describe`.',
  string: 'Text.',
  boolean: 'true or false.',
  number: 'A number.',
  integer: 'A whole number.',
}
function inputs(schema) {
  const required = new Set(schema.required ?? [])
  const fields = Object.entries(schema.properties ?? {})
    .filter(([field]) => field !== 'allowPaid' && field !== 'dryRun')
    .sort(([a], [b]) => required.has(b) - required.has(a))
  const shown = fields.slice(0, 8).map(([field, rule]) => {
    const notes = [
      rule.description ? oneLine(rule.description) : '',
      rule.enum ? `One of: ${rule.enum.join(', ')}.` : '',
    ]
    const text =
      (notes.filter(Boolean).join(' ') || kinds[rule.type]) ?? 'See `describe`.'
    return `| \`${field}\` | ${required.has(field) ? 'yes' : 'no'} | ${text} |`
  })
  if (!shown.length) return 'This report takes no inputs.\n'
  const more = fields.length - shown.length
  return `| Input | Required | Meaning |
|---|---|---|
${shown.join('\n')}
${more > 0 ? `\n\`describe\` lists ${more} more optional input${more > 1 ? 's' : ''}.\n` : ''}`
}

/** Sections that differ from the wide skills; build-skills.mjs adds the rest. */
export function reportBody(id, access, parent) {
  const { question, method, params } = REPORTS[id]
  const report = describeReport(id)
  const json = JSON.stringify(params)
  const long = json.length > 300
  return {
    opening: `Answers one question: **${question}**

${oneLine(report.description)}

Access it can use: ${access}.

## Before you run it

${method}

## Inputs

${inputs(report.inputSchema)}`,
    command: long
      ? `Save the inputs as \`input.json\`, replacing the example values:

\`\`\`json
${JSON.stringify(params, null, 2)}
\`\`\``
      : '',
    args: long ? '--params-stdin < input.json' : `--params '${json}'`,
    footer: `This skill runs one report. For the wider job, use the \`${parent}\` skill from the
same repository.`,
  }
}
