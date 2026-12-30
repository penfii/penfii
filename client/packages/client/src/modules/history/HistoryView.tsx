import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button, Dialog } from '../../design/ui'
import { useElementWidth } from '../../design/useElementWidth'
import { useI18n } from '../../i18n/I18nProvider'
import { compareTexts, type Comparison } from './diff/compare'
import { compareSources } from './diff/source'
import { wordDiff } from './diff/words'
import { ChangeMark } from './ChangeMark'
import { countChanges, DiffView, type RenderMarkdown } from './DiffView'
import { SourceView } from './SourceView'
import { VersionRow, type HistoryEntry } from './VersionRow'
import './history.css'

export type { HistoryEntry, RenderMarkdown }

export type HistoryText = { title: string; content: string }
/** One side of a comparison: its text and what it is called. */
export type HistorySide = HistoryText & { name: string }

export type HistoryViewProps = {
  heading: string
  /** The Doc or Ticket. */
  subject: string
  onClose: () => void
  /** Newest first; absent while the list is read. */
  entries: readonly HistoryEntry[] | undefined
  /** What stands above the list, for example what of it is shown. */
  listStart?: ReactNode
  /** What stands under the list: more to load, or why there is none. */
  listEnd?: ReactNode
  selected: string | null
  /** Lines are still on their way: the chosen one is brought into view again as they come. */
  filling?: boolean
  onSelect: (id: string) => void
  /** What the chosen record can be compared with, and the chosen one of them. */
  bases: readonly { id: string; name: string }[]
  base: string | null
  onBase: (id: string) => void
  /** The older side; `null` when there is nothing to compare with (the first version). */
  before: HistorySide | null
  /** The newer side; `undefined` while it is read. */
  after: HistorySide | undefined
  /** Why there is no text: still read, not found, or a failed read told by the domain. */
  status?: 'loading' | 'missing' | { error: ReactNode }
  render: RenderMarkdown
  /** What the domain compares besides the text, shown above it; `changes` is how many differences it holds. */
  extra?: { node: ReactNode; changes: number }
  /** What the domain offers for the chosen record, for example restoring it. */
  actions?: ReactNode
  /** Said above the text, for example that something new was saved. */
  banner?: ReactNode
  /** Shown above the full text: who made the record and when. */
  meta?: ReactNode
  /** The chosen record is what there is now: its full text is not an earlier one. */
  isNow?: boolean
  /** The chosen one is an automatic record, not a version: it is called so. */
  isRecord?: boolean
  /** On a narrow window: go straight to the text (the address was followed from a link). */
  startAtText?: boolean
  /** The record chosen in the list is the older side, compared with a newer one: the names change places. */
  swapped?: boolean
  /** Said instead of "this is the first version" when nothing to compare with means something else. */
  firstNote?: ReactNode
  /** A change about to be made, shown before it is made: `before` is what there is now and `after` what it becomes. */
  preview?: { heading: string; note: (changes: number | null) => ReactNode; onBack: () => void; footer: ReactNode; busy?: boolean }
}

/** Below this the list and the text take turns (PFI-346): a phone, large text and zoom follow the same rule. */
const LIST_BESIDE_REM = 56
/** Two columns need this much room for the text itself, not for the window. */
const COLUMNS_REM = 64
/** A source larger than this opens as source: drawing it takes seconds. */
const LARGE_BYTES = 200 * 1024

export const HISTORY_COLUMNS_KEY = 'penfii.history.columns'
export const HISTORY_LIST_KEY = 'penfii.history.list'

export function useKept(key: string, fallback: string): [string, (value: string) => void] {
  const [value, setValue] = useState(() => {
    try { return localStorage.getItem(key) ?? fallback } catch { return fallback }
  })
  return [value, (next) => {
    setValue(next)
    try { localStorage.setItem(key, next) } catch { /* kept for this window only */ }
  }]
}

const rem = () => Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
const large = (text: string) => text.length * 3 > LARGE_BYTES && new TextEncoder().encode(text).length > LARGE_BYTES

export function Segment<V extends string>({ label, value, options, onChange }: { label: string; value: V; options: readonly { id: V; name: string; disabled?: boolean; why?: string }[]; onChange: (id: V) => void }) {
  return (
    <div className="hview-segment" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.id} type="button" aria-pressed={value === option.id} disabled={option.disabled} title={option.why} onClick={() => onChange(option.id)}>{option.name}</button>
      ))}
    </div>
  )
}

export function HistoryView(props: HistoryViewProps) {
  const { heading, subject, onClose } = props
  return (
    <Dialog open title={heading} onClose={onClose} size="full" presentation="full" closeWithBack={false}>
      <p className="hview-subject">{subject}</p>
      <Window {...props} />
    </Dialog>
  )
}

