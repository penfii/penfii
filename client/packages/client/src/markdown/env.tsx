import { createContext, useCallback, useContext, useSyncExternalStore } from 'react'
import type { ReferenceCandidates, ReferenceKind, ResolvedReference, Space } from '@penfii/contracts'
import type { ObjectKind } from './referenceTarget'

/** A person's name for a mention, when it is known (copy, quotes, Ticket prefill). */
export type MentionName = (userId: string) => string | undefined
/** Names the caller already knows, by person id (a message's author list). */
export type DisplayNames = Readonly<Record<string, string>>

/**
 * What the Markdown renderer needs from the app and cannot know itself: the names behind ids and
 * the titles behind internal links. The shells provide it; without it (a test, a standalone view)
 * mentions show what the document stores and links stay plain links.
 */
export type RichTextEnv = {
  workspaceId: string
  /** A Ticket, Doc or person title, resolved with the viewer's permissions in batches. */
  resolver: {
    subscribe: (listener: () => void) => () => void
    getVersion: () => number
    want: (kind: ReferenceKind, id: string) => ResolvedReference | undefined
  }
  space: Space | undefined
  /** Moves within the app (a plain click on an in-app link). */
  navigate: (to: string) => void
  /**
   * Opens a Ticket of this workspace over the page the reader is on, when that page is a conversation (the Ticket detail
   * panel, so the conversation, its thread and drafts stay). Returns false when the page is not one: the caller then moves
   * within the app as for any link.
   */
  openTicket?: (ticketId: string) => boolean
  /** Where the reader is now (the router's place and the address bar's, as one opaque string), read when asked: a click on a chip that was still being read is kept for the place it was made at (PFI-141). */
  place?: () => string
  /**
   * Tickets and Docs the writer can read now that match what follows `@` (bounded, no counts). Absent: `@` offers people
   * only.
   */
  searchReferences?: (query: string, signal: AbortSignal, kind?: ObjectKind) => Promise<ReferenceCandidates>
}

export const RichTextEnvContext = createContext<RichTextEnv | null>(null)

export function useRichTextEnv(): RichTextEnv | null {
  return useContext(RichTextEnvContext)
}

const NO_VERSION = () => 0
const NO_SUBSCRIBE = () => () => undefined

/** Re-renders when a resolver answer arrives. */
export function useResolverVersion(env: RichTextEnv | null): void {
  useSyncExternalStore(env ? env.resolver.subscribe : NO_SUBSCRIBE, env ? env.resolver.getVersion : NO_VERSION)
}

/** `nameOf` for `plainText` (copy, quotes, Ticket prefill): resolves what it is asked for. */
export function useMentionNameOf(names?: Readonly<Record<string, string>>): MentionName {
  const env = useRichTextEnv()
  useResolverVersion(env)
  const version = env?.resolver.getVersion() ?? 0
  return useCallback(
    (userId: string) => {
      const known = names?.[userId]
      if (known) return known
      const answer = env?.resolver.want('USER', userId)
      return answer?.available ? answer.title : undefined
    },
    // A new version means answers arrived: a new callback makes callers read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [env, names, version],
  )
}
