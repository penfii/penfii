import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import { REFERENCE_MARK } from './referenceTarget'
import { fileContentUrl, type FileResolution, type ParsedRef, type RefResolution } from './reference'
import { DownloadLink } from '../modules/files/DownloadLink'
import { openMediaViewer } from '../modules/files/mediaViewer'

export type ReferenceHost = {
  resolveRef: (ref: ParsedRef) => RefResolution
  resolveFile: (id: string, label: string, image: boolean) => FileResolution
  /**
   * Called on a plain click of a resolved chip; returns true when the host handled it (the default action is then skipped).
   * `event` is null when a click made before the chip was resolved is carried out once it is (PFI-141): there is no click
   * to cancel, and the host moves by itself.
   */
  open: (ref: ParsedRef, href: string | undefined, event: MouseEvent<HTMLAnchorElement> | null) => boolean
  /** Where the reader is now (path and query), so a click kept for later is dropped when the reader has gone elsewhere. */
  place?: () => string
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

const isPlainClick = (event: MouseEvent) => !(event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)

/**
 * A Ticket or Doc chip. It is one link from the first moment, while the title is still being read, so the focus, a click
 * and Enter are taken (PFI-141). A click before the title is in is kept and carried out once, when the chip is resolved;
 * it is dropped when the reader has meanwhile gone elsewhere (another page, another chip's panel), pressed Escape, or
 * when the target turns out to be unavailable. Nothing is said or drawn for the wait: the chip keeps its placeholder look
 * and is `aria-busy`.
 */
function ObjectChip({ reference, host }: { reference: ParsedRef; host: ReferenceHost }) {
  const { t } = useI18n()
  const shown = host.resolveRef(reference)
  const [pending, setPending] = useState<string | null>(null)
  const open = useRef(host.open)
  open.current = host.open
  const here = host.place
  const kept = useRef<string | null>(null)
  kept.current = pending
  const ok = shown.state === 'ok' ? shown : null
  const loading = shown.state === 'loading'
  const gone = shown.state === 'restricted' || shown.state === 'missing'
  // The kept click: carried out when the chip is resolved, once, and only where it was made.
  useEffect(() => {
    if (kept.current === null || loading) return
    const at = kept.current
    setPending(null)
    if (ok && (here?.() ?? '') === at) open.current(reference, ok.href, null)
  }, [loading, ok, gone, here, reference])
  useEffect(() => {
    if (pending === null) return
    const onKey = (event: globalThis.KeyboardEvent) => { if (event.key === 'Escape') setPending(null) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [pending])
  if (gone) return <Neutral reference={reference} state={shown.state as 'restricted' | 'missing'} />
  const className = `link-chip link-chip-${reference.kind}${ok?.trashed ? ' is-trashed' : ''}`
  if (!ok) {
    const keep = () => setPending(here?.() ?? '')
    return (
      <a
        {...attrs(reference)}
        data-ref-state="loading"
        data-ref-pending={pending !== null ? 'true' : undefined}
        role="link"
        tabIndex={0}
        aria-busy="true"
        className={`${className} is-loading`}
        onClick={(event) => { if (isPlainClick(event)) { event.preventDefault(); keep() } }}
        onKeyDown={(event: KeyboardEvent<HTMLAnchorElement>) => { if (event.key === 'Enter' && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); keep() } }}
      >
        <span className="visually-hidden">{t('reference.checking')}</span><span aria-hidden="true">…</span>
      </a>
    )
  }
  const mark = ok.icon ?? REFERENCE_MARK[reference.kind === 'doc' ? 'DOC' : 'TICKET']
  // A page in the trash is not named: its chip says what it is, and still opens it (read-only).
  const label = ok.trashed ? t('link.trashed') : ok.label
  const body = <><span aria-hidden="true" className="link-chip-mark">{mark}</span> <span className="link-chip-label">{label}</span></>
  if (!ok.href) return <span {...attrs(reference)} data-ref-state="ok" className={className} title={label}>{body}</span>
  return (
    <a
      {...attrs(reference)}
      data-ref-state="ok"
      href={ok.href}
      title={label}
      className={className}
      onClick={(event) => {
        if (!isPlainClick(event)) return
        if (host.open(reference, ok.href, event)) event.preventDefault()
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
  if (reference.kind === 'user') {
    const shown = host.resolveRef(reference)
    if (shown.state !== 'ok') return <Neutral reference={reference} state={shown.state} />
    return <span {...attrs(reference)} data-ref-state="ok" className="mention" data-mention-user={reference.id}>@{shown.label}</span>
  }
  return <ObjectChip reference={reference} host={host} />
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
  if (shown.kind === 'pdf') {
    // A plain click opens the viewer in the page; a new-tab click, a context menu and the download beside it are the browser's.
    return (
      <>
        <a
          {...common}
          href={shown.url}
          target="_blank"
          rel="noreferrer noopener"
          className="md-file"
          aria-haspopup="dialog"
          onClick={(event) => {
            if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
            event.preventDefault()
            openMediaViewer([{ kind: 'pdf', src: shown.url, name: shown.name }])
          }}
        >
          {label || shown.name}
        </a>
        <DownloadLink href={shown.url} name={shown.name} />
      </>
    )
  }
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
