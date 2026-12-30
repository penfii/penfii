import { useState, type ReactNode } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import type { Line, SourceComparison } from './diff/source'

/** How many unchanged lines stay around a change before the rest is folded. */
const AROUND = 3

function text(line: Line): ReactNode {
  if (!line.pieces) return line.text
  return line.pieces.map((piece, index) => {
    if (piece.type === 'add') return <ins key={index}>{piece.text}</ins>
    if (piece.type === 'del') return <del key={index}>{piece.text}</del>
    return piece.text
  })
}

const SIGN = { same: ' ', add: '+', del: '−' } as const

function LineRow({ line, numbers, counted }: { line: Line; numbers?: boolean; counted?: boolean }) {
  const { t } = useI18n()
  return (
    <div className={`hview-line hview-line-${line.type}`} {...(counted ? { 'data-change': '', tabIndex: -1 } : {})}>
      {numbers ? <><span className="hview-no" aria-hidden="true">{line.oldNo}</span><span className="hview-no" aria-hidden="true">{line.newNo}</span></> : null}
      <span className="hview-sign" aria-hidden="true">{SIGN[line.type]}</span>
      {line.type === 'same' ? null : <span className="visually-hidden">{t(line.type === 'add' ? 'history.added' : 'history.removed')}</span>}
      <code>{text(line)}</code>
    </div>
  )
}

/** The lines of a code block or of raw HTML, compared as they are: nothing is coloured in and nothing runs. */
export function SourceLines({ lines }: { lines: readonly Line[] }) {
  return <div className="hview-lines">{lines.map((line, index) => <LineRow key={index} line={line} />)}</div>
}

const startsChange = (lines: readonly Line[], index: number) => lines[index]!.type !== 'same' && (index === 0 || lines[index - 1]!.type === 'same')

type Item = { at: number } | { fold: number[] }

function folded(lines: readonly Line[]): Item[] {
  const near = new Set<number>()
  lines.forEach((line, index) => {
    if (line.type !== 'same') for (let i = index - AROUND; i <= index + AROUND; i++) near.add(i)
  })
  const items: Item[] = []
  for (let i = 0; i < lines.length; i++) {
    const last = items.at(-1)
    if (near.has(i)) items.push({ at: i })
    else if (last && 'fold' in last) last.fold.push(i)
    else items.push({ fold: [i] })
  }
  return items
}

/** Two sources as numbered lines; side by side a removed line stands beside the line that took its place. */
export function SourceView({ comparison, sideBySide }: { comparison: SourceComparison; sideBySide: boolean }) {
  const { t } = useI18n()
  const { lines } = comparison
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set())
  const shown = folded(lines).flatMap((item): Item[] => ('fold' in item && open.has(item.fold[0]!) ? item.fold.map((at) => ({ at })) : [item]))
  const unfold = (fold: number[]) => (
    <button key={`fold-${fold[0]}`} type="button" className="hview-fold" onClick={() => setOpen(new Set([...open, fold[0]!]))}>
      {t('history.unfoldLines', { n: String(fold.length) })}
    </button>
  )
  if (!sideBySide) {
    return <div className="hview-lines hview-source">{shown.map((item) => ('fold' in item ? unfold(item.fold) : <LineRow key={item.at} line={lines[item.at]!} numbers counted={startsChange(lines, item.at)} />))}</div>
  }
  const out: ReactNode[] = []
  for (let i = 0; i < shown.length; i++) {
    const item = shown[i]!
    if ('fold' in item) { out.push(unfold(item.fold)); continue }
    const line = lines[item.at]!
    if (line.type === 'same') {
      out.push(<div key={item.at} className="hview-pair"><div aria-hidden="true"><LineRow line={{ ...line, newNo: undefined }} numbers /></div><LineRow line={{ ...line, oldNo: undefined }} numbers /></div>)
      continue
    }
    // A run of removed lines and the run of added ones that follows it, paired from the top.
    const run: number[] = []
    while (i < shown.length && 'at' in shown[i]! && lines[(shown[i] as { at: number }).at]!.type !== 'same') run.push((shown[i++] as { at: number }).at)
    i--
    const gone = run.filter((at) => lines[at]!.type === 'del')
    const came = run.filter((at) => lines[at]!.type === 'add')
    for (let n = 0; n < Math.max(gone.length, came.length); n++) {
      out.push(
        <div key={run[0]! + n / 100000} className="hview-pair">
          {gone[n] === undefined ? <div className="hview-empty" aria-hidden="true" /> : <LineRow line={lines[gone[n]!]!} numbers counted={n === 0} />}
          {came[n] === undefined ? <div className="hview-empty" aria-hidden="true" /> : <LineRow line={lines[came[n]!]!} numbers counted={n === 0 && gone.length === 0} />}
        </div>,
      )
    }
  }
  return <div className="hview-lines hview-source">{out}</div>
}
