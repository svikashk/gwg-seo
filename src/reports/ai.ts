import { llmReports } from './ai-llm.js'
import { webReports } from './ai-web.js'
import type { ReportDefinition } from './shared.js'

export const reports: ReportDefinition[] = [...webReports, ...llmReports]
