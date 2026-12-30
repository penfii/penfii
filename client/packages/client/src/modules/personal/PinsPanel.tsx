import { useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useDocTree } from '../docs/useDocs'
import { DocPinPicker } from './DocPinPicker'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { CloseIcon } from '../../design/icons'
import { CountedInput, focusFirstOver } from '../../ui/countedInput'
import { PIN_TITLE_MAX } from '../../ui/fieldLimits'
import { noAnswer } from '../../ui/lostAnswer'

/** Shared Pins of a Project: what everyone in it should find first. Only a Project admin changes them. */
export function PinsPanel({ projectId, startWith = null }: { projectId: string; /** A form to show open from the start, where adding is the point (the key docs manager). */ startWith?: 'doc' | null }) {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const queryClient = useQueryClient()
  const pins = useQuery(queries.projectPins(projectId))
  const [url, setUrl] = useState('')
  // The forms are folded behind their buttons until asked for (L9, PR-06): the list of pins comes first.
  const [adding, setAdding] = useState<'doc' | 'link' | null>(startWith)
  const [title, setTitle] = useState('')
  const [failed, setFailed] = useState<false | 'pins.error' | 'lost.check' | 'lost.done'>(false)
  const tree = useDocTree(workspaceId, projectId)
  if (!pins.data) return null
  const { canManage } = pins.data
  if (pins.data.pins.length === 0 && !canManage) return null

  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.projectPins(projectId) })
  }
  async function add(event: FormEvent) {
    event.preventDefault()
    if (focusFirstOver(event.currentTarget)) return
    setFailed(false)
    try {
      await api.addProjectPin(projectId, { url: url.trim(), title: title.trim() || null })
      setUrl('')
      setTitle('')
    } catch (cause) {
      setFailed(noAnswer(cause) ? 'lost.check' : 'pins.error')
    }
    await refresh()
  }
  async function addDoc(docId: string) {
    setFailed(false)
    try {
      await api.addProjectPin(projectId, { docId })
    } catch (cause) {
      setFailed(noAnswer(cause) ? 'lost.check' : 'pins.error')
    }
    await refresh()
  }
  async function reorder(pinId: string, beforePinId: string | null) {
    setFailed(false)
    try {
      await api.moveProjectPin(projectId, pinId, beforePinId)
    } catch (cause) {
      setFailed(noAnswer(cause) ? 'lost.done' : 'pins.error')
    }
    await refresh()
  }
  const pinned = new Set(pins.data.pins.flatMap((pin) => (pin.doc ? [pin.doc.id] : [])))
  const choices = (tree.data ?? []).filter((node) => !pinned.has(node.id))
  const list = pins.data.pins
  return (
    <section className="pins-panel" aria-label={t('pins.title')}>
      <h2>{t('pins.title')}</h2>
      <p className="hint">{t('pins.lead')}</p>
      {pins.data.pins.length === 0 ? <p className="hint">{t('pins.empty')}</p> : null}
      <ul className="pin-list">
        {list.map((pin, index) => (
          <li key={pin.id}>
            {pin.doc ? (
              <Link to={`/w/${workspaceId}/projects/${projectId}/docs?doc=${pin.doc.id}`}>{pin.doc.title || pin.title}</Link>
            ) : pin.ticket ? (
              <Link to={`/w/${workspaceId}/projects/${projectId}/work?panel=ticket:${pin.ticket.id}`}>{pin.title}</Link>
            ) : (
              <a href={pin.url ?? '#'} target="_blank" rel="noreferrer noopener">{pin.title || pin.url}</a>
            )}
            {canManage && pin.doc ? (
              <>
                <button type="button" className="icon-button" disabled={index === 0} aria-label={t('docs.pins.moveUp', { title: pin.title })} onClick={() => void reorder(pin.id, list[index - 1]!.id)}>↑</button>
                <button type="button" className="icon-button" disabled={index === list.length - 1} aria-label={t('docs.pins.moveDown', { title: pin.title })} onClick={() => void reorder(pin.id, list[index + 2]?.id ?? null)}>↓</button>
              </>
            ) : null}
            {canManage ? (
              <button type="button" className="icon-button" aria-label={t('pins.remove', { title: pin.title })} onClick={() => void api.removePin(pin.id).finally(refresh)}><CloseIcon /></button>
            ) : null}
          </li>
        ))}
      </ul>
      {canManage && adding === null ? (
        <div className="pins-add">
          <Button type="button" variant="secondary" onClick={() => setAdding('doc')}>{t('pins.openDoc')}</Button>
          <Button type="button" variant="secondary" onClick={() => setAdding('link')}>{t('pins.openLink')}</Button>
        </div>
      ) : null}
      {canManage && adding === 'doc' ? <DocPinPicker pages={choices} autoFocus onPin={(docId) => void addDoc(docId)} onDismiss={() => setAdding(null)} /> : null}
      {canManage && adding === 'link' ? (
        <form className="planning-form" onSubmit={(event) => void add(event)}>
          <input autoFocus aria-label={t('pins.url')} placeholder="https://" value={url} onChange={(event) => setUrl(event.target.value)} />
          <CountedInput aria-label={t('pins.linkTitle')} placeholder={t('pins.linkTitle')} value={title} limit={PIN_TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
          <Button type="submit" variant="secondary" disabled={!url.trim()}>{t('pins.add')}</Button>
          <Button type="button" variant="ghost" onClick={() => setAdding(null)}>{t('cancel')}</Button>
        </form>
      ) : null}
      {/* Also for a move and a key doc, when the form of a link is closed. */}
      {failed ? <p className="board-error" role="alert">{t(failed)}</p> : null}
    </section>
  )
}
