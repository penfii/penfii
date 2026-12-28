import { useEffect, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, Field, Select } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { ActionPicker } from './ActionPicker'
import { ChannelField, ClearableInput, LabelsField, PersonField, ProjectField, SprintField, StatusField, TicketField, TypeField } from './ActionFields'
import { PARENT_TARGET_ACTIONS, newAction, type Action } from './model'
import { MarkdownVariableText } from './MarkdownVariableText'
import { fillExamples } from './exampleValues'
import { useExamples } from './useExamples'
import { VariableText } from './VariableField'

type Props = { workspaceId: string; projectIds: string[]; variables: readonly string[]; actions: Action[]; onChange: (next: Action[]) => void }

/** The THEN step of one branch: the actions in order. Each runs as the rule's approver, so what the approver may not do fails and is recorded. */
export function ActionsEditor({ workspaceId, projectIds, variables, actions, onChange }: Props) {
  const { t } = useI18n()
  // The action just added: the focus goes to its first field, not to the Add button above which it appeared.
  const list = useRef<HTMLOListElement>(null)
  const added = useRef<number | null>(null)
  useEffect(() => {
    if (added.current === null) return
    const item = list.current?.children[added.current]
    added.current = null
    const field = item?.querySelector<HTMLElement>('textarea, input:not([type="hidden"])') ?? item?.querySelector<HTMLElement>('select')
    field?.focus()
  }, [actions.length])
  const set = (index: number, next: Action) => onChange(actions.map((a, i) => (i === index ? next : a)))
  const move = (index: number, by: -1 | 1) => {
    const target = index + by
    if (target < 0 || target >= actions.length) return
    const next = [...actions]
    const [item] = next.splice(index, 1)
    if (item) next.splice(target, 0, item)
    onChange(next)
  }
  return (
    <div className="automation-actions">
      <ol ref={list}>
        {actions.map((action, index) => (
          <li key={index} className="automation-action">
            <div className="automation-action-head">
              <ActionPicker kind={action.kind} onPick={(kind) => set(index, newAction(kind))} />
              <span className="automation-action-tools">
                <Button variant="ghost" disabled={index === 0} onClick={() => move(index, -1)} aria-label={t('automation.action.up')}>↑</Button>
                <Button variant="ghost" disabled={index === actions.length - 1} onClick={() => move(index, 1)} aria-label={t('automation.action.down')}>↓</Button>
                <Button variant="ghost" onClick={() => onChange(actions.filter((_, i) => i !== index))}>{t('automation.remove')}</Button>
              </span>
            </div>
            {PARENT_TARGET_ACTIONS.has(action.kind) ? (
              <Field label={t('automation.action.target')}>
                <Select value={action.target ?? 'ticket'} onChange={(event) => set(index, { ...action, target: event.target.value === 'parent' ? 'parent' : undefined })}>
                  <option value="ticket">{t('automation.action.target.ticket')}</option>
                  <option value="parent">{t('automation.action.target.parent')}</option>
                </Select>
              </Field>
            ) : null}
            <ActionParams workspaceId={workspaceId} projectIds={projectIds} variables={variables} action={action} onChange={(next) => set(index, next)} />
          </li>
        ))}
      </ol>
      <Button variant="secondary" onClick={() => { added.current = actions.length; onChange([...actions, newAction('comment')]) }}>{t('automation.action.add')}</Button>
    </div>
  )
}

