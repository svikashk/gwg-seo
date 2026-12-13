import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Project } from '../store.js'
import { normalizeFitIndustries } from './fit-industries.js'

export const stage = z.enum(['lead', 'mql', 'sql', 'opportunity', 'customer'])
export const industryList = z
  .array(z.string().min(1).max(100))
  .min(1)
  .max(50)
  .refine((values) => {
    try {
      normalizeFitIndustries(values)
      return true
    } catch {
      return false
    }
  }, 'Use exact non-personal industry codes without placeholders, account identifiers or control characters.')
export const customerFitSchema = z.strictObject({
  industries: industryList.describe(
    'Exact industry values from the CRM. Compare after trimming and case normalization.',
  ),
  qualifiedStage: stage.describe(
    'Minimum lifecycle stage reached. Confirm the definition with the owner.',
  ),
})
export type CustomerFit = z.infer<typeof customerFitSchema>
export function normalizeFit(rule: CustomerFit) {
  return {
    industries: normalizeFitIndustries(rule.industries),
    qualifiedStage: rule.qualifiedStage,
  }
}

/** A consistency check across local reports. A digest is neither authentication
 * nor anonymization. Do not provide secret or personal data as a rule. */
export function fitSignature(rule: CustomerFit) {
  const canonical = normalizeFit(rule)
  return {
    version: 1 as const,
    industryCount: canonical.industries.length,
    qualifiedStage: canonical.qualifiedStage,
    fingerprint: createHash('sha256')
      .update(
        JSON.stringify([
          'industry-exact-v1',
          canonical.qualifiedStage,
          canonical.industries,
        ]),
      )
      .digest('hex'),
  }
}
export const signatureSchema = z.strictObject({
  version: z.literal(1),
  industryCount: z.number().int().min(1).max(50),
  qualifiedStage: stage,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
})
export function confirmedFit(profile: unknown, project: Project) {
  const parsed = z
    .object({
      project: z.string(),
      customerFit: customerFitSchema,
      customerFitOrigin: z.string(),
    })
    .safeParse(profile)
  if (
    !parsed.success ||
    parsed.data.project !== project.name ||
    parsed.data.customerFitOrigin !== new URL(project.url).origin
  )
    return
  return normalizeFit(parsed.data.customerFit)
}
