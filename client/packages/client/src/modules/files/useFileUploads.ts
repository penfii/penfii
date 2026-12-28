import { onSessionMemoryCleared } from '../../app/sessionMemory'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { queries } from '../../data/queries'
import { putFile, UploadHttpError } from './upload'

/** How many files one form sends at once. Chat, comments and a Document page all use this. */
export const CONCURRENT_UPLOADS = 3

/** At most `limit` transfers run; the rest wait, and a freed slot goes straight to the next waiter. */
export function uploadQueue(limit: number) {
  let running = 0
  const waiting: Array<() => void> = []
  return {
    async take() {
      if (running < limit) {
        running += 1
        return
      }
      await new Promise<void>((resolve) => waiting.push(resolve))
    },
    free() {
      const next = waiting.shift()
      if (next) next()
      else running -= 1
    },
  }
}

/**
 * Why an upload failed: a refusal retrying cannot fix, a file with nothing in it, no room on the server, a store that
 * does not answer, another failure the server answered with, or no answer at all.
 */
export type UploadFailure = 'left' | 'lost' | 'swept' | 'tooLarge' | 'rejected' | 'empty' | 'full' | 'unavailable' | 'server' | 'transfer'

/** The code of an error answer to the upload itself, whose body is the text of the error. */
function codeOf(error: unknown): string {
  if (isApiError(error)) return error.code
  if (!(error instanceof UploadHttpError)) return ''
  try {
    return String((JSON.parse(error.message) as { code?: unknown }).code)
  } catch {
    return ''
  }
}

/** A client error other than a timeout or a rate limit means the same request will be refused again. */
export function failureOf(error: unknown): UploadFailure {
  const status = error instanceof UploadHttpError ? error.status : isApiError(error) ? error.status : 0
  if (status === 413) return 'tooLarge'
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) return 'rejected'
  if (status === 507) return 'full'
  if (status === 503 && codeOf(error) === 'storage_unavailable') return 'unavailable'
  // An answer is not a matter of the person's connection.
  return status === 0 ? 'transfer' : 'server'
}

/** Whether sending the same file again can work: by the person, never by itself. */
export function canRetryUpload(failure: UploadFailure | null): boolean {
  // 'lost' and 'swept': this tab no longer has the file itself.
  return failure !== null && failure !== 'tooLarge' && failure !== 'rejected' && failure !== 'empty' && failure !== 'lost' && failure !== 'swept'
}

export type UploadItem = {
  localId: string
  file: File
  fileId: string | null
  phase: 'uploading' | 'available' | 'failed'
  failure: UploadFailure | null
  /** The server's size limit when the file was turned away for its size. */
  limit: number | null
  progress: number
  filename: string
  byteSize: number
  mime: string
  previewUrl: string | null
  /** Of a file a failed send holds: its deletion is asked of the server, or it could not be done. */
  removal?: 'asking' | 'failed'
}

/**
 * The uploads of each composer that can be left and come back to (a conversation, a thread, a new direct message), by
 * its place. They live here and only here: the composer shows what the store holds and writes nothing back as it
 * closes, so what was sent cannot reappear. In memory only, and dropped when the session ends.
 */
const places = new Map<string, UploadItem[]>()
const shown = new Map<string, number>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const NONE: UploadItem[] = []

/** The transfers under way, by item: kept beside the store because a place can be renamed while one runs. */
type Run = { cancelled: boolean; abort?: () => void }
const runs = new Map<string, Run>()

function cancelRun(localId: string): void {
  const run = runs.get(localId)
  if (!run) return
  run.cancelled = true
  runs.delete(localId)
  run.abort?.()
}

function write(place: string, change: (items: UploadItem[]) => UploadItem[]): void {
  const next = change(places.get(place) ?? NONE)
  if (next.length > 0) places.set(place, next)
  else places.delete(place)
  trayChanged(place)
  emit()
}

/** What a place's cards say of their files, enough to show them again after the page or the session is gone. */
export type KeptUpload = { fileId: string | null; filename: string; byteSize: number; mime: string }

