import { tipsEnabled } from './implementation-help.js'
import type { Report } from './model.js'
import { isCodingAgent } from './telemetry.js'

/**
 * One light line after a link check that found nothing broken.
 *
 * Only a person at a terminal sees it, on stderr. An agent could repeat a joke
 * as a finding, so it never goes to agents, CI, MCP or the report itself.
 */
export function lightLine(
  report: Report,
  env: Record<string, string | undefined> = process.env,
  terminal = process.stderr.isTTY === true,
) {
  if (
    report.id !== 'site.link-check' ||
    !terminal ||
    isCodingAgent(env) ||
    !tipsEnabled(env)
  )
    return
  const { counts, verified } = report.data as {
    counts: { broken: number; error: number }
    verified: number
  }
  if (!verified || counts.broken || counts.error) return
  // With gaps in the evidence, claim only the links that were checked.
  const checked =
    report.coverage.status === 'complete' ? '' : ` in the ${verified} checked`
  return `No broken links${checked}. Enjoy it. Someone’s about to rename a page.`
}
