import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import type { TrashedSpace } from '@penfii/contracts'
import { Button } from '../../design/ui'
import { notify } from '../../design/notices'
import { formatStamp } from '../../format'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { useIsMobile } from '../../design/useIsMobile'
import { useSpaceCommand } from './useSpaceCommand'
import './lifecycle.css'

type KindFilter = 'all' | 'PROJECT' | 'CHANNEL'
type Sort = 'recent' | 'name'
const keyOf = (item: Pick<TrashedSpace, 'kind' | 'id'>) => `${item.kind}:${item.id}`

/**
 * Settings > Workspace > Project and channel trash (PFI-156): what the person may restore, found in one place. The list is
 * what the server gives this person (each sees only what they run); names, who moved it and when, the state a restore returns
 * it to, never the content. Search, kind and sort work on the list; several can be chosen and restored at once, item by item:
 * those that fail stay chosen. A restore runs without asking.
 */
export function SpaceTrashScreen(props: Parameters<typeof SpaceTrashScreenBody>[0]) {
  // The screen's texts are a catalog part (`lifecycle`): nothing is drawn until they are in.
  return <CatalogPart name="lifecycle"><SpaceTrashScreenBody {...props} /></CatalogPart>
}

function SpaceTrashScreenBody({ workspaceId }: { workspaceId: string }) {
  const { t, locale } = useI18n()
  const navigate = useNavigate()
  const mobile = useIsMobile()
  const trash = useQuery({ ...queries.spaceTrash(workspaceId), placeholderData: (previous) => previous })
  const { run } = useSpaceCommand(workspaceId)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<KindFilter>('all')
  const [sort, setSort] = useState<Sort>('recent')
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [selecting, setSelecting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const list = useRef<HTMLUListElement>(null)
  const focusAt = useRef<number | null>(null)

  const all = useMemo(() => trash.data ?? [], [trash.data])
  const shown = useMemo(() => {
    const text = query.trim().toLowerCase()
    const found = all.filter((item) => (kind === 'all' || item.kind === kind) && (text === '' || item.name.toLowerCase().includes(text)))
    return [...found].sort((a, b) => (sort === 'name' ? a.name.localeCompare(b.name) : Date.parse(b.trashedAt) - Date.parse(a.trashedAt)))
  }, [all, query, kind, sort])

  // After a restore the focus moves on to the row that took its place.
  useEffect(() => {
    if (focusAt.current === null) return
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('button[data-restore]')
    const target = buttons?.[Math.min(focusAt.current, (buttons?.length ?? 1) - 1)]
    if (target) target.focus()
    focusAt.current = null
  }, [shown])

  // What is no longer in the trash is no longer chosen.
  useEffect(() => {
    const present = new Set(all.map(keyOf))
    setChosen((current) => (current.size === 0 || [...current].every((key) => present.has(key)) ? current : new Set([...current].filter((key) => present.has(key)))))
  }, [all])

  const place = (item: TrashedSpace): string =>
    item.kind === 'PROJECT'
      ? `/w/${workspaceId}/projects/${item.id}`
      : item.projectId
        ? `/w/${workspaceId}/projects/${item.projectId}/chat/${item.id}`
        : `/w/${workspaceId}/c/${item.id}`

  const restored = (item: TrashedSpace) => {
    const name = item.kind === 'CHANNEL' ? `#${item.name}` : item.name
    notify({
      message: t(item.restoresTo === 'ARCHIVED' ? 'life.trash.restoredArchived' : 'life.trash.restored', { name }),
      action: { label: t('life.open'), run: () => void navigate(place(item)) },
    })
  }

  const restore = async (items: TrashedSpace[]) => {
    if (items.length === 0 || busy) return
    setBusy(true)
    setMessage(null)
    const failed: TrashedSpace[] = []
    let done = 0
    for (const item of items) {
      const result = await run(item.kind, item.id, 'restore-from-trash', 'TRASHED')
      if (result.ok) {
        done += 1
        if (items.length === 1) restored(item)
      } else {
        failed.push(item)
      }
    }
    setBusy(false)
    if (items.length === 1 && failed.length === 1) {
      setMessage(t('life.trash.failedOne', { name: failed[0]?.name ?? '' }))
    } else if (items.length > 1) {
      if (failed.length === 0) notify({ message: t('life.trash.restored', { name: String(done) }) })
      else setMessage(t('life.trash.partial', { total: String(items.length), ok: String(done), names: failed.map((item) => item.name).join(', ') }))
    }
    // Those that did not come back stay chosen; the rest leave the list.
    setChosen(new Set(failed.map(keyOf)))
  }

  const toggle = (item: TrashedSpace) =>
    setChosen((current) => {
      const next = new Set(current)
      if (next.has(keyOf(item))) next.delete(keyOf(item))
      else next.add(keyOf(item))
      return next
    })

  const choose = shown.filter((item) => chosen.has(keyOf(item)))
  const filtering = query.trim() !== '' || kind !== 'all'
  const checkboxes = !mobile || selecting

  return (
    <div className="page-scroll life-trash">
      <header className="page-intro">
        <h1>{t('life.trash.title')}</h1>
        <p>{t('life.trash.lead')}</p>
      </header>
      <p className="board-note" role="note">{t('life.trash.keep')}</p>
      {trash.isError && !trash.data ? (
        <p className="board-error" role="alert">
          {t('life.trash.loadError')} <Button type="button" variant="secondary" onClick={() => void trash.refetch()}>{t('life.trash.retry')}</Button>
        </p>
      ) : null}
      {trash.isPending ? <p className="hint" role="status">{t('life.trash.loading')}</p> : null}
      {trash.data && all.length === 0 ? (
        <section className="empty-state">
          <h2>{t('life.trash.empty')}</h2>
          <p>{t('life.trash.emptyBody')}</p>
        </section>
      ) : null}
      {all.length > 0 ? (
        <>
          <div className="list-tools">
            <input type="search" aria-label={t('life.trash.search')} placeholder={t('life.trash.search')} value={query} onChange={(event) => setQuery(event.target.value)} />
            <select aria-label={t('life.trash.kind')} value={kind} onChange={(event) => setKind(event.target.value as KindFilter)}>
              <option value="all">{t('life.trash.kind.all')}</option>
              <option value="PROJECT">{t('life.trash.kind.PROJECT')}</option>
              <option value="CHANNEL">{t('life.trash.kind.CHANNEL')}</option>
            </select>
            <select aria-label={t('life.trash.sort')} value={sort} onChange={(event) => setSort(event.target.value as Sort)}>
              <option value="recent">{t('life.trash.sort.recent')}</option>
              <option value="name">{t('life.trash.sort.name')}</option>
            </select>
            <small className="field-hint" role="status">{t('life.trash.count', { count: String(shown.length) })}</small>
            {mobile ? <Button type="button" variant="secondary" aria-pressed={selecting} onClick={() => { setSelecting((on) => !on); setChosen(new Set()) }}>{t('life.trash.select')}</Button> : null}
          </div>
          {message ? <p className="board-error" role="alert">{message}</p> : null}
          {choose.length > 0 ? (
            <div className="life-trash-bar" role="group" aria-label={t('life.trash.selected', { count: String(choose.length) })}>
              <strong>{t('life.trash.selected', { count: String(choose.length) })}</strong>
              <span className="row-actions">
                <Button type="button" variant="secondary" disabled={busy} onClick={() => setChosen(new Set())}>{t('life.trash.clearSelection')}</Button>
                <Button type="button" disabled={busy} onClick={() => void restore(choose)}>{t('life.trash.restore')}</Button>
              </span>
            </div>
          ) : null}
          {shown.length === 0 && filtering ? (
            <section className="empty-state">
              <h2>{t('life.trash.noMatch')}</h2>
              <div className="empty-actions"><Button type="button" variant="secondary" onClick={() => { setQuery(''); setKind('all') }}>{t('life.trash.clearFilters')}</Button></div>
            </section>
          ) : null}
          <ul ref={list} className="life-trash-list" aria-busy={trash.isFetching || undefined}>
            {shown.map((item, index) => {
              const label = item.kind === 'CHANNEL' ? `# ${item.name}` : item.name
              const where =
                item.kind === 'PROJECT'
                  ? [item.ticketPrefix, item.restoresTo === 'ARCHIVED' ? t('life.trash.restoresArchived') : null].filter(Boolean).join(' · ')
                  : [item.projectName ? t('life.trash.channelIn', { project: item.projectName }) : item.visibility === 'PRIVATE' ? t('life.trash.channelPrivate') : t('life.trash.channelPublic'), item.restoresTo === 'ARCHIVED' ? t('life.trash.restoresArchived') : null].filter(Boolean).join(' · ')
              const isChosen = chosen.has(keyOf(item))
              return (
                <li key={keyOf(item)} className={['life-trash-row', isChosen ? 'is-selected' : '', checkboxes ? 'is-selecting' : ''].filter(Boolean).join(' ')}>
                  {checkboxes ? <input type="checkbox" checked={isChosen} aria-label={t('life.trash.selectItem', { name: label })} onChange={() => toggle(item)} /> : <span aria-hidden="true" />}
                  <span className="life-trash-name">
                    <strong>{label}</strong>
                    {where ? <small>{where}</small> : null}
                  </span>
                  <span className="life-trash-kind">{t(`life.trash.kind.${item.kind}`)}</span>
                  <span className="life-trash-meta">
                    <span>{t('life.trash.by', { name: item.trashedByName, date: formatStamp(item.trashedAt, locale) })}</span>
                  </span>
                  <Button type="button" variant="secondary" data-restore="" disabled={busy} aria-label={t('life.trash.restoreItem', { name: label })} onClick={() => { focusAt.current = index; void restore([item]) }}>
                    {t('life.trash.restore')}
                  </Button>
                </li>
              )
            })}
          </ul>
          <p className="hint">{t('life.trash.sizeHint')}</p>
        </>
      ) : null}
    </div>
  )
}