function ActionParams({ workspaceId, projectIds, variables, action, onChange }: { workspaceId: string; projectIds: string[]; variables: readonly string[]; action: Action; onChange: (next: Action) => void }) {
  const { t } = useI18n()
  const params = action.params
  const str = (key: string) => (typeof params[key] === 'string' ? (params[key] as string) : '')
  const put = (key: string, value: unknown) => {
    const next = { ...params }
    if (value === '' || value === undefined) delete next[key]
    else next[key] = value
    onChange({ ...action, params: next })
  }
  const board = useQuery({ ...queries.projectBoard(projectIds[0] ?? ''), enabled: projectIds.length === 1 && action.kind === 'change_status' })
  const examples = useExamples(workspaceId, projectIds)
  const one = projectIds.length === 1 ? (projectIds[0] ?? '') : ''
  const chosenProject = str('projectId') || one
  const strings = (key: string) => (Array.isArray(params[key]) ? (params[key] as string[]) : [])
  const priority = (
    <Field label={t('automation.field.priority')}>
      <Select value={str('priority')} onChange={(event) => put('priority', event.target.value)}>
        <option value="">{t('automation.param.keep')}</option>
        {(['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const).map((p) => <option key={p} value={p}>{t(`automation.value.${p}` as MessageKey)}</option>)}
      </Select>
    </Field>
  )
  const labels = (
    params.labelIds === undefined ? (
      <Button variant="ghost" onClick={() => put('labelIds', [])}>{t('automation.param.labelsSet')}</Button>
    ) : (
      <>
        <LabelsField projectId={chosenProject} value={strings('labelIds')} onChange={(next) => put('labelIds', next)} />
        <Button variant="ghost" onClick={() => { const next = { ...params }; delete next.labelIds; onChange({ ...action, params: next }) }}>{t('automation.param.labelsKeep')}</Button>
      </>
    )
  )
  // Text actions say how their text is read; a rule saved before Markdown has `plain` written into it.
  const format = (
    <>
    <Field label={t('automation.param.format')}>
      <Select value={str('format') === 'markdown' ? 'markdown' : 'plain'} onChange={(event) => onChange({ ...action, params: { ...params, format: event.target.value } })}>
        <option value="plain">{t('automation.format.plain')}</option>
        <option value="markdown">{t('automation.format.markdown')}</option>
      </Select>
    </Field>
    <p className="hint">{t(str('format') === 'markdown' ? 'automation.format.markdownHint' : 'automation.format.plainHint')}</p>
    </>
  )
  switch (action.kind) {
    case 'comment':
      return (
        <div className="automation-params">
          <MarkdownVariableText label={t('automation.param.text')} value={str('text')} variables={variables} format={str('format') === 'markdown' ? 'markdown' : 'plain'} examples={examples} onChange={(v) => onChange({ ...action, params: { ...params, text: v } })} />
          {format}
        </div>
      )
    case 'change_status':
      return (
        <div className="automation-params">
          {projectIds.length === 1 ? (
            <Field label={t('automation.param.status')}>
              <Select value={str('statusId')} onChange={(event) => put('statusId', event.target.value)}>
                <option value="">{t('automation.choose')}</option>
                {(board.data?.states ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
          ) : (
            <VariableText label={t('automation.param.statusId')} value={str('statusId')} variables={variables} onChange={(v) => put('statusId', v)} />
          )}
          <p className="hint">{t('automation.param.statusHint')}</p>
          <VariableText label={t('automation.param.reason')} value={str('reason')} variables={variables} onChange={(v) => put('reason', v)} />
          <VariableText label={t('automation.param.transitionComment')} value={str('comment')} variables={variables} onChange={(v) => put('comment', v)} />
        </div>
      )
    case 'assign':
      return <PersonField workspaceId={workspaceId} assigneeIn={projectIds} label={t('automation.param.assignee')} value={str('assigneeId')} variables={variables} onChange={(v) => put('assigneeId', v)} />
    case 'update_fields':
      return (
        <div className="automation-params">
          <VariableText label={t('automation.param.title')} value={str('title')} variables={variables} onChange={(v) => put('title', v)} />
          {/* The description is kept unless the rule sets it; an empty one clears it (PFI-069 #1). */}
          {params.description === undefined ? (
            <Button variant="ghost" onClick={() => onChange({ ...action, params: { ...params, description: '', format: str('format') || 'markdown' } })}>{t('automation.param.descriptionSet')}</Button>
          ) : (
            <>
              <MarkdownVariableText label={t('automation.param.description')} value={str('description')} variables={variables} format={str('format') === 'markdown' ? 'markdown' : 'plain'} examples={examples} onChange={(v) => onChange({ ...action, params: { ...params, description: v } })} />
              {format}
              <p className="hint">{t('automation.param.descriptionClears')}</p>
              <Button variant="ghost" onClick={() => { const next = { ...params }; delete next.description; delete next.format; onChange({ ...action, params: next }) }}>{t('automation.param.descriptionKeep')}</Button>
            </>
          )}
          {priority}
          <ClearableInput label={t('automation.field.dueOn')} kind="date" value={params.dueOn} onChange={(v) => put('dueOn', v)} />
          <ClearableInput label={t('automation.param.estimate')} kind="number" value={params.estimate} onChange={(v) => put('estimate', v)} />
          <ClearableInput label={t('automation.param.plannedStart')} kind="datetime-local" value={params.plannedStartAt} onChange={(v) => put('plannedStartAt', v)} />
          <TypeField projectId={one} value={str('typeId')} onChange={(v) => put('typeId', v)} />
          {labels}
          <p className="hint">{t('automation.param.fieldsHint')}</p>
        </div>
      )
    case 'create_ticket':
    case 'create_subtask':
      return (
        <div className="automation-params">
          <VariableText label={t('automation.param.title')} value={str('title')} variables={variables} onChange={(v) => put('title', v)} />
          <MarkdownVariableText label={t('automation.param.description')} value={str('description')} variables={variables} format={str('format') === 'markdown' ? 'markdown' : 'plain'} examples={examples} onChange={(v) => put('description', v)} />
          {format}
          {action.kind === 'create_ticket' ? <ProjectField workspaceId={workspaceId} projectIds={projectIds} label={t('automation.param.project')} value={str('projectId')} optional onChange={(v) => put('projectId', v)} /> : null}
          <StatusField projectId={chosenProject} label={t('automation.param.initialStatus')} value={str('statusId')} optional onChange={(v) => put('statusId', v)} />
          {priority}
          <TypeField projectId={chosenProject} value={str('typeId')} onChange={(v) => put('typeId', v)} />
          <PersonField workspaceId={workspaceId} assigneeIn={chosenProject ? [chosenProject] : projectIds} label={t('automation.param.assignee')} value={str('assigneeId')} variables={variables} onChange={(v) => put('assigneeId', v)} />
          <Field label={t('automation.field.dueOn')}>
            <input type="date" value={str('dueOn')} onChange={(event) => put('dueOn', event.target.value)} />
          </Field>
          <Field label={t('automation.param.estimate')}>
            <input type="number" min={0} step="any" value={typeof params.estimate === 'number' || typeof params.estimate === 'string' ? String(params.estimate) : ''} onChange={(event) => put('estimate', event.target.value)} />
          </Field>
          {labels}
          <p className="hint">{t('automation.param.createHint')}</p>
        </div>
      )
    case 'add_relation':
    case 'remove_relation':
    case 'add_dependency':
    case 'remove_dependency':
      return (
        <div className="automation-params">
          <TicketField workspaceId={workspaceId} label={t('automation.param.otherTicket')} value={str('otherTicketId')} variables={variables} onChange={(v) => put('otherTicketId', v)} />
          {action.kind === 'add_dependency' ? (
            <Field label={t('automation.param.direction')}>
              <Select value={str('direction') || 'blocks'} onChange={(event) => put('direction', event.target.value)}>
                <option value="blocks">{t('automation.param.direction.blocks')}</option>
                <option value="blockedBy">{t('automation.param.direction.blockedBy')}</option>
              </Select>
            </Field>
          ) : null}
          <p className="hint">{t('automation.param.scopeHint')}</p>
        </div>
      )
    case 'assign_sprint':
      return <SprintField projectId={one} value={str('sprintId')} onChange={(v) => put('sprintId', v)} />
    case 'copy_ticket':
      return <VariableText label={t('automation.param.copyTitle')} value={str('title')} variables={variables} onChange={(v) => put('title', v)} />
    case 'send_channel_message':
      return (
        <div className="automation-params">
          <ChannelField workspaceId={workspaceId} value={str('channelId')} onChange={(v) => put('channelId', v)} />
          <MarkdownVariableText label={t('automation.param.text')} value={str('text')} variables={variables} format={str('format') === 'markdown' ? 'markdown' : 'plain'} examples={examples} onChange={(v) => put('text', v)} />
          {format}
          <p className="hint">{t('automation.param.disclosure')}</p>
        </div>
      )
    case 'set_parent':
      return (
        <div className="automation-params">
          <TicketField workspaceId={workspaceId} label={t('automation.param.parentId')} value={str('parentId')} variables={variables} onChange={(v) => put('parentId', v)} />
          <p className="hint">{t('automation.param.scopeHint')}</p>
        </div>
      )
    case 'notify_user':
      return (
        <div className="automation-params">
          <PersonField workspaceId={workspaceId} label={t('automation.param.recipient')} value={str('recipientId')} variables={variables} onChange={(v) => put('recipientId', v)} />
          <VariableText label={t('automation.param.text')} value={str('text')} variables={variables} multiline onChange={(v) => onChange({ ...action, params: { ...params, text: v, format: 'plain' } })} />
          {str('text') !== '' ? <p className="hint" data-notice-preview="">{t('automation.preview.notice', { text: fillExamples(str('text'), examples.context) })}</p> : null}
          <p className="hint">{t('automation.param.notifyHint')}</p>
        </div>
      )
    case 'mirror_ticket':
    case 'change_mirror_placement':
    case 'remove_mirror':
    case 'move_ticket':
      return (
        <div className="automation-params">
          <ProjectField workspaceId={workspaceId} projectIds={projectIds} label={t('automation.param.project')} value={str('projectId')} onChange={(v) => put('projectId', v)} />
          {action.kind === 'mirror_ticket' || action.kind === 'change_mirror_placement' ? <StatusField projectId={str('projectId')} label={t('automation.param.status')} value={str('statusId')} onChange={(v) => put('statusId', v)} /> : null}
          {action.kind === 'move_ticket' ? <p className="hint" role="note">{t('automation.param.moveHint')}</p> : null}
        </div>
      )
    default:
      return null
  }
}
