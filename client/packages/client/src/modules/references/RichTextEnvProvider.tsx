import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import type { Space } from '@penfii/contracts'
import { api } from '../../api'
import { RichTextEnvContext, type RichTextEnv } from '../../markdown/env'
import { ACCESS_CHANGED } from '../attention/accessChanged'
import { ReferenceResolver } from '../docs/referenceCache'
import { useSession } from '../identity/useSession'
import { isConversationPath, ticketOverHref } from './chatPlace'

/** Gives chat bodies, comments and quotes the names and link titles they show (one resolver per workspace visit). */
export function RichTextEnvProvider({ workspaceId, space, children }: { workspaceId: string; space: Space | undefined; children: ReactNode }) {
  const { data: session } = useSession()
  const userId = session?.id
  const resolver = useMemo(() => new ReferenceResolver((items) => userId
    ? api.resolveReferences(workspaceId, items)
    : Promise.resolve(items.map((item) => ({ ...item, available: false })))), [workspaceId, userId])
  const navigate = useNavigate()
  // Read at click time, so the value below does not change (and re-render every body) with each navigation.
  const location = useLocation()
  const here = useRef(location)
  // `navigate` changes with every location in a plain router; kept in a ref so the value below (and every chip drawn from it)
  // stays the same element across a navigation: a chip that opened a Ticket is still the one the focus returns to.
  const go = useRef(navigate)
  useLayoutEffect(() => { here.current = location; go.current = navigate }, [location, navigate])
  // Access or titles may have changed while the tab was away: what is on screen is asked again (an answer to an older
  // request is dropped, so a title the reader may no longer see does not come back).
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') resolver.refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [resolver])
  // A role or permission change (the user socket's notices, or the space read again) asks again as well.
  useEffect(() => {
    const onAccess = () => resolver.refresh()
    window.addEventListener(ACCESS_CHANGED, onAccess)
    return () => window.removeEventListener(ACCESS_CHANGED, onAccess)
  }, [resolver])
  useEffect(() => resolver.refresh(), [resolver, space])
  const value = useMemo<RichTextEnv>(() => ({
    workspaceId,
    resolver,
    space,
    navigate: (to) => void go.current(to),
    // The router's location follows only when the page on screen is committed, which a next page whose code is still being fetched holds
    // back (the router moves in a transition), while the address bar is the reader's place at once: either one moving means they have gone elsewhere.
    place: () => `${here.current.pathname}${here.current.search}|${window.location.pathname}${window.location.search}`,
    openTicket: (ticketId) => {
      if (!isConversationPath(here.current.pathname)) return false
      void go.current(ticketOverHref(here.current, ticketId))
      return true
    },
    searchReferences: (q, signal, kind) => api.referenceCandidates(workspaceId,
      kind ? { q, kinds: kind.toLowerCase(), limit: 8 } : { q, limit: 3 }, signal),
  }), [workspaceId, resolver, space])
  return <RichTextEnvContext.Provider value={value}>{children}</RichTextEnvContext.Provider>
}
