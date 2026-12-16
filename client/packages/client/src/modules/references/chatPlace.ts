import { CREATE_KEYS, TICKET_PANEL } from '../work/panelParam'

/** A conversation page: a channel or DM, a Project's channel, and a thread of either. */
export function isConversationPath(pathname: string): boolean {
  return /^\/w\/[^/]+\/(?:c\/[^/]+|projects\/[^/]+\/chat\/[^/]+)(?:\/t\/[^/]+)?\/?$/.test(pathname)
}

/**
 * The address that opens a Ticket over the page the person is on: the same path (so the conversation and an open thread stay)
 * with the other query keys kept and `panel` set. A Create form is replaced; its draft is kept by its own contract.
 */
export function ticketOverHref(location: { pathname: string; search: string }, ticketId: string): string {
  const next = new URLSearchParams(location.search)
  for (const key of CREATE_KEYS) next.delete(key)
  next.set('panel', `${TICKET_PANEL}:${ticketId}`)
  return `${location.pathname}?${next.toString()}`
}
