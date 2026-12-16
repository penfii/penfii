export const automationKeys = {
  list: (workspaceId: string) => ['automation-rules', workspaceId] as const,
  rule: (ruleId: string) => ['automation-rule', ruleId] as const,
  runs: (ruleId: string) => ['automation-runs', ruleId] as const,
  workspaceRuns: (workspaceId: string) => ['automation-workspace-runs', workspaceId] as const,
  run: (runId: string) => ['automation-run', runId] as const,
  ticketSearch: (workspaceId: string, q: string) => ['automation-ticket-search', workspaceId, q] as const,
  templates: ['automation-templates'] as const,
  ownerCandidates: (workspaceId: string, projectId: string, q: string) => ['automation-owner-candidates', workspaceId, projectId, q] as const,
  manual: (projectId: string) => ['automation-manual', projectId] as const,
}
