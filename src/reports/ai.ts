import { llmReports } from './ai-llm.js'
import { webReports } from './ai-web.js'
import { reports as buyer } from './buyer-test.js'
import type { ReportDefinition } from './shared.js'

export const reports: ReportDefinition[] = [
  ...webReports,
  ...llmReports,
  ...buyer,
]
