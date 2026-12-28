import { useMemo } from 'react'
import type { ReferenceKind } from '@penfii/contracts'
import { withSignal } from '@penfii/api-client'
import { dropStaleRestricted } from '../markdown-editor/restricted'
import type { Candidate, FileProvider, MentionProvider, TemplateProvider, UploadResult } from '../markdown-editor/types'
import { api } from '../../api'
import { useI18n } from '../../i18n/I18nProvider'
import { objectRows, withWriter, type RowLabels, type Writer } from '../references/mentionRows'
import { useQuery } from '@tanstack/react-query'
import { queries } from '../../data/queries'
import { previewKind } from '../files/kind'
import { putFile } from '../files/upload'
import { failureOf } from '../files/useFileUploads'

export async function resolveDocReferences(workspaceId: string, items: Array<{ kind: ReferenceKind; id: string }>, signal?: AbortSignal) {
  const batches = []
  for (let start = 0; start < items.length; start += 100) {
    batches.push(withSignal(signal, () => api.resolveReferences(workspaceId, items.slice(start, start + 100))))
  }
  return (await Promise.all(batches)).flat()
}

/** `@` in a page or a comment: people first, then Tickets and Docs the writer can read. A pick is written by the Editor. */
export function mentionProvider(workspaceId: string, labels: RowLabels, writer?: Writer): MentionProvider {
  return {
    async search(query, signal, kind) {
      const term = query.trim()
      const wantsPeople = kind === undefined || kind === 'USER'
      const wantsObjects = kind !== 'USER' && (kind !== undefined || term !== '')
      const [people, objects] = await Promise.allSettled([
        wantsPeople ? withSignal(signal, () => api.searchDirectory(workspaceId, { q: term, types: 'person', limit: 8 })) : Promise.resolve(null),
        wantsObjects ? api.referenceCandidates(workspaceId, { q: term, ...(kind ? { kinds: kind.toLowerCase() } : {}), limit: kind ? 8 : 3 }, signal) : Promise.resolve(null),
      ])
      if (signal.aborted) return []
      // One side failing leaves the other; both failing is the menu's error.
      if (people.status === 'rejected' && (objects.status === 'rejected' || !wantsObjects)) throw people.reason
      if (objects.status === 'rejected' && !wantsPeople) throw objects.reason
      const found: Candidate[] = []
      if (people.status === 'fulfilled' && people.value) {
        for (const hit of people.value.results) {
          // No workspace name: every person found here is of this workspace (directory search).
          if (hit.person) found.push({ kind: 'USER', id: hit.person.id, label: hit.person.displayName, sublabel: hit.person.username ?? undefined, name: hit.person.displayName })
        }
      }
      if (wantsPeople) found.push(...withWriter(found, writer, term, labels).slice(found.length))
      if (objects.status === 'fulfilled' && objects.value) {
        found.push(...objectRows([...objects.value.tickets, ...objects.value.docs], labels))
      }
      return found
    },
  }
}

/** `/template`: the template's Markdown only. Loading never attaches or shares a file (the server strips file links when a template is made). */
export function templateProvider(workspaceId: string): TemplateProvider {
  return {
    list: async (signal) => (await withSignal(signal, () => api.getDocTemplates(workspaceId))).map((template) => ({ id: template.id, title: template.name })),
    load: async (id, signal) => dropStaleRestricted((await withSignal(signal, () => api.getDocTemplate(workspaceId, id))).contentMd).text,
  }
}

/**
 * Picking, pasting and dropping files into a saved page. The file is made, sent and attached to the page before the Editor
 * writes its link, so the link is never ahead of the file; a page that does not exist yet (a new draft) cannot hold files.
 */
export function pageFileProvider(workspaceId: string, docId: string, limit: number | null, tooLarge: (bytes: number) => string, failed: string): FileProvider {
  return {
    canAttach: true,
    upload: async (file, control) => {
      if (limit !== null && file.size > limit) throw new Error(tooLarge(limit))
      const created = await api.createFile(workspaceId, { filename: file.name || 'file', byteSize: file.size })
      const cleanup = () => void api.deleteFile(created.id).catch(() => undefined)
      if (control.signal.aborted) {
        cleanup()
        control.signal.throwIfAborted()
      }
      const transfer = putFile(created.id, file, control.onProgress)
      const abort = () => transfer.abort()
      control.signal.addEventListener('abort', abort, { once: true })
      try {
        const stored = await transfer.done
        control.signal.throwIfAborted()
        await withSignal(control.signal, () => api.attachDocFile(docId, created.id))
        control.signal.throwIfAborted()
        const kind = previewKind(stored.mime ?? file.type)
        const result: UploadResult = { id: created.id, name: file.name || 'file', kind: kind === 'image' || kind === 'video' || kind === 'audio' ? kind : 'file' }
        return result
      } catch (error) {
        cleanup()
        if (control.signal.aborted) throw error
        if (failureOf(error) === 'tooLarge' && limit !== null) throw new Error(tooLarge(limit))
        // Without an answer the words are ours; an answered failure keeps its status, which the editor words.
        if (failureOf(error) === 'transfer') throw new Error(failed)
        throw error
      } finally {
        control.signal.removeEventListener('abort', abort)
      }
    },
  }
}

export function useDocProviders(workspaceId: string) {
  const { t, locale } = useI18n()
  const me = useQuery(queries.me()).data
  const restricted = t('mention.restricted')
  const self = t('mention.self')
  return useMemo(
    () => ({ mentions: mentionProvider(workspaceId, { restricted, self, locale }, me), templates: templateProvider(workspaceId) }),
    [workspaceId, restricted, self, locale, me],
  )
}
