import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '../../design/ui'
import { notify } from '../../design/notices'
import { formatDate } from '../../format'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { useOpenSettings } from '../../shell/settings/useOpenSettings'
import { useSpaceCommand, type SpaceKind } from './useSpaceCommand'
import './lifecycle.css'

/**
 * What a link to a Project or a channel that is not in the person's Space shows. For someone who may restore it from the
 * trash it says so, with "Restore" and "View trash"; restoring puts the page they asked for in its place at once. For
 * everyone else (not allowed, not found, deleted) it is `fallback`, the very screen a missing item has, so the trash
 * does not show who may see what. A link to a channel of a Project in the trash is answered with the Project (it is what is in
 * the trash, and what is restored). Other screens that link to a Project or a channel (a chat message) call this too.
 */
export function SpaceUnavailable(props: Parameters<typeof SpaceUnavailableBody>[0]) {
  // The screen's texts are a catalog part (`lifecycle`): nothing is drawn until they are in.
  return <CatalogPart name="lifecycle"><SpaceUnavailableBody {...props} /></CatalogPart>
}

function SpaceUnavailableBody({ kind, id, workspaceId, fallback }: { kind: SpaceKind; id: string; workspaceId: string; fallback: ReactNode }) {
  const { t, locale } = useI18n()
  const asProject = useQuery({ ...queries.projectLifecycle(id), enabled: kind === 'PROJECT' && id.length > 0 })
  const asChannel = useQuery({ ...queries.channelLifecycle(id), enabled: kind === 'CHANNEL' && id.length > 0 })
  const lifecycle = kind === 'PROJECT' ? asProject : asChannel
  const { run } = useSpaceCommand(workspaceId)
  const openSettings = useOpenSettings(workspaceId)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (lifecycle.isPending) return <p className="hint" role="status">{t('loading')}</p>
  const state = lifecycle.data
  if (!state?.trashed || !state.canRestore) return <>{fallback}</>
  // What is in the trash is what the answer names: a link to a channel of a Project in the trash answers with the Project.
  const inTrash: SpaceKind = state.lifecycle.kind === 'PROJECT' ? 'PROJECT' : 'CHANNEL'
  const word = t(`life.link.kind.${inTrash}`)
  const restore = async () => {
    setBusy(true)
    setFailed(false)
    const result = await run(inTrash, state.lifecycle.id, 'restore-from-trash', 'TRASHED')
    setBusy(false)
    if (result.ok) notify({ message: t(inTrash === 'PROJECT' ? 'life.done.projectRestored' : 'life.done.channelRestored', { name: state.name }) })
    else setFailed(true)
  }
  return (
    <section className="empty-state life-link-state" aria-labelledby="life-link-title">
      <h2 id="life-link-title">{t('life.link.trashedTitle', { kind: word })}</h2>
      <p>{t(`life.link.trashedBody.${inTrash}`, { name: state.name, date: formatDate(locale, { year: 'numeric', month: 'numeric', day: 'numeric' }, new Date(state.trashed.trashedAt)) })}</p>
      {failed ? <p className="board-error" role="alert">{t('life.failed.restore')}</p> : null}
      <div className="empty-actions">
        <Button type="button" disabled={busy} onClick={() => void restore()}>{t('life.link.restore')}</Button>
        <Button type="button" variant="secondary" onClick={() => openSettings('/space-trash')}>{t('life.link.viewTrash')}</Button>
      </div>
    </section>
  )
}
