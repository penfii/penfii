import { Suspense, forwardRef, lazy, useEffect, useMemo, useRef, useState } from 'react'
import type { FileObject, TicketAttachment } from '@penfii/contracts'
import { api } from '../../api'
import type { MarkdownViewProps } from '../../markdown/MarkdownView'
import { LazyMarkdownView } from '../../markdown/LazyMarkdownView'
import { useI18n } from '../../i18n/I18nProvider'
import { fileContentUrl, type FileResolution } from '../../markdown/reference'
import { useDirectoryMentionSearch } from '../conversations/useMentionSearch'
import { previewKind } from '../files/kind'
import { putFile } from '../files/upload'
import { CONCURRENT_UPLOADS, uploadQueue } from '../files/useFileUploads'
import { TICKET_MARKDOWN_MAX_BYTES } from './ticketModel'
import { useQuery } from '@tanstack/react-query'
import { queries } from '../../data/queries'
import { objectRows, withWriter } from '../references/mentionRows'
import type { Candidate, FileProvider, MarkdownContext, MarkdownEditorHandle, MarkdownEditorProps } from '../markdown-editor/types'

const MarkdownEditor = lazy(() => import('../markdown-editor/MarkdownEditor').then((module) => ({ default: module.MarkdownEditor })))

type FileView = Pick<TicketAttachment, 'filename' | 'mime' | 'state' | 'byteSize'> & { url: string }

function mediaKind(mime: string | null) {
  const kind = previewKind(mime)
  return kind === 'csv' ? 'file' : kind
}

export function TicketMarkdownView({ source, context = 'conversation', attachments, uploads, rehypeExtra, headingIdPrefix }: Pick<MarkdownViewProps, 'rehypeExtra' | 'headingIdPrefix'> & {
  source: string
  context?: MarkdownContext
  attachments?: TicketAttachment[]
  uploads?: FileObject[]
}) {
  const { t } = useI18n()
  const files = new Map<string, FileView>()
  for (const file of attachments ?? []) files.set(file.fileId, { ...file, url: `/v1/attachments/${file.id}/content` })
  for (const file of uploads ?? []) files.set(file.id, { ...file, url: fileContentUrl(file.id) })
  function resolveFile(id: string): FileResolution {
    const file = files.get(id)
    if (file?.state !== 'AVAILABLE') return { state: 'missing' }
    return { state: 'ok', kind: mediaKind(file.mime), name: file.filename, size: file.byteSize, mime: file.mime ?? undefined, url: file.url }
  }
  return (
    <LazyMarkdownView source={source} context={context} resolveFile={resolveFile} rehypeExtra={rehypeExtra} headingIdPrefix={headingIdPrefix} pending={<p className="hint" role="status">{t('loading')}</p>} />
  )
}

type EditorProps = Omit<MarkdownEditorProps, 'mentions' | 'emoji' | 'templates' | 'renderPreview' | 'maxBytes' | 'submit'> & {
  workspaceId: string
  attachments?: TicketAttachment[]
  uploads?: FileObject[]
}

