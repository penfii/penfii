import { useEffect, useRef, useState } from 'react'
import { TypedDialog } from '../../ui/TypedDialog'
import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import type { AutomationManualRule } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Field } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { automationQueries } from './queries'
import { noAnswer, useRetryKey } from '../../ui/lostAnswer'

type Input = { name: string; label?: string; valueType: string; required?: boolean }

/** The manual rules a person may run here: those aimed at tickets (for a ticket's menu) or at the project. */
export function useManualRules(projectId: string, target: 'TICKET' | 'PROJECT') {
  const rules = useQuery(automationQueries.manual(projectId))
  return (rules.data?.rules ?? []).filter((rule) => rule.targetKind === target)
}

/** Asks only for the inputs the rule declares, then queues the run; the person sees at once that it was accepted. */
export function ManualRunDialog({ rule, projectId, ticketId, workspaceId, onClose }: { rule: AutomationManualRule; projectId: string; ticketId?: string; workspaceId?: string; onClose: () => void }) {
  const { t } = useI18n()
  const inputs = rule.variables as unknown as Input[]
  const [values, setValues] = useState<Record<string, string>>({})
  // One id per content, so a double click or a retry cannot start two runs, and changed inputs are a run of their own.
  const { keyFor } = useRetryKey()
  const run = useMutation({
    mutationFn: () => {
      const content = {
        ticketIds: ticketId ? [ticketId] : [],
        projectId: ticketId ? null : projectId,
        inputs: Object.fromEntries(inputs.filter((i) => values[i.name]).map((i) => [i.name, i.valueType === 'NUMBER' ? Number(values[i.name]) : values[i.name]])),
      }
      return api.runAutomationRule(rule.ruleId, { requestId: keyFor(content), ...content })
    },
  })
  // The run history is on the rule's page, which only those who manage the rule may open: the link is offered when the
  // rule is among the rules the person manages (the same list the Project's Automation card reads).
  const managed = useQuery({
    ...automationQueries.rules(workspaceId ?? '', { projectId }),
    enabled: Boolean(workspaceId) && run.isSuccess,
  })
  const canSeeHistory = Boolean(managed.data?.rules.some((r) => r.id === rule.ruleId))
  // The form is replaced by the result: the focus goes to it, not to the page's body.
  const result = useRef<HTMLParagraphElement>(null)
  useEffect(() => { if (run.isSuccess) result.current?.focus() }, [run.isSuccess])
  const missing = inputs.some((i) => i.required && !values[i.name])
  return (
    <TypedDialog open title={rule.buttonLabel || rule.name} size="sm" onClose={onClose}>
      {run.isSuccess ? (
        <>
          <p role="status" tabIndex={-1} ref={result}>{t('automation.run.accepted')}</p>
          <div className="dialog-actions">
            {canSeeHistory ? <Link className="btn btn-secondary" to={`/w/${workspaceId}/automation/${rule.ruleId}?tab=history`} onClick={onClose}>{t('automation.run.history')}</Link> : null}
            <Button onClick={onClose}>{t('automation.run.close')}</Button>
          </div>
        </>
      ) : (
        <form className="stack" onSubmit={(event) => { event.preventDefault(); if (!missing) run.mutate() }}>
          <p className="hint">{t('automation.run.lead', { name: rule.name })}</p>
          {inputs.map((input) => (
            <Field key={input.name} label={input.label || input.name}>
              <input
                type={input.valueType === 'NUMBER' ? 'number' : input.valueType === 'DATE' ? 'date' : 'text'}
                required={Boolean(input.required)}
                value={values[input.name] ?? ''}
                onChange={(event) => setValues({ ...values, [input.name]: event.target.value })}
              />
            </Field>
          ))}
          <div className="dialog-actions">
            {run.isError ? <p role="alert" className="form-error">{t(noAnswer(run.error) ? 'lost.again' : 'automation.run.failed')}</p> : null}
            <Button type="button" variant="ghost" onClick={onClose}>{t('automation.cancel')}</Button>
            <Button type="submit" disabled={missing || run.isPending}>{t('automation.run.start')}</Button>
          </div>
        </form>
      )}
    </TypedDialog>
  )
}

/** Menu items and the open dialog for a ticket's More menu. */
export function useTicketAutomationActions(workspaceId: string, projectId: string, ticketId: string, enabled: boolean) {
  const rules = useManualRules(projectId, 'TICKET')
  const [open, setOpen] = useState<AutomationManualRule | null>(null)
  const actions = enabled ? rules.map((rule) => ({ key: `automation-${rule.ruleId}`, label: rule.buttonLabel || rule.name, onSelect: () => setOpen(rule) })) : []
  const dialog = open ? <ManualRunDialog rule={open} projectId={projectId} ticketId={ticketId} workspaceId={workspaceId} onClose={() => setOpen(null)} /> : null
  return { actions, dialog }
}
