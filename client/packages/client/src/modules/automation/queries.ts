import { queryOptions } from '@tanstack/react-query'
import { withSignal } from '@penfii/api-client'
import { api } from '../../api'
import { automationKeys } from './keys'

/**
 * The reads of the Automation screens: one key and one request per question, and the request is given the query's signal, so
 * that a read nothing waits for any more (a filter or a search typed further, a screen left, a newer read) is aborted.
 */
export const automationQueries = {
  rules: (workspaceId: string, filters: { projectId?: string; state?: string; q?: string } = {}) =>
    queryOptions({
      queryKey: [...automationKeys.list(workspaceId), filters.projectId ?? '', filters.state ?? '', filters.q ?? ''],
      queryFn: ({ signal }) => withSignal(signal, () => api.listAutomationRules(workspaceId, { projectId: filters.projectId || undefined, state: filters.state || undefined, q: filters.q || undefined })),
    }),
  rule: (ruleId: string) => queryOptions({ queryKey: automationKeys.rule(ruleId), queryFn: ({ signal }) => withSignal(signal, () => api.getAutomationRule(ruleId)) }),
  /** `period` is the filter as chosen; the time it reaches back to is counted when the read is made. */
  runs: (ruleId: string, result: string, period: string, from: () => string | undefined) =>
    queryOptions({
      queryKey: [...automationKeys.runs(ruleId), result, period],
      queryFn: ({ signal }) => withSignal(signal, () => api.listAutomationRuns(ruleId, { limit: 50, state: result || undefined, from: from() })),
    }),
  workspaceRuns: (workspaceId: string, ruleId: string, result: string, period: string, from: () => string | undefined) =>
    queryOptions({
      queryKey: [...automationKeys.workspaceRuns(workspaceId), ruleId, result, period],
      queryFn: ({ signal }) => withSignal(signal, () => api.listWorkspaceAutomationRuns(workspaceId, { limit: 100, ruleId: ruleId || undefined, state: result || undefined, from: from() })),
    }),
  run: (runId: string) => queryOptions({ queryKey: automationKeys.run(runId), queryFn: ({ signal }) => withSignal(signal, () => api.getAutomationRun(runId)) }),
  ticketSearch: (workspaceId: string, q: string) =>
    queryOptions({ queryKey: automationKeys.ticketSearch(workspaceId, q), queryFn: ({ signal }) => withSignal(signal, () => api.search(workspaceId, { q, kind: 'ticket', limit: 8 })) }),
  templates: () => queryOptions({ queryKey: automationKeys.templates, queryFn: ({ signal }) => withSignal(signal, () => api.listAutomationTemplates()) }),
  ownerCandidates: (workspaceId: string, projectId: string, q: string) =>
    queryOptions({
      queryKey: automationKeys.ownerCandidates(workspaceId, projectId, q),
      queryFn: ({ signal }) => withSignal(signal, () => api.listAutomationOwnerCandidates(workspaceId, { projectId: projectId || undefined, q: q || undefined })),
    }),
  manual: (projectId: string) => queryOptions({ queryKey: automationKeys.manual(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.listAutomationManualRules(projectId)), staleTime: 30_000 }),
}
