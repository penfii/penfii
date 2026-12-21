import { useCallback } from 'react'
import { referencePath } from './referenceTarget'
import { useResolverVersion, useRichTextEnv, type RichTextEnv } from './env'
import type { ParsedRef, RefResolution } from './reference'

/**
 * `resolveRef` over the app shell's resolver (titles and names checked with the viewer's permissions, asked for in batches).
 * It is a new function whenever an answer arrives, so a view that depends on it draws again. `names` are person names the
 * caller already knows. A kind the shell's resolver does not know (record) is `missing`.
 */
export function refResolverFromEnv(env: RichTextEnv | null, names?: Readonly<Record<string, string>>): (ref: ParsedRef) => RefResolution {
  return (ref) => {
    if (ref.kind === 'restricted') return { state: 'restricted' }
    if (ref.kind === 'user') {
      const known = names?.[ref.id]
      if (known) return { state: 'ok', label: known }
    }
    if (!env || ref.kind === 'record' || ref.kind === 'file') return { state: 'missing' }
    const kind = ref.kind === 'user' ? 'USER' : ref.kind === 'doc' ? 'DOC' : 'TICKET'
    const answer = env.resolver.want(kind, ref.id)
    if (!answer) return { state: 'loading' }
    if (!answer.available || !answer.title) return { state: 'missing' }
    if (ref.kind === 'user') return { state: 'ok', label: answer.title }
    const href = referencePath(env.workspaceId, kind === 'DOC' ? 'DOC' : 'TICKET', ref.id, answer.projectId) ?? undefined
    return { state: 'ok', label: answer.title, href, ...(answer.trashed ? { trashed: true } : {}) }
  }
}

export function useEnvRefResolver(names?: Readonly<Record<string, string>>): (ref: ParsedRef) => RefResolution {
  const env = useRichTextEnv()
  useResolverVersion(env)
  const version = env?.resolver.getVersion() ?? 0
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useCallback(refResolverFromEnv(env, names), [env, names, version])
}

export function useEnvOpenTicket(): ((ticketId: string) => boolean) | undefined {
  return useRichTextEnv()?.openTicket
}

/** Where the reader is now, as a string that changes with the page and its panels; a chip uses it to drop a click kept for later. */
export function useEnvPlace(): (() => string) | undefined {
  return useRichTextEnv()?.place
}

export function useEnvNavigate(): ((to: string) => void) | undefined {
  return useRichTextEnv()?.navigate
}
