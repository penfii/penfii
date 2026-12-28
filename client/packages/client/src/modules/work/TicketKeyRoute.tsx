import { useQuery } from '@tanstack/react-query'
import { Navigate, useParams } from 'react-router'
import { queries } from '../../data/queries'
import { LAST_WORKSPACE_KEY } from '../../shell/account'
import { NotFoundState } from '../../ui/NotFoundState'
import { TICKET_PANEL } from './panelParam'
import { workQueries } from './queries'

/** `/w/:workspaceId/tickets/:key`: a Ticket's current or previous key opens the Ticket where it lives now. */
export function TicketKeyRoute() {
  const { workspaceId = '', key = '' } = useParams()
  const found = useQuery({ ...workQueries.byKey(workspaceId, key), enabled: workspaceId !== '' && key !== '' })
  if (found.isError) return <NotFoundState escape />
  if (!found.data) return <div className="not-found" role="status" aria-busy="true" />
  const { ticket } = found.data
  return <Navigate replace to={`/w/${workspaceId}/projects/${ticket.projectId}?panel=${TICKET_PANEL}:${ticket.id}`} />
}

function rememberedWorkspace(): string {
  try {
    return sessionStorage.getItem(LAST_WORKSPACE_KEY) ?? ''
  } catch {
    return ''
  }
}

/**
 * `/t/:key`: the address `{{ticket.url}}` gives an Automation rule, so a link a rule wrote opens its Ticket (also by a previous
 * key). The address names no workspace: the key is looked up in the workspace the person was last in, then in their other
 * workspaces, and the first that knows it opens the Ticket. A key no workspace of theirs knows shows the usual not-found state.
 */
export function TicketLinkRoute() {
  const { key = '' } = useParams()
  const workspaces = useQuery(queries.workspaces())
  const remembered = rememberedWorkspace()
  const order = (workspaces.data ?? []).map((workspace) => workspace.id).sort((a, b) => Number(b === remembered) - Number(a === remembered))
  const found = useQuery({ ...workQueries.link(key, order), enabled: workspaces.isSuccess && key !== '' })
  if (workspaces.isError || found.isError || found.data === null) return <NotFoundState escape />
  if (!found.data) return <div className="not-found" role="status" aria-busy="true" />
  const { workspaceId, ticket } = found.data
  return <Navigate replace to={`/w/${workspaceId}/projects/${ticket.projectId}?panel=${TICKET_PANEL}:${ticket.id}`} />
}
