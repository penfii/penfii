import type { MouseEvent, ReactNode } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import { REFERENCE_MARK } from './referenceTarget'
import { fileContentUrl, type FileResolution, type ParsedRef, type RefResolution } from './reference'

export type ReferenceHost = {
  resolveRef: (ref: ParsedRef) => RefResolution
  resolveFile: (id: string, label: string, image: boolean) => FileResolution
  /** Called on a plain click of a resolved chip; returns true when the host handled it (the default action is then skipped). */
  open: (ref: ParsedRef, href: string | undefined, event: MouseEvent<HTMLAnchorElement>) => boolean
}

function attrs(ref: ParsedRef) {
  return { 'data-ref-kind': ref.kind, 'data-ref-id': ref.id }
}

/** A neutral chip: no title, key, kind or address of the target. */
function Neutral({ reference, state }: { reference: ParsedRef; state: 'restricted' | 'missing' | 'loading' }) {
  const { t } = useI18n()
  if (state === 'loading') {
    return <span {...attrs(reference)} data-ref-state="loading" className="link-chip is-loading" aria-busy="true"><span className="visually-hidden">{t('reference.checking')}</span><span aria-hidden="true">…</span></span>
  }
  return (
    <span {...attrs(reference)} data-ref-state={state} className={`link-chip ${state === 'restricted' ? 'is-restricted' : 'is-unavailable'}`}>
      {state === 'restricted' ? t('markdown.restricted') : t('reference.unavailable')}
    </span>
  )
}

function ObjectChip({ reference, shown, host }: { reference: ParsedRef; shown: Extract<RefResolution, { state: 'ok' }>; host: ReferenceHost }) {
  const mark = shown.icon ?? REFERENCE_MARK[reference.kind === 'doc' ? 'DOC' : 'TICKET']
  const body = <><span aria-hidden="true" className="link-chip-mark">{mark}</span> <span className="link-chip-label">{shown.label}</span></>
  const className = `link-chip link-chip-${reference.kind}`
  if (!shown.href) return <span {...attrs(reference)} data-ref-state="ok" className={className} title={shown.label}>{body}</span>
  return (
    <a
      {...attrs(reference)}
      data-ref-state="ok"
      href={shown.href}
      title={shown.label}
      className={className}
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        if (host.open(reference, shown.href, event)) event.preventDefault()
      }}
    >
      {body}
    </a>
  )
}

/** A `penfii:` link (CONTRACT 2.2). The stored label is ignored except for a file, whose label is its name as the author typed it. */
export function renderReference(reference: ParsedRef, label: ReactNode, host: ReferenceHost): ReactNode {
  if (reference.kind === 'restricted') return <Neutral reference={reference} state="restricted" />
  if (reference.kind === 'file') return <FileView reference={reference} label={label} image={false} host={host} />
  const shown = host.resolveRef(reference)
  if (shown.state !== 'ok') return <Neutral reference={reference} state={shown.state} />
  if (reference.kind === 'user') {
    return <span {...attrs(reference)} data-ref-state="ok" className="mention" data-mention-user={reference.id}>@{shown.label}</span>
  }
  return <ObjectChip reference={reference} shown={shown} host={host} />
}

function FileView({ reference, label, image, host }: { reference: ParsedRef; label: ReactNode; image: boolean; host: ReferenceHost }) {
  const text = typeof label === 'string' ? label : ''
  const shown = host.resolveFile(reference.id, text, image)
  if (shown.state !== 'ok') return <Neutral reference={reference} state={shown.state} />
  const common = { ...attrs(reference), 'data-ref-state': 'ok', 'data-file-id': reference.id }
  if (image && shown.kind === 'image') return <img {...common} src={shown.url} alt={text || shown.name} loading="lazy" decoding="async" />
  if (shown.kind === 'video') return <video {...common} src={shown.url} controls preload="none" aria-label={text || shown.name} />
  if (shown.kind === 'audio') return <audio {...common} src={shown.url} controls preload="none" aria-label={text || shown.name} />
  if (shown.kind === 'image') return <a {...common} href={shown.url} target="_blank" rel="noreferrer noopener" className="md-file"><img src={shown.url} alt={text || shown.name} loading="lazy" decoding="async" /></a>
  return <a {...common} href={shown.url} target="_blank" rel="noreferrer noopener" className="md-file">{label || shown.name}</a>
}

/** An image whose destination is a file (or a hidden reference): shown through the same resolution as a file link. */
export function renderImage(reference: ParsedRef, alt: string, host: ReferenceHost): ReactNode {
  if (reference.kind === 'restricted') return <Neutral reference={reference} state="restricted" />
  return <FileView reference={reference} label={alt} image host={host} />
}

/** The default resolution of a file the host did not describe: the file's own content address, by how it was written. */
export function defaultFile(id: string, label: string, image: boolean): FileResolution {
  return { state: 'ok', kind: image ? 'image' : 'file', name: label, url: fileContentUrl(id) }
}
