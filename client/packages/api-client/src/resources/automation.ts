import type { AutomationManualRuns, AutomationTemplates, AutomationOwnerCandidate, CreateFromTemplateRequest, AutomationExampleEvent, AutomationPreview, AutomationRunDetail, AutomationRunList, AutomationRuleDetail, AutomationRuleSummary, AutomationRunsAccepted, AutomationValidation, AutomationVersionInfo, CreateAutomationRuleRequest, RunAutomationRuleRequest, UpdateAutomationRuleRequest } from '@penfii/contracts'
import { request } from '../transport'

export const automationApi = {
    listAutomationRules(workspaceId: string, query: { projectId?: string; state?: string; q?: string } = {}): Promise<{ rules: AutomationRuleSummary[] }> {
      return request(`/v1/workspaces/${workspaceId}/automation/rules`, { query }) as Promise<{ rules: AutomationRuleSummary[] }>
    },
    getAutomationRule(ruleId: string): Promise<AutomationRuleDetail> {
      return request(`/v1/automation/rules/${ruleId}`) as Promise<AutomationRuleDetail>
    },
    createAutomationRule(body: CreateAutomationRuleRequest): Promise<AutomationRuleDetail> {
      return request('/v1/automation/rules', { method: 'POST', body }) as Promise<AutomationRuleDetail>
    },
    updateAutomationRule(ruleId: string, body: UpdateAutomationRuleRequest): Promise<AutomationRuleDetail> {
      return request(`/v1/automation/rules/${ruleId}`, { method: 'PATCH', body }) as Promise<AutomationRuleDetail>
    },
    deleteAutomationRule(ruleId: string): Promise<void> {
      return request(`/v1/automation/rules/${ruleId}`, { method: 'DELETE' }).then(() => undefined)
    },
    validateAutomationRule(ruleId: string): Promise<AutomationValidation> {
      return request(`/v1/automation/rules/${ruleId}/validate`, { method: 'POST', body: {} }) as Promise<AutomationValidation>
    },
    activateAutomationRule(ruleId: string, confirmScopeHash: string): Promise<AutomationRuleDetail> {
      return request(`/v1/automation/rules/${ruleId}/activate`, { method: 'POST', body: { confirmScopeHash } }) as Promise<AutomationRuleDetail>
    },
    deactivateAutomationRule(ruleId: string): Promise<AutomationRuleDetail> {
      return request(`/v1/automation/rules/${ruleId}/deactivate`, { method: 'POST', body: {} }) as Promise<AutomationRuleDetail>
    },
    enableAutomationRule(ruleId: string, confirmScopeHash: string): Promise<AutomationRuleDetail> {
      return request(`/v1/automation/rules/${ruleId}/enable`, { method: 'POST', body: { confirmScopeHash } }) as Promise<AutomationRuleDetail>
    },
    previewAutomationReapproval(ruleId: string): Promise<AutomationValidation> {
      return request(`/v1/automation/rules/${ruleId}/reapproval`) as Promise<AutomationValidation>
    },
    reapproveAutomationRule(ruleId: string, confirmScopeHash: string): Promise<AutomationRuleDetail> {
      return request(`/v1/automation/rules/${ruleId}/reapprove`, { method: 'POST', body: { confirmScopeHash } }) as Promise<AutomationRuleDetail>
    },
    duplicateAutomationRule(ruleId: string): Promise<AutomationRuleDetail> {
      return request(`/v1/automation/rules/${ruleId}/duplicate`, { method: 'POST', body: {} }) as Promise<AutomationRuleDetail>
    },
    listAutomationRuleVersions(ruleId: string): Promise<{ versions: AutomationVersionInfo[] }> {
      return request(`/v1/automation/rules/${ruleId}/versions`) as Promise<{ versions: AutomationVersionInfo[] }>
    },
    restoreAutomationRuleVersion(ruleId: string, versionNo: number): Promise<AutomationRuleDetail> {
      return request(`/v1/automation/rules/${ruleId}/versions/${versionNo}/restore`, { method: 'POST', body: {} }) as Promise<AutomationRuleDetail>
    },
    listAutomationManualRules(projectId: string): Promise<AutomationManualRuns> {
      return request(`/v1/projects/${projectId}/automation/manual-rules`) as Promise<AutomationManualRuns>
    },
    runAutomationRule(ruleId: string, body: RunAutomationRuleRequest): Promise<AutomationRunsAccepted> {
      return request(`/v1/automation/rules/${ruleId}/run`, { method: 'POST', body }) as Promise<AutomationRunsAccepted>
    },
    listAutomationOwnerCandidates(workspaceId: string, query: { projectId?: string; q?: string } = {}): Promise<{ people: AutomationOwnerCandidate[] }> {
      return request(`/v1/workspaces/${workspaceId}/automation/owner-candidates`, { query }) as Promise<{ people: AutomationOwnerCandidate[] }>
    },
    listAutomationTemplates(): Promise<AutomationTemplates> {
      return request('/v1/automation/templates') as Promise<AutomationTemplates>
    },
    createAutomationRuleFromTemplate(templateId: string, body: CreateFromTemplateRequest): Promise<AutomationRuleDetail> {
      return request(`/v1/automation/templates/${templateId}/create`, { method: 'POST', body }) as Promise<AutomationRuleDetail>
    },
    listAutomationRuns(ruleId: string, query: { state?: string; from?: string; to?: string; limit?: number } = {}): Promise<AutomationRunList> {
      return request(`/v1/automation/rules/${ruleId}/runs`, { query }) as Promise<AutomationRunList>
    },
    listWorkspaceAutomationRuns(workspaceId: string, query: { ruleId?: string; state?: string; from?: string; to?: string; limit?: number } = {}): Promise<AutomationRunList> {
      return request(`/v1/workspaces/${workspaceId}/automation/runs`, { query }) as Promise<AutomationRunList>
    },
    getAutomationRun(runId: string): Promise<AutomationRunDetail> {
      return request(`/v1/automation/runs/${runId}`) as Promise<AutomationRunDetail>
    },
    retryAutomationRun(runId: string): Promise<AutomationRunDetail> {
      return request(`/v1/automation/runs/${runId}/retry`, { method: 'POST', body: {} }) as Promise<AutomationRunDetail>
    },
    previewAutomationRule(ruleId: string, ticketId: string | null, exampleEvent?: AutomationExampleEvent | null): Promise<AutomationPreview> {
      return request(`/v1/automation/rules/${ruleId}/preview`, { method: 'POST', body: { ticketId, exampleEvent: exampleEvent ?? null } }) as Promise<AutomationPreview>
    },
}
