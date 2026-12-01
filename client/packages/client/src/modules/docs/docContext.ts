import { createContext, useCallback, useContext, useMemo } from 'react'
import { useNavigate } from 'react-router'
import type { ReferenceKind } from '@penfii/contracts'
import { api } from '../../api'
import { useRichTextEnv } from '../../richtext/env'
import { ReferenceResolver } from './referenceCache'

export type DocEditorContext = {
  workspaceId: string
  resolver: ReferenceResolver | null
  /** Opens what a reference or mention points at (Ticket panel, Doc page). */
  open: (kind: ReferenceKind, id: string, hints: { projectId?: string }) => void
}

const empty: DocEditorContext = { workspaceId: '', resolver: null, open: () => undefined }

export const DocContext = createContext<DocEditorContext>(empty)

export function useDocContext(): DocEditorContext {
  return useContext(DocContext)
}

export function useDocReferenceResolver(workspaceId: string): ReferenceResolver {
  const env = useRichTextEnv()
  const resolver = env?.workspaceId === workspaceId && env.resolver instanceof ReferenceResolver ? env.resolver : null
  return useMemo(
    () => resolver ?? new ReferenceResolver((items) => api.resolveReferences(workspaceId, items)),
    [resolver, workspaceId],
  )
}

/** Opens what a reference points at: a Ticket in its Project's panel, a Doc page. */
export function useOpenReference(workspaceId: string): DocEditorContext['open'] {
  const navigate = useNavigate()
  return useCallback((kind, id, hints) => {
    const base = `/w/${workspaceId}`
    if (kind === 'TICKET' && hints.projectId) void navigate(`${base}/projects/${hints.projectId}/work?panel=ticket:${id}`)
    else if (kind === 'DOC') void navigate(`${base}/docs?doc=${id}`)
  }, [navigate, workspaceId])
}
