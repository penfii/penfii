import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { automationKeys } from './keys'
import { ManualRunDialog, useManualRules } from './ManualRun'

/** The Automation entry of the Project's settings: how many rules the Project has and a link to its list. */
export function ProjectAutomationCard({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t } = useI18n()
  const rules = useQuery({ queryKey: [...automationKeys.list(workspaceId), projectId, '', ''], queryFn: () => api.listAutomationRules(workspaceId, { projectId }) })
  const manual = useManualRules(projectId, 'PROJECT')
  const [open, setOpen] = useState<(typeof manual)[number] | null>(null)
  const active = rules.data?.rules.filter((r) => r.state === 'ACTIVE').length ?? 0
  return (
    <section className="workflow-card" aria-labelledby="automation-card-title">
      <div className="workflow-card-main">
        <h3 id="automation-card-title">{t('automation.title')}</h3>
        <p className="hint">{t('automation.card.lead')}</p>
        {rules.data ? <p className="hint">{t('automation.card.count', { total: String(rules.data.rules.length), active: String(active) })}</p> : null}
        {manual.length ? (
          <div className="automation-rule-actions" role="group" aria-label={t('automation.card.manual')}>
            {manual.map((rule) => <Button key={rule.ruleId} variant="secondary" onClick={() => setOpen(rule)}>{rule.buttonLabel || rule.name}</Button>)}
          </div>
        ) : null}
        {open ? <ManualRunDialog rule={open} projectId={projectId} workspaceId={workspaceId} onClose={() => setOpen(null)} /> : null}
      </div>
      <Link className="btn btn-secondary workflow-card-open" to={`/w/${workspaceId}/automation?project=${projectId}`}>
        {t('automation.card.open')} <span aria-hidden="true">→</span>
      </Link>
    </section>
  )
}
