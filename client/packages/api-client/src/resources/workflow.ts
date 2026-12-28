import type { WorkflowDefinition, WorkflowDraftBody, WorkflowValidation } from '@penfii/contracts'
import { request } from '../transport'

export const workflowApi = {
    getProjectWorkflow(projectId: string): Promise<WorkflowDefinition> {
      return request(`/v1/projects/${projectId}/workflow`) as Promise<WorkflowDefinition>
    },
    saveWorkflowDraft(projectId: string, baseVersion: number, body: WorkflowDraftBody): Promise<{ baseVersion: number; updatedAt: string }> {
      return request(`/v1/projects/${projectId}/workflow/draft`, { method: 'PUT', body: { baseVersion, ...body } }) as Promise<{ baseVersion: number; updatedAt: string }>
    },
    deleteWorkflowDraft(projectId: string): Promise<void> {
      return request(`/v1/projects/${projectId}/workflow/draft`, { method: 'DELETE' }) as Promise<void>
    },
    validateWorkflow(projectId: string, body: WorkflowDraftBody): Promise<WorkflowValidation> {
      return request(`/v1/projects/${projectId}/workflow/validate`, { method: 'POST', body }) as Promise<WorkflowValidation>
    },
    applyWorkflow(projectId: string, expectedWorkflowVersion: number, body: WorkflowDraftBody, acknowledgedWarnings: string[]): Promise<WorkflowDefinition> {
      return request(`/v1/projects/${projectId}/workflow/apply`, { method: 'POST', body: { expectedWorkflowVersion, acknowledgedWarnings, ...body } }) as Promise<WorkflowDefinition>
    },
}