export const TicketMarkdownEditor = forwardRef<MarkdownEditorHandle, EditorProps>(function TicketMarkdownEditor({
  workspaceId, attachments, uploads, ...editor
}, ref) {
  const { t, locale } = useI18n()
  const people = useDirectoryMentionSearch(workspaceId)
  const me = useQuery(queries.me()).data
  const mentions = useMemo(() => ({
    // As in a Doc or a chat: Tickets and Docs only once something is typed (the server refuses an empty query), and one side
    // failing leaves the other; both failing is the list's error.
    async search(query: string, signal: AbortSignal, kind?: Candidate['kind']): Promise<Candidate[]> {
      const term = query.trim()
      const wantsPeople = !kind || kind === 'USER'
      const wantsObjects = kind !== 'USER' && term !== ''
      const [users, refs] = await Promise.allSettled([
        wantsPeople ? people(query) : Promise.resolve([]),
        wantsObjects ? api.referenceCandidates(workspaceId, { q: term, kinds: kind?.toLowerCase(), limit: kind ? 8 : 3 }, signal) : Promise.resolve(null),
      ])
      signal.throwIfAborted()
      if (users.status === 'rejected' && (refs.status === 'rejected' || !wantsObjects)) throw users.reason
      if (refs.status === 'rejected' && !wantsPeople) throw refs.reason
      const labels = { restricted: t('mention.restricted'), self: t('mention.self'), locale }
      const found = users.status === 'fulfilled'
        ? users.value.map((user): Candidate => ({ kind: 'USER', id: user.id, label: user.name, name: user.name, sublabel: user.detail }))
        : []
      const objects = refs.status === 'fulfilled' ? refs.value : null
      return [
        ...(wantsPeople ? withWriter(found, me, query, labels) : found),
        ...objectRows([...(objects?.tickets ?? []), ...(objects?.docs ?? [])], labels),
      ]
    },
  }), [people, workspaceId, t, locale, me])
  const templates = useMemo(() => ({
    async list(signal: AbortSignal) {
      const list = await api.getDocTemplates(workspaceId)
      signal.throwIfAborted()
      return list.map(({ id, name }) => ({ id, title: name }))
    },
    async load(id: string, signal: AbortSignal) {
      return (await api.getDocTemplate(workspaceId, id, signal)).contentMd
    },
  }), [workspaceId])
  return (
    <Suspense fallback={<p className="hint" role="status">{t('loading')}</p>}>
      <MarkdownEditor
        {...editor}
        ref={ref}
        // The box follows the text up to a cap (markdownEditor.css), so a normal description needs no inner scroll (CC-11).
        // A comment is a short box: the Editor's own default (one line, up to 40% of the window; M47).
        grow={editor.grow ?? (editor.toolbar === 'compact' ? undefined : true)}
        submit="mod-enter"
        maxBytes={TICKET_MARKDOWN_MAX_BYTES}
        mentions={workspaceId ? mentions : undefined}
        // A template is a form to start a Ticket from: the description only, never a comment (area 4 item 3).
        templates={workspaceId && (editor.context === 'ticket-description' || editor.context === 'ticket-create') ? templates : undefined}
        renderPreview={(source, context) => <TicketMarkdownView source={source} context={context} attachments={attachments} uploads={uploads} />}
      />
    </Suspense>
  )
})

/** The editor handles progress, retry and cancellation. The form owns finished files until its write binds them. */
export function useTicketMarkdownUploads(workspaceId: string, bind?: (fileId: string) => Promise<unknown>, sending = false) {
  const queue = useRef(uploadQueue(CONCURRENT_UPLOADS))
  const owned = useRef(new Map<string, FileObject>())
  const [uploads, setUploads] = useState<FileObject[]>([])
  const [blocking, setBlocking] = useState(false)
  const [failed, setFailed] = useState(false)
  const sendingRef = useRef(sending)
  sendingRef.current = sending
  useEffect(() => () => {
    // A form that goes while it is being sent leaves its files: they are part of what is on its way.
    if (!sendingRef.current) for (const id of owned.current.keys()) void api.deleteFile(id).catch(() => undefined)
    owned.current.clear()
  }, [])
  const provider: FileProvider = {
    canAttach: true,
    async upload(file, { signal, onProgress }) {
      await queue.current.take()
      let id: string | undefined
      try {
        signal.throwIfAborted()
        id = (await api.createFile(workspaceId, { filename: file.name || 'file', byteSize: file.size })).id
        signal.throwIfAborted()
        const transfer = putFile(id, file, onProgress)
        signal.addEventListener('abort', transfer.abort, { once: true })
        let stored
        try {
          stored = await transfer.done
        } finally {
          signal.removeEventListener('abort', transfer.abort)
        }
        signal.throwIfAborted()
        if (stored.state !== 'AVAILABLE') throw new Error('File is unavailable')
        if (bind) await bind(id)
        else {
          owned.current.set(id, stored)
          setUploads([...owned.current.values()])
        }
        // The editor inserts a link for a PDF as for any file; it is shown as a PDF when it is read.
        const kind = mediaKind(stored.mime)
        return { id, name: stored.filename, kind: kind === 'pdf' ? 'file' : kind }
      } catch (cause) {
        if (id) void api.deleteFile(id).catch(() => undefined)
        throw cause
      } finally {
        queue.current.free()
      }
    },
  }
  function settle() {
    owned.current.clear()
    setUploads([])
  }
  function discard() {
    for (const id of owned.current.keys()) void api.deleteFile(id).catch(() => undefined)
    settle()
    setBlocking(false)
    setFailed(false)
  }
  return {
    provider, uploads, blocking, failed, settle, discard,
    onUploadsChange: ({ uploading, failed: failures }: { uploading: number; failed: number }) => {
      // The shared editor reports its summary from inside its state updater.
      queueMicrotask(() => { setBlocking(uploading > 0 || failures > 0); setFailed(failures > 0) })
    },
    readyIds: () => [...owned.current.keys()],
  }
}
