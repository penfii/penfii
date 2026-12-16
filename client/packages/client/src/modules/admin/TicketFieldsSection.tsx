import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { TicketFieldGroup } from '@penfii/contracts'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../queries'
import { queryKeys } from '../../queryKeys'

/**
 * Which Ticket fields the detail shows, and their order inside each fixed group. Display only. The status is locked.
 * Each row moves with its own Up and Down buttons, so the order is set from the keyboard too.
 */
export function TicketFieldsSection({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const settings = useQuery(queries.ticketFieldSettings(workspaceId))
  const [groups, setGroups] = useState<TicketFieldGroup[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'saved' | 'conflict' | 'error'; text: MessageKey } | null>(null)
  const version = settings.data?.version

  useEffect(() => {
    if (settings.data) setGroups(settings.data.groups)
  }, [settings.data])

  if (settings.isError) return <p className="board-error" role="alert">{t('admin.ticketFields.loadError')}</p>
  if (!groups || version === undefined) return <p className="hint" role="status">{t('loading')}</p>

  const name = (key: string) => t(`admin.ticketFields.field.${key}` as MessageKey)
  const edit = (groupKey: string, change: (fields: TicketFieldGroup['fields']) => TicketFieldGroup['fields']) => {
    setMessage(null)
    setGroups(groups.map((group) => (group.key === groupKey ? { ...group, fields: change(group.fields) } : group)))
  }
  const move = (groupKey: string, index: number, step: -1 | 1) =>
    edit(groupKey, (fields) => {
      const next = [...fields]
      const target = index + step
      if (target < 0 || target >= next.length) return fields
      ;[next[index], next[target]] = [next[target]!, next[index]!]
      return next
    })

  async function save() {
    if (!groups || version === undefined) return
    setBusy(true)
    setMessage(null)
    try {
      const saved = await api.putTicketFieldSettings(workspaceId, version, groups.map((group) => ({ key: group.key, fields: group.fields.map((field) => ({ key: field.key, visible: field.visible })) })))
      queryClient.setQueryData(queryKeys.ticketFieldSettings(workspaceId), saved)
      setGroups(saved.groups)
      setMessage({ kind: 'saved', text: 'admin.ticketFields.saved' })
    } catch (cause) {
      if (isApiError(cause) && cause.code === 'version_conflict') {
        await queryClient.invalidateQueries({ queryKey: queryKeys.ticketFieldSettings(workspaceId) })
        setMessage({ kind: 'conflict', text: 'admin.ticketFields.conflict' })
      } else {
        setMessage({ kind: 'error', text: 'admin.ticketFields.error' })
      }
    } finally {
      setBusy(false)
    }
  }

  const changed = JSON.stringify(groups) !== JSON.stringify(settings.data?.groups)
  return (
    <section className="permissions" aria-labelledby="ticket-fields-title">
      <h3 id="ticket-fields-title">{t('admin.ticketFields.title')}</h3>
      <p className="hint">{t('admin.ticketFields.lead')}</p>
      {groups.map((group) => (
        <fieldset key={group.key} disabled={busy}>
          <legend>{t(`admin.ticketFields.group.${group.key}` as MessageKey)}</legend>
          <ul className="ticket-fields-list">
            {group.fields.map((field, index) => (
              <li key={field.key}>
                <label>
                  <input type="checkbox" checked={field.visible || field.locked} disabled={field.locked} aria-label={t('admin.ticketFields.visible', { field: name(field.key) })} onChange={(event) => edit(group.key, (fields) => fields.map((item) => (item.key === field.key ? { ...item, visible: event.target.checked } : item)))} />
                  {name(field.key)}
                </label>
                {field.locked ? <span className="hint">{t('admin.ticketFields.locked')}</span> : null}
                <Button type="button" variant="ghost" disabled={index === 0} aria-label={t('admin.ticketFields.up', { field: name(field.key) })} onClick={() => move(group.key, index, -1)}>↑</Button>
                <Button type="button" variant="ghost" disabled={index === group.fields.length - 1} aria-label={t('admin.ticketFields.down', { field: name(field.key) })} onClick={() => move(group.key, index, 1)}>↓</Button>
              </li>
            ))}
          </ul>
        </fieldset>
      ))}
      <div className="dialog-actions">
        <Button type="button" variant="secondary" disabled={busy || !changed} onClick={() => { setGroups(settings.data?.groups ?? groups); setMessage(null) }}>{t('admin.ticketFields.reset')}</Button>
        <Button type="button" variant="primary" disabled={busy || !changed} onClick={() => void save()}>{t('admin.ticketFields.save')}</Button>
      </div>
      {message ? <p className={message.kind === 'saved' ? 'hint' : 'board-error'} role={message.kind === 'saved' ? 'status' : 'alert'}>{t(message.text)}</p> : null}
    </section>
  )
}