let trayChanged: (place: string) => void = () => undefined
/** Told of every change of a place's cards, but not of their end with the session. */
export function onTrayChanged(listener: (place: string) => void): void {
  trayChanged = listener
}

export function keptTray(place: string): KeptUpload[] {
  return (places.get(place) ?? NONE).map(({ fileId, phase, filename, byteSize, mime }) => ({ fileId: phase === 'available' ? fileId : null, filename, byteSize, mime }))
}

/**
 * Shows a place's cards again: a stored file as a finished one, one whose upload had not ended as a file to attach
 * again. Without emitting: it is done while the screen that will show them is being drawn.
 */
export function restoreTray(place: string, tray: readonly KeptUpload[]): void {
  if (places.has(place) || tray.length === 0) return
  places.set(place, tray.map(({ fileId, filename, byteSize, mime }): UploadItem => ({
    localId: crypto.randomUUID(), file: new File([], filename, { type: mime }), fileId, phase: fileId ? 'available' : 'failed',
    failure: fileId ? null : 'lost', limit: null, progress: fileId ? 1 : 0, filename, byteSize, mime, previewUrl: null,
  })))
}

/** The server no longer has these files: their cards say so, and can only be removed. */
export function markSwept(fileIds: readonly string[]): void {
  const swept = new Set(fileIds)
  for (const [place, items] of places) {
    if (!items.some((item) => item.fileId !== null && swept.has(item.fileId))) continue
    write(place, (current) => current.map((item) => (item.fileId !== null && swept.has(item.fileId) ? { ...item, fileId: null, phase: 'failed', failure: 'swept' } : item)))
  }
}

function placeOf(localId: string): string | undefined {
  for (const [place, items] of places) if (items.some((item) => item.localId === localId)) return place
  return undefined
}

const revoke = (item: UploadItem) => {
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
}

onSessionMemoryCleared(() => {
  for (const items of places.values()) for (const item of items) {
    cancelRun(item.localId)
    revoke(item)
  }
  places.clear()
  emit()
})

/** No composer shows this place any more: a file still on its way is given up and waits there to be retried. */
function leave(place: string): void {
  const items = places.get(place)
  if (!items?.some((item) => item.phase === 'uploading')) return
  write(place, (current) => current.map((item) => {
    if (item.phase !== 'uploading') return item
    cancelRun(item.localId)
    if (item.fileId) void api.deleteFile(item.fileId).catch(() => undefined)
    return { ...item, phase: 'failed', failure: 'left', fileId: null, progress: 0 }
  }))
}

/**
 * Asked before a file is taken out of a composer: whether something still to be sent counts it. If so, the answer is
 * what to tell once the server has said what became of the file.
 */
type Holder = (fileId: string) => ((answer: 'gone' | 'attached' | 'unknown') => void) | null
let holderOf: Holder = () => null
export function onHeldUploadRemoval(holder: Holder): void {
  holderOf = holder
}

/** These files were sent: they are part of a message now, wherever they were waiting. */
export function forgetSentUploads(fileIds: readonly string[]): void {
  const sent = new Set(fileIds)
  const gone = (item: UploadItem) => item.fileId !== null && sent.has(item.fileId)
  for (const [place, items] of places) {
    if (!items.some(gone)) continue
    items.filter(gone).forEach(revoke)
    write(place, (current) => current.filter((item) => !gone(item)))
  }
}

/** A place that became another (a new direct message now has its conversation): its uploads are that one's now. */
export function moveUploads(from: string, to: string): void {
  const items = places.get(from)
  if (!items || from === to) return
  places.delete(from)
  write(to, (current) => [...current, ...items])
}

/**
 * Files being uploaded for one form: several at once, with progress, retry, cancel and cleanup.
 * Chat messages, Ticket comments and the Ticket body all use it, so they upload the same way.
 *
 * A finished upload waits in `readyIds` for the form to send it with its own request. With
 * `onAvailable` the form binds each file the moment it is stored instead; the item then leaves the
 * list, and a binding that fails shows as a failed upload that can be retried.
 * Uploads that are never sent are deleted when they are removed or the form goes away. With `keepAs` they belong to
 * that place instead: any form of the place shows them, and a file still on its way when none does is one to retry.
 * A form without it that goes while it is being sent (`busy`) deletes nothing of what it sends.
 */
