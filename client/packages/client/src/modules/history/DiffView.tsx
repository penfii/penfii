import { useState, type ReactNode } from 'react'
import type { PluggableList } from 'unified'
import { useClipboardCopy } from '../../ui/clipboard'
import { useI18n } from '../../i18n/I18nProvider'
import type { Block } from './diff/blocks'
import { formChanges, linkChanges, type Comparison, type FormChange, type Row } from './diff/compare'
import { rehypeMarkCells, rehypeMarkWords, type MarkSide } from './diff/mark'
import { copyable } from './diff/normalize'
import { compareSources } from './diff/source'
import { rewritten, wordDiff } from './diff/words'
import { ChangeMark, type ChangeKind } from './ChangeMark'
import { SourceLines } from './SourceView'

/** Draws Markdown the way the domain draws its bodies; `key` keeps the heading ids of the parts apart. */
export type RenderMarkdown = (source: string, plugins: PluggableList | undefined, key: string) => ReactNode

/** Kinds that need the whole width: side by side they stay one column. */
const wide = (block: Block) => block.kind === 'table' || block.kind === 'code' || block.kind === 'mermaid' || block.kind === 'html' || hasPicture(block)
const hasPicture = (block: Block) => /!\[|penfii:file\//.test(block.source)
const byLines = (block: Block) => block.kind === 'code' || block.kind === 'mermaid' || block.kind === 'html'

type Draw = { render: RenderMarkdown }

function Part({ block, at, render, plugins }: Draw & { block: Block; at: string; plugins?: PluggableList }) {
  return <div className="hview-part" style={block.depth ? { marginInlineStart: `${block.depth * 1.5}rem` } : undefined}>{render(block.source, plugins, at)}</div>
}

const words = (other: Block, side: MarkSide): PluggableList => [[rehypeMarkWords, { other: other.text, side }]]
const cells = (other: Block, side: MarkSide): PluggableList => [[rehypeMarkCells, { cells: other.cells!, side }]]
const sameColumns = (a: Block, b: Block) => a.cells?.[0]?.length === b.cells?.[0]?.length

/** The marks of one side of a changed part, or of both in one. */
function marksFor(before: Block, after: Block, side: MarkSide): PluggableList | undefined {
  const other = side === 'old' ? after : before
  if (before.kind === 'table') return sameColumns(before, after) ? cells(other, side) : undefined
  return before.text === after.text ? undefined : words(other, side)
}

const internal = (url: string | undefined) => url?.startsWith('penfii:') === true

/** The reference as the passage wrote it, so that it is drawn as the page draws it: an address is never shown. */
function writtenAs(url: string, source: string) {
  const end = source.indexOf(`](${url})`)
  const start = end < 0 ? -1 : source.lastIndexOf('[', end)
  return start < 0 ? `[#](${url})` : source.slice(start, end + url.length + 3)
}

function Reference({ url, block, at, render }: Draw & { url?: string; block: Block; at: string }) {
  const { t } = useI18n()
  if (url === undefined) return t('history.linkNone')
  if (url.startsWith('penfii:restricted/')) return t('history.hiddenReference')
  return internal(url) ? <span className="hview-ref">{render(writtenAs(url, block.source), undefined, at)}</span> : url
}

/** What a change of form, a link or a picture needs said in words under it. */
function Notes({ before, after, at, render }: Draw & { before: Block; after: Block; at: string }) {
  const { t } = useI18n()
  const form = (change: FormChange) => {
    if (change.type === 'level') return t('history.form.level', { from: String(change.from), to: String(change.to) })
    if (change.type === 'list') return t(change.to === 'number' ? 'history.form.number' : 'history.form.bullet')
    if (change.type === 'task') return t(change.done ? 'history.done' : 'history.undone')
    return t(change.type === 'indent' ? 'history.form.indent' : 'history.form.other')
  }
  const links = hasPicture(after) ? [] : linkChanges(before, after)
  const notes: ReactNode[] = [
    ...formChanges(before, after).map(form),
    ...links.map(({ from, to }, index) => (internal(from) || internal(to)
      ? (
          <>
            {t('history.reference')}: <Reference url={from} block={before} at={`${at}-from-${index}`} render={render} />
            {' → '}<Reference url={to} block={after} at={`${at}-to-${index}`} render={render} />
          </>
        )
      : t('history.link', { from: from ?? t('history.linkNone'), to: to ?? t('history.linkNone') }))),
  ]
  return notes.length === 0 ? null : <ul className="hview-notes">{notes.map((note, index) => <li key={index}>{note}</li>)}</ul>
}

function CopyRemoved({ block }: { block: Block }) {
  const { t } = useI18n()
  const { copy, fallback } = useClipboardCopy()
  const [copied, setCopied] = useState(false)
  return (
    <>
      <button type="button" className="hview-link hview-copy" onClick={() => void copy(copyable(block.source, t('history.hiddenReference'))).then(setCopied)}>
        <span role="status">{t(copied ? 'history.copied' : 'history.copyRemoved')}</span>
      </button>
      {fallback}
    </>
  )
}

/** A part drawn once more on request: a diagram is compared as its source and drawn when asked. */
function Diagram({ block, at, render }: Draw & { block: Block; at: string }) {
  const { t } = useI18n()
  const [drawn, setDrawn] = useState(false)
  if (drawn) return <Part block={block} at={at} render={render} />
  return <button type="button" className="hview-link" onClick={() => setDrawn(true)}>{t('history.drawDiagram')}</button>
}

function Added({ block, at, render, moved }: Draw & { block: Block; at: string; moved?: boolean }) {
  const { t } = useI18n()
  return (
    <ChangeMark kind="add">
      <Part block={block} at={at} render={render} />
      {moved ? <p className="hview-notes">{t('history.movedTo')}</p> : null}
    </ChangeMark>
  )
}

function Removed({ block, at, render, moved }: Draw & { block: Block; at: string; moved?: boolean }) {
  const { t } = useI18n()
  return (
    <ChangeMark kind="del" action={<CopyRemoved block={block} />}>
      <Part block={block} at={at} render={render} />
      {moved ? <p className="hview-notes">{t('history.movedFrom')}</p> : null}
    </ChangeMark>
  )
}

/** One changed part in one column. */
function Changed({ before, after, at, render }: Draw & { before: Block; after: Block; at: string }) {
  const { t } = useI18n()
  if (byLines(after)) {
    return (
      <ChangeMark kind="mod">
        <SourceLines lines={compareSources(before.text, after.text).lines} />
        {after.kind === 'mermaid' ? <Diagram block={after} at={`${at}-new`} render={render} /> : null}
        <Notes before={before} after={after} at={at} render={render} />
      </ChangeMark>
    )
  }
  const pictures = (hasPicture(before) || hasPicture(after)) && before.links.join('\n') !== after.links.join('\n')
  const columns = before.kind === 'table' && !sameColumns(before, after)
  const over = before.kind !== 'table' && before.text !== after.text && rewritten(before.text, wordDiff(before.text, after.text).pieces)
  if (pictures || columns || over) {
    return (
      <ChangeMark kind="mod">
        <div className="hview-stack hview-stack-del">
          {pictures ? <p className="hview-caption">{t('history.picturesBefore')}</p> : null}
          <Part block={before} at={`${at}-old`} render={render} plugins={pictures || columns ? undefined : marksFor(before, after, 'old')} />
        </div>
        <div className="hview-stack hview-stack-add">
          {pictures ? <p className="hview-caption">{t('history.picturesAfter')}</p> : null}
          <Part block={after} at={`${at}-new`} render={render} plugins={pictures || columns ? undefined : marksFor(before, after, 'new')} />
        </div>
        <Notes before={before} after={after} at={at} render={render} />
      </ChangeMark>
    )
  }
  return (
    <ChangeMark kind="mod">
      <Part block={after} at={`${at}-new`} render={render} plugins={marksFor(before, after, 'both')} />
      <Notes before={before} after={after} at={at} render={render} />
    </ChangeMark>
  )
}

function OneColumn({ row, at, render }: Draw & { row: Row; at: string }) {
  if (row.type === 'same') return <div className="hview-row"><Part block={row.after} at={at} render={render} /></div>
  if (row.type === 'added') return <Added block={row.after} at={at} render={render} moved={row.moved} />
  if (row.type === 'removed') return <Removed block={row.before} at={at} render={render} moved={row.moved} />
  return <Changed before={row.before} after={row.after} at={at} render={render} />
}

/** The older on the left, the newer on the right, read in that order line by line. */
function TwoColumns({ row, at, render }: Draw & { row: Row; at: string }) {
  if (row.type === 'same') {
    return (
      <div className="hview-pair">
        {/* The same text on the left is for the eye only: it is read, and can be focused, once. */}
        <div aria-hidden="true" inert><Part block={row.before} at={`${at}-old`} render={render} /></div>
        <div><Part block={row.after} at={at} render={render} /></div>
      </div>
    )
  }
  if (row.type === 'added') return <div className="hview-pair"><div className="hview-empty" aria-hidden="true" /><Added block={row.after} at={at} render={render} moved={row.moved} /></div>
  if (row.type === 'removed') return <div className="hview-pair"><Removed block={row.before} at={at} render={render} moved={row.moved} /><div className="hview-empty" aria-hidden="true" /></div>
  if (wide(row.before) || wide(row.after)) return <Changed before={row.before} after={row.after} at={at} render={render} />
  return (
    <div className="hview-pair">
      <ChangeMark kind="mod"><Part block={row.before} at={`${at}-old`} render={render} plugins={marksFor(row.before, row.after, 'old')} /></ChangeMark>
      <ChangeMark kind="mod" counted={false}>
        <Part block={row.after} at={`${at}-new`} render={render} plugins={marksFor(row.before, row.after, 'new')} />
        <Notes before={row.before} after={row.after} at={at} render={render} />
      </ChangeMark>
    </div>
  )
}

type Item = { row: Row; index: number } | { fold: number[] }

/** Three or more unchanged parts in a row are folded, except the heading nearest above the next change. */
export function folded(rows: readonly Row[]): Item[] {
  const items: Item[] = []
  const show = (index: number) => items.push({ row: rows[index]!, index })
  const fold = (indices: number[]) => {
    if (indices.length >= 3) items.push({ fold: indices })
    else indices.forEach(show)
  }
  let start = 0
  while (start < rows.length) {
    if (rows[start]!.type !== 'same') {
      show(start++)
      continue
    }
    let end = start
    while (end < rows.length && rows[end]!.type === 'same') end++
    const run = Array.from({ length: end - start }, (_, i) => start + i)
    const heading = end < rows.length ? run.findLast((i) => (rows[i] as Extract<Row, { type: 'same' }>).after.kind === 'heading') : undefined
    if (heading === undefined) fold(run)
    else {
      fold(run.filter((i) => i < heading))
      show(heading)
      fold(run.filter((i) => i > heading))
    }
    start = end
  }
  return items
}

export function DiffView({ comparison, sideBySide, render }: Draw & { comparison: Comparison; sideBySide: boolean }) {
  const { t } = useI18n()
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set())
  const Draws = sideBySide ? TwoColumns : OneColumn
  const draw = (row: Row, index: number) => <Draws key={index} row={row} at={`part-${index}`} render={render} />
  return (
    <>
      {folded(comparison.rows).map((item) => {
        if ('row' in item) return draw(item.row, item.index)
        const first = item.fold[0]!
        if (open.has(first)) return item.fold.map((index) => draw(comparison.rows[index]!, index))
        return (
          <button key={`fold-${first}`} type="button" className="hview-fold" onClick={() => setOpen(new Set([...open, first]))}>
            {t('history.unfoldParts', { n: String(item.fold.length) })}
          </button>
        )
      })}
    </>
  )
}

export function countChanges(rows: readonly Row[]): Record<ChangeKind, number> {
  const count = (type: Row['type']) => rows.filter((row) => row.type === type).length
  return { add: count('added'), del: count('removed'), mod: count('changed') }
}