function Window({ entries, listStart, listEnd, selected, filling = false, onSelect, bases, base, onBase, before, after, status, render, actions, banner, meta, isNow, isRecord, startAtText, firstNote, preview, swapped, extra }: HistoryViewProps) {
  const { t } = useI18n()
  const root = useRef<HTMLDivElement>(null)
  // The text's pane can appear after the window (the narrow flow, and the first measure of a dialog not yet open), so its
  // measure follows the element and not the first render.
  const [mainElement, setMainElement] = useState<HTMLElement | null>(null)
  const main = useMemo(() => ({ current: mainElement }), [mainElement])
  const scroll = useRef<HTMLDivElement>(null)
  const listElement = useRef<HTMLElement>(null)
  // Until measured (and where nothing measures) the list stands beside the text.
  const width = useElementWidth(root, Number.POSITIVE_INFINITY)
  const room = useElementWidth(main)
  const narrow = width < LIST_BESIDE_REM * rem()
  const [step, setStep] = useState<'list' | 'text'>(startAtText ? 'text' : 'list')
  const [list, setList] = useKept(HISTORY_LIST_KEY, 'shown')
  const [columns, setColumns] = useKept(HISTORY_COLUMNS_KEY, 'one')
  const [view, setView] = useState<'changes' | 'full'>('changes')
  const [form, setForm] = useState<'rendered' | 'source' | null>(null)
  const [at, setAt] = useState(0)
  const [shownFor, setShownFor] = useState(selected)
  const previewing = preview !== undefined
  // The place among the changes belongs to one comparison: another base, and the choice of a restore, start at none.
  const comparisonOf = `${base ?? ''} ${String(previewing)}`
  const [shownOf, setShownOf] = useState(comparisonOf)
  if (shownOf !== comparisonOf) {
    setShownOf(comparisonOf)
    setAt(0)
  }
  if (shownFor !== selected) {
    setShownFor(selected)
    setView('changes')
    setAt(0)
  }

  const big = !!after && (large(after.content) || (!!before && large(before.content)))
  const shownForm = form ?? (big ? 'source' : 'rendered')
  const full = !previewing && (view === 'full' || before === null)
  const roomy = !narrow && room >= COLUMNS_REM * rem()
  const sideBySide = roomy && columns === 'two' && !full
  const older = before?.content
  const newer = after?.content
  const comparing = !full && older !== undefined && newer !== undefined
  const comparison = useMemo(() => (comparing && shownForm === 'rendered' ? compareTexts(older, newer) : null), [comparing, shownForm, older, newer])
  const sources = useMemo(() => (comparing && shownForm === 'source' ? compareSources(older, newer) : null), [comparing, shownForm, older, newer])
  const retitled = !!before && !!after && before.title !== after.title

  const showList = !previewing && (narrow ? step === 'list' : list === 'shown')
  const showText = previewing || !narrow || step === 'text'

  const stops = () => [...(scroll.current?.querySelectorAll<HTMLElement>('[data-change]') ?? [])]
  const [total, setTotal] = useState(0)
  useEffect(() => { setTotal(stops().length) }, [comparison, sources, sideBySide, showText, before?.title, after?.title])
  const go = (to: number) => {
    const found = stops()[to - 1]
    if (!found) return
    // The focus stays on the button, to be pressed again; the status line says where one is and the part is marked.
    setAt(to)
  }
  useEffect(() => { stops().forEach((stop, index) => stop.toggleAttribute('data-current', index === at - 1)) }, [sideBySide, at, comparison, sources])
  // The change being read stays on screen when the columns change under it (a narrower window, the list shown again).
  // Not when the text itself is drawn again: what is under the pointer stays there.
  useEffect(() => { if (at > 0) stops()[at - 1]?.scrollIntoView?.({ block: 'center' }) }, [sideBySide, at])
  // The choice of a restore is announced by its heading, and leaving it returns to the button that opened it.
  const choiceHeading = useRef<HTMLHeadingElement>(null)
  const actionsRef = useRef<HTMLSpanElement>(null)
  const wasPreviewing = useRef(false)
  useEffect(() => {
    if (previewing) choiceHeading.current?.focus()
    else if (wasPreviewing.current) actionsRef.current?.querySelector('button')?.focus()
    wasPreviewing.current = previewing
  }, [previewing])
  // The chosen line of a long list is in view (a link names an old one). Only the list moves, and once for each choice.
  const inView = useRef<string | null>(null)
  useEffect(() => {
    const nav = listElement.current
    const row = nav?.querySelector('.hview-entry[aria-current="true"]')
    if (!nav || !row || inView.current === selected) return
    if (!filling) inView.current = selected
    const [box, line] = [nav.getBoundingClientRect(), row.getBoundingClientRect()]
    if (line.top < box.top || line.bottom > box.bottom) nav.scrollTop += line.top - box.top - (box.height - line.height) / 2
  })
  // Back from the text to the list of a narrow window: at the version that was being read, not at the top (PFI-348).
  const backToList = useRef(false)
  useEffect(() => {
    if (step !== 'list' || !backToList.current) return
    backToList.current = false
    const row = root.current?.querySelector<HTMLElement>('.hview-entry[aria-current="true"]')
    row?.scrollIntoView?.({ block: 'center' })
    row?.focus({ preventScroll: true })
  }, [step])

  const chosen = swapped ? before ?? undefined : after
  const name = chosen?.name ?? ''
  const changes = comparison ? countChanges(comparison.rows) : null
  if (changes && retitled) changes.mod += 1
  const counted = (changes ? changes.add + changes.del + changes.mod : total) + (extra?.changes ?? 0)

  const formChoice = <Segment label={t('history.form')} value={shownForm} onChange={(next) => { setForm(next); setAt(0) }} options={[{ id: 'rendered', name: t('history.rendered') }, { id: 'source', name: t('history.source') }]} />

  return (
    <div ref={root} className={`hview${narrow ? ' is-narrow' : ''}`}>
      {showList ? (
        <nav ref={listElement} className="hview-list" aria-label={t('history.list')}>
          {listStart}
          <ul>
            {entries?.map((entry) => (
              <VersionRow key={entry.id} entry={entry} selected={entry.id === selected} base={!full && entry.id === base} onSelect={(id) => { onSelect(id); setStep('text') }} />
            ))}
          </ul>
          {entries === undefined && !listEnd ? <p className="hint" role="status">{t('loading')}</p> : null}
          {listEnd}
        </nav>
      ) : null}
      {showText ? (
        <section ref={setMainElement} className="hview-main">
          <div className="hview-bar">
            {preview ? (<>
              <Button variant="ghost" className="hview-return" disabled={preview.busy} onClick={preview.onBack}><span aria-hidden="true">← </span>{t('history.backToCompare')}</Button>
              <span className="hview-spring" />
              {comparing ? formChoice : null}
            </>) : (<>
            {narrow
              ? <Button variant="ghost" onClick={() => { backToList.current = true; setStep('list') }}>{t('history.backToList')}</Button>
              : <Button variant="ghost" aria-expanded={list === 'shown'} onClick={() => setList(list === 'shown' ? 'hidden' : 'shown')}>{t(list === 'shown' ? 'history.hideList' : 'history.showList')}</Button>}
            {swapped && !full ? <><strong className="hview-name">{name}</strong><span aria-hidden="true">→</span></> : null}
            {before !== null && !full ? (
              <label className="hview-base">
                <span>{t('history.compareWith')}</span>
                <select value={base ?? ''} onChange={(event) => onBase(event.target.value)}>
                  {bases.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
                </select>
              </label>
            ) : null}
            {swapped && !full ? null : <>
              {before !== null && !full ? <span aria-hidden="true">→</span> : null}
              <strong className="hview-name">{name}</strong>
            </>}
            <span className="hview-spring" />
            {before !== null ? <Segment label={t('history.view')} value={view} onChange={setView} options={[{ id: 'changes', name: t('history.changes') }, { id: 'full', name: t(isRecord ? 'history.fullRecord' : 'history.full') }]} /> : null}
            <span ref={actionsRef} className="hview-actions">{actions}</span>
            </>)}
          </div>
          {comparing && !preview ? (
            <div className="hview-bar hview-bar-changes">
              {changes ? (
                <span>
                  <strong>{t('history.count', { n: String(counted) })}</strong>
                  {([['add', 'history.countAdded'], ['del', 'history.countRemoved'], ['mod', 'history.countChanged']] as const).filter(([kind]) => changes[kind] > 0).map(([kind, key]) => <span key={kind}> · {t(key, { n: String(changes[kind]) })}</span>)}
                </span>
              ) : null}
              <span className="hview-spring" />
              {total > 0 ? (
                <span className="hview-steps">
                  <span aria-hidden="true">{t('history.position', { at: at === 0 ? '–' : String(at), of: String(total) })}</span>
                  <Button variant="ghost" aria-label={t('history.previous')} aria-disabled={at <= 1} onClick={() => go(at - 1)}>↑</Button>
                  <Button variant="ghost" aria-label={t('history.next')} aria-disabled={at >= total} onClick={() => go(at + 1)}>↓</Button>
                </span>
              ) : null}
              {narrow ? null : (
                <Segment
                  label={t('history.columns')}
                  value={sideBySide ? 'two' : 'one'}
                  onChange={(next) => setColumns(next)}
                  options={[{ id: 'one', name: t('history.oneColumn') }, { id: 'two', name: t('history.sideBySide'), disabled: !roomy, why: roomy ? undefined : t('history.tooNarrow') }]}
                />
              )}
              {formChoice}
              {!narrow && !roomy && columns === 'two' ? <p className="hview-note" role="status">{t('history.tooNarrow')}</p> : null}
            </div>
          ) : null}
          <p className="visually-hidden" role="status">{comparison ? t('history.announce', { name, n: String(counted) }) : name}{at > 0 ? ` · ${t('history.at', { at: String(at), of: String(total) })}` : ''}</p>
          <div ref={scroll} className={`hview-text${sideBySide ? ' is-two' : ''}${shownForm === 'source' && !full ? ' is-source' : ''}`}>
            {banner}
            {preview ? <><h3 ref={choiceHeading} tabIndex={-1} className="hview-preview-heading">{preview.heading}</h3><p className="hint">{preview.note(changes ? counted : null)}</p></> : null}
            {status === 'loading' ? <p className="hint" role="status">{t('loading')}</p> : null}
            {status === 'missing' ? <p className="hview-note" role="status">{t('history.missing')}</p> : null}
            {typeof status === 'object' ? status.error : null}
            {!status && chosen && after ? (
              full ? (
                <>
                  {before === null ? <div className="hview-note">{firstNote ?? t('history.first')}</div> : null}
                  {isNow ? null : <p className="hview-note">{t(isRecord ? 'history.pastRecord' : 'history.past')}</p>}
                  {meta}
                  <h3 className="hview-title">{chosen.title}</h3>
                  {render(chosen.content, undefined, 'full')}
                </>
              ) : (
                <>
                  {big && shownForm === 'source' ? <p className="hview-note">{t('history.large')} <button type="button" className="hview-link" onClick={() => setForm('rendered')}>{t('history.renderAnyway')}</button></p> : null}
                  {(comparison && !comparison.complete) || (sources && !sources.complete) ? <p className="hview-note">{t('history.tooDifferent')}</p> : null}
                  {sideBySide ? <div className="hview-pair hview-heads"><strong>{t('history.before', { name: before!.name })}</strong><strong>{t('history.after', { name: after.name })}</strong></div> : null}
                  {extra?.node}
                  <Title before={before!} after={after} />
                  {comparison ? <Rendered comparison={comparison} retitled={retitled} elsewhere={extra !== undefined && (extra.changes > 0 || previewing)} sideBySide={sideBySide} render={render} onSource={() => setForm('source')} /> : null}
                  {sources ? <SourceView key={`${selected} ${base}`} comparison={sources} sideBySide={sideBySide} /> : null}
                </>
              )
            ) : null}
          </div>
          {preview ? <div className="hview-footer">{preview.footer}</div> : null}
        </section>
      ) : null}
    </div>
  )
}

/** The title is compared with the text: a change of it alone is a change. */
function Title({ before, after }: { before: HistoryText; after: HistoryText }) {
  const { t } = useI18n()
  if (before.title === after.title) return <h3 className="hview-title">{after.title}</h3>
  return (
    <ChangeMark kind="mod">
      <p>
        {t('history.title')}: {wordDiff(before.title, after.title).pieces.map((piece, index) => {
          if (piece.type === 'add') return <ins key={index}>{piece.text}</ins>
          if (piece.type === 'del') return <del key={index}>{piece.text}</del>
          return piece.text
        })}
      </p>
    </ChangeMark>
  )
}

/** `elsewhere`: something besides the text is told or chosen above, so an unchanged text is not said to be "the same". */
function Rendered({ comparison, retitled, elsewhere, sideBySide, render, onSource }: { comparison: Comparison; retitled: boolean; elsewhere: boolean; sideBySide: boolean; render: RenderMarkdown; onSource: () => void }) {
  const { t } = useI18n()
  const same = !retitled && !elsewhere && comparison.rows.every((row) => row.type === 'same')
  return (
    <>
      {same ? (
        <p className="hview-note">
          {t('history.same')}{comparison.onlySpacing ? ` ${t('history.sameSpacing')}` : ''} <button type="button" className="hview-link" onClick={onSource}>{t('history.showSource')}</button>
        </p>
      ) : null}
      <DiffView comparison={comparison} sideBySide={sideBySide} render={render} />
    </>
  )
}
