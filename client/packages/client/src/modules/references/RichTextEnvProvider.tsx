import { useEffect, useMemo, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import type { Space } from '@penfii/contracts'
import { api } from '../../api'
import { RichTextEnvContext, type RichTextEnv } from '../../richtext/env'
import { ReferenceResolver } from '../docs/referenceCache'
import { useSession } from '../identity/useSession'

/** Gives chat bodies, comments and quotes the names and link titles they show (one resolver per workspace visit). */
export function RichTextEnvProvider({ workspaceId, space, children }: { workspaceId: string; space: Space | undefined; children: ReactNode }) {
  const { data: session } = useSession()
  const userId = session?.id
  const resolver = useMemo(() => new ReferenceResolver((items) => userId
    ? api.resolveReferences(workspaceId, items)
    : Promise.resolve(items.map((item) => ({ ...item, available: false })))), [workspaceId, userId])
  const navigate = useNavigate()
  // Access or titles may have changed while the tab was away: what is on screen is asked again (an answer to an older
  // request is dropped, so a title the reader may no longer see does not come back).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') resolver.refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [resolver])
  useEffect(() => resolver.refresh(), [resolver, space])
  const value = useMemo<RichTextEnv>(() => ({
    workspaceId,
    resolver,
    space,
    navigate: (to) => void navigate(to),
    searchReferences: (q, signal, kind) => api.referenceCandidates(workspaceId,
      kind ? { q, kinds: kind.toLowerCase(), limit: 8 } : { q, limit: 3 }, signal),
  }), [workspaceId, resolver, space, navigate])
  return <RichTextEnvContext.Provider value={value}>{children}</RichTextEnvContext.Provider>
}
