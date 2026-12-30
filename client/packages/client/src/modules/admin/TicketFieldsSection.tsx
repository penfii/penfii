import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { TicketFieldGroup, TicketFieldSettings } from '@penfii/contracts'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { mergeUnits, useVersionedDraft, type Merge, type Versioned } from '../../app/useVersionedDraft'
import { AccessEnded } from '../../ui/AccessEnded'
import { DraftNotice } from '../../ui/DraftNotice'
import { noAnswer } from '../../ui/lostAnswer'

/** Each group is one item: its order and what it shows are chosen together. */
const merge: Merge<TicketFieldGroup[]> = (base, mine, latest) =>
  mergeUnits<TicketFieldGroup[]>(latest.map(({ key }) => ({
    key,
    pick: (groups) => groups.find((group) => group.key === key)?.fields.map((field) => [field.key, field.visible]),
    put: (into, from) => into.map((group) => (group.key === key ? from.find((item) => item.key === key) ?? group : group)),
  })))(base, mine, latest)

const versioned = (settings: TicketFieldSettings): Versioned<TicketFieldGroup[]> => ({ value: settings.groups, version: settings.version })

/**
 * Which Ticket fields the detail shows, and their order inside each fixed group. Display only. The status is locked.
 * Each row moves with its own Up and Down buttons, so the order is set from the keyboard too.
 */
export function TicketFieldsSection({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const settings = useQuery(queries.ticketFieldSettings(workspaceId))
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'saved' | 'error'; text: MessageKey } | null>(null)
  const form = useVersionedDraft<TicketFieldGroup[]>({ id: workspaceId, latest: settings.data ? { ...versioned(settings.data), readAt: settings.dataUpdatedAt } : undefined, error: settings.error, merge })

  if (form.closed && settings.dataUpdatedAt > 0) return <AccessEnded title={t('draft.closed.title')} body={t('draft.closed.body')} texts={[]} />
  const groups = form.value
  if (!settings.data || !groups) {
    return settings.isError
      ? <p className="board-error" role="alert">{t('admin.ticketFields.loadError')}</p>
      : <p className="hint" role="status">{t('loading')}</p>
  }

  const name = (key: string) => t(`admin.ticketFields.field.${key}` as MessageKey)
  const edit = (groupKey: string, change: (fields: TicketFieldGroup['fields']) => TicketFieldGroup['fields']) => {
    setMessage(null)
    form.edit((current) => current.map((group) => (group.key === groupKey ? { ...group, fields: change(group.fields) } : group)))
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
    if (!groups) return
    setBusy(true)
    setMessage(null)
    try {
      const saved = await api.putTicketFieldSettings(workspaceId, form.baseVersion, groups.map((group) => ({ key: group.key, fields: group.fields.map((field) => ({ key: field.key, visible: field.visible })) })))
      queryClient.setQueryData(queryKeys.ticketFieldSettings(workspaceId), saved)
      form.saved(groups, versioned(saved))
      setMessage({ kind: 'saved', text: 'admin.ticketFields.saved' })
    } catch (cause) {
      if (isApiError(cause) && cause.code === 'version_conflict') {
        form.conflict()
        await queryClient.invalidateQueries({ queryKey: queryKeys.ticketFieldSettings(workspaceId) })
      } else {
        setMessage({ kind: 'error', text: noAnswer(cause) ? 'lost.save' : 'admin.ticketFields.error' })
      }
    } finally {
      setBusy(false)
    }
  }
  async function reread() {
    return versioned((await settings.refetch({ throwOnError: true })).data!)
  }
  function describe(key: string, latest: TicketFieldGroup[]) {
    const fields = latest.find((group) => group.key === key)?.fields ?? []
    return {
      name: t(`admin.ticketFields.group.${key}` as MessageKey),
      latest: fields.map((field) => (field.visible || field.locked ? name(field.key) : t('draft.hidden', { name: name(field.key) }))).join(', '),
    }
  }

  const locked = busy || form.applying
  return (
    <section className="permissions" aria-labelledby="ticket-fields-title">
      {form.dirty ? <ShortLeaveGuard active /> : null}
      <h3 id="ticket-fields-title">{t('admin.ticketFields.title')}</h3>
      <p className="hint">{t('admin.ticketFields.lead')}</p>
      {groups.map((group) => (
        <fieldset key={group.key} disabled={locked}>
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
      <DraftNotice draft={form} reread={reread} readFailed={settings.isError} describe={describe} />
      <div className="dialog-actions">
        <Button type="button" variant="secondary" disabled={locked || !form.dirty} onClick={() => { form.reset(); setMessage(null) }}>{t('admin.ticketFields.reset')}</Button>
        <Button type="button" variant="primary" disabled={locked || !form.dirty} onClick={() => void save()}>{t('admin.ticketFields.save')}</Button>
      </div>
      {message ? <p className={message.kind === 'saved' ? 'hint' : 'board-error'} role={message.kind === 'saved' ? 'status' : 'alert'}>{t(message.text)}</p> : null}
    </section>
  )
}