export function useFileUploads({
  workspaceId,
  busy = false,
  onAvailable,
  keepAs,
}: {
  workspaceId: string
  busy?: boolean
  keepAs?: string
  onAvailable?: (fileId: string, item: UploadItem) => Promise<void>
}) {
  const limit = useQuery(queries.serverInfo()).data?.limits.fileMaxBytes ?? null
  const slots = useRef(uploadQueue(CONCURRENT_UPLOADS))
  const [own, setOwn] = useState<UploadItem[]>([])
  const held = useSyncExternalStore(subscribe, () => (keepAs ? places.get(keepAs) ?? NONE : NONE))
  const uploads = keepAs ? held : own
  const uploadsRef = useRef(uploads)
  uploadsRef.current = uploads
  const onAvailableRef = useRef(onAvailable)
  onAvailableRef.current = onAvailable
  const busyRef = useRef(busy)
  busyRef.current = busy
  const binding = useRef(new Set<string>())

  useEffect(() => {
    if (!keepAs) return
    shown.set(keepAs, (shown.get(keepAs) ?? 0) + 1)
    return () => {
      const others = (shown.get(keepAs) ?? 1) - 1
      if (others > 0) shown.set(keepAs, others)
      else {
        shown.delete(keepAs)
        leave(keepAs)
      }
    }
  }, [keepAs])

  // A form with no place of its own takes its uploads with it.
  const hasPlace = useRef(Boolean(keepAs))
  useEffect(() => () => {
    if (hasPlace.current) return
    for (const item of uploadsRef.current) {
      cancelRun(item.localId)
      revoke(item)
      // A finished file stays when the form is sending it; one being bound belongs to its page.
      if ((item.phase === 'available' && busyRef.current) || binding.current.has(item.localId)) continue
      if (item.fileId) void api.deleteFile(item.fileId).catch(() => undefined)
    }
  }, [])

  /** Changes the list `localId` is in: the form's own, or the place that holds it by now. */
  function change(localId: string, to: (items: UploadItem[]) => UploadItem[]) {
    if (!keepAs) return setOwn(to)
    const place = placeOf(localId)
    if (place) write(place, to)
  }

  function remember(localId: string, patch: Partial<UploadItem>) {
    change(localId, (current) => current.map((item) => (item.localId === localId ? { ...item, ...patch } : item)))
  }

  function drop(item: UploadItem) {
    revoke(item)
    change(item.localId, (current) => current.filter((entry) => entry.localId !== item.localId))
  }

  async function start(item: UploadItem, retry = false) {
    if (runs.has(item.localId)) return
    const run: Run = { cancelled: false }
    runs.set(item.localId, run)
    remember(item.localId, { phase: 'uploading', progress: 0, failure: null })
    await slots.current.take()
    try {
      if (run.cancelled) return
      if (retry && item.fileId) await api.deleteFile(item.fileId).catch(() => undefined)
      const created = item.fileId && !retry
        ? { id: item.fileId }
        : await api.createFile(workspaceId, { filename: item.filename || 'file', byteSize: item.byteSize })
      if (run.cancelled) {
        void api.deleteFile(created.id).catch(() => undefined)
        return
      }
      remember(item.localId, { fileId: created.id })
      const transfer = putFile(created.id, item.file, (ratio) => remember(item.localId, { progress: ratio }))
      run.abort = transfer.abort
      const stored = await transfer.done
      if (run.cancelled) {
        void api.deleteFile(created.id).catch(() => undefined)
        return
      }
      if (stored.state !== 'AVAILABLE') {
        remember(item.localId, { phase: 'failed', progress: 1, failure: 'rejected' })
        return
      }
      const bind = onAvailableRef.current
      if (bind) {
        binding.current.add(item.localId)
        try {
          await bind(created.id, item)
        } finally {
          binding.current.delete(item.localId)
        }
        if (!run.cancelled) drop(item)
        return
      }
      remember(item.localId, { phase: 'available', progress: 1, mime: stored.mime ?? item.mime })
    } catch (error) {
      if (run.cancelled) return
      if (error instanceof Error && error.message === 'aborted') return
      remember(item.localId, { phase: 'failed', failure: failureOf(error), limit })
    } finally {
      if (runs.get(item.localId) === run) runs.delete(item.localId)
      slots.current.free()
    }
  }

  function addFiles(files: File[]) {
    if (busy || files.length === 0) return
    const next = files.map((file): UploadItem => {
      // An empty file is not sent: it says so and can only be removed (CA-13b).
      const failure: UploadFailure | null = file.size === 0 ? 'empty' : limit !== null && file.size > limit ? 'tooLarge' : null
      return {
      localId: crypto.randomUUID(),
      file,
      fileId: null,
      phase: failure ? 'failed' : 'uploading',
      failure,
      limit,
      progress: 0,
      filename: file.name || 'image',
      byteSize: file.size,
      mime: file.type,
      previewUrl: file.type.startsWith('image/') && file.size > 0 ? URL.createObjectURL(file) : null,
      }
    })
    if (keepAs) write(keepAs, (current) => [...current, ...next])
    else setOwn((current) => [...current, ...next])
    for (const item of next) if (item.phase === 'uploading') void start(item)
  }

  function remove(item: UploadItem) {
    if (busy || item.removal === 'asking') return
    cancelRun(item.localId)
    const answered = item.fileId ? holderOf(item.fileId) : null
    if (item.fileId && answered) return void removeHeld(item, item.fileId, answered)
    if (item.fileId) void api.deleteFile(item.fileId).catch(() => undefined)
    drop(item)
  }

  /** The card of a file a failed send holds goes only when the server has said what became of the file. */
  async function removeHeld(item: UploadItem, fileId: string, answered: (answer: 'gone' | 'attached' | 'unknown') => void) {
    remember(item.localId, { removal: 'asking' })
    try {
      await api.deleteFile(fileId)
    } catch (error) {
      if (!isApiError(error) || (error.status !== 404 && error.code !== 'file_attached')) {
        answered('unknown')
        return remember(item.localId, { removal: 'failed' })
      }
      // Attached: a message has it. The send keeps the file until that message is seen.
      answered(error.status === 404 ? 'gone' : 'attached')
      return drop(item)
    }
    answered('gone')
    drop(item)
  }

  /**
   * After the form was sent: its files now belong to the message or comment; anything unfinished is deleted. A place's
   * composer names what was sent: what was attached there since is not part of it.
   */
  function settle(sentIds: readonly string[] = []) {
    if (keepAs) return forgetSentUploads(sentIds)
    for (const item of uploadsRef.current) {
      revoke(item)
      if (item.phase !== 'available' && item.fileId) void api.deleteFile(item.fileId).catch(() => undefined)
    }
    setOwn([])
  }

  /** These files were sent (with a message, possibly by a retry that did not come from this form): they leave the list and are kept. */
  function release(fileIds: readonly string[]) {
    if (fileIds.length === 0) return
    if (keepAs) return forgetSentUploads(fileIds)
    const sent = new Set(fileIds)
    for (const item of uploadsRef.current) if (item.fileId && sent.has(item.fileId)) revoke(item)
    setOwn((current) => current.filter((item) => !(item.fileId && sent.has(item.fileId))))
  }

  return {
    uploads,
    readyIds: uploads.flatMap((item) => (item.phase === 'available' && item.fileId ? [item.fileId] : [])),
    uploading: uploads.some((item) => item.phase === 'uploading'),
    /** A file failed: the form cannot be sent until it is retried or removed. The text is not touched. */
    failed: uploads.some((item) => item.phase === 'failed'),
    /** Something is not ready to send (still uploading, or failed). */
    blocking: uploads.some((item) => item.phase !== 'available'),
    addFiles,
    retry: (item: UploadItem) => void start(item, true),
    remove,
    settle,
    release,
  }
}
