import type { MouseEvent, ReactNode } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import { useResolverVersion, useRichTextEnv, type RichTextEnv } from './env'
import { isBareUrlText, isTicketKeyLink, parseInternalLink, sameOriginUrl, type InternalTarget } from './internalLinkParser'

type Shown = { kind: 'title'; title: string } | { kind: 'loading' } | { kind: 'unavailable' }

const MARK: Record<InternalTarget['kind'], string> = { channel: '#', thread: '↳', project: '▣', doc: '▤', ticket: '◆' }

function resolveTitle(target: InternalTarget, env: RichTextEnv, threadIn: (channel: string) => string, threadPlain: string): Shown {
  // A link into another workspace is never resolved here: nothing about it is read or shown.
  if (target.workspaceId !== env.workspaceId) return { kind: 'unavailable' }
  if (target.kind === 'doc' || target.kind === 'ticket') {
    const answer = env.resolver.want(target.kind === 'doc' ? 'DOC' : 'TICKET', target.kind === 'doc' ? target.docId : target.ticketId)
    if (!answer) return { kind: 'loading' }
    return answer.available && answer.title ? { kind: 'title', title: answer.title } : { kind: 'unavailable' }
  }
  const space = env.space
  if (!space) return { kind: 'loading' }
  if (target.kind === 'project') {
    const project = space.projects.find((item) => item.id === target.projectId)
    return project ? { kind: 'title', title: project.name } : { kind: 'unavailable' }
  }
  const channel = space.channels.find((item) => item.conversationId === target.conversationId)
  const dm = space.dms.find((item) => item.conversationId === target.conversationId)
  const name = channel ? channel.name : dm ? dm.peers.map((peer) => peer.displayName).join(', ') : null
  if (name === null) return { kind: 'unavailable' }
  return { kind: 'title', title: target.kind === 'thread' ? (channel ? threadIn(`# ${name}`) : threadPlain) : name }
}

export function onPlainClick(event: MouseEvent<HTMLAnchorElement>, to: string, navigate: (to: string) => void) {
  // The browser keeps new-tab behaviour: modified or non-primary clicks are not ours.
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  navigate(to)
}

/**
 * A link drawn inside a Markdown body. An in-app URL with nothing written beside it becomes a chip with
 * the target's name; one with the person's own words keeps those words. Either way the href is the
 * saved URL, a plain click moves within the app and a new-tab click is left to the browser.
 * Anything else (another site, another origin) is an ordinary new-tab link.
 */
export function LinkView({ href, text, children, chip = true }: { href: string; text: string; children: ReactNode; chip?: boolean }) {
  const { t } = useI18n()
  const env = useRichTextEnv()
  useResolverVersion(env)
  const origin = window.location.origin
  const target = env ? parseInternalLink(href, origin) : null
  const url = env ? sameOriginUrl(href, origin) : null
  const to = url ? url.pathname + url.search + url.hash : ''
  // A Ticket's key address moves within the app like any in-app link and keeps what was written (no title for a key).
  if (env && url && !target && isTicketKeyLink(href, origin)) {
    return <a href={href} onClick={(event) => onPlainClick(event, to, env.navigate)}>{children}</a>
  }
  if (!env || !target) {
    // A relative path is a page of this app: it opens here, as before. Only another site gets a new tab.
    if (href.startsWith('/')) return <a href={href}>{children}</a>
    return <a href={href} target="_blank" rel="noreferrer">{children}</a>
  }
  // `chip={false}`: an ordinary Markdown link is never expanded into a title chip (CONTRACT 2.2 rule 5); it stays as written.
  if (!chip || !isBareUrlText(text, href)) {
    return <a href={href} onClick={(event) => onPlainClick(event, to, env.navigate)}>{children}</a>
  }
  const shown = resolveTitle(target, env, (channel) => t('link.threadIn', { channel }), t('link.thread'))
  const label = shown.kind === 'title' ? shown.title : shown.kind === 'loading' ? '…' : t('link.unavailable')
  return (
    <a
      href={href}
      title={shown.kind === 'title' ? shown.title : undefined}
      className={['link-chip', `link-chip-${target.kind}`, shown.kind === 'unavailable' ? 'is-unavailable' : ''].filter(Boolean).join(' ')}
      data-link-kind={target.kind}
      onClick={(event) => onPlainClick(event, to, env.navigate)}
    >
      {/* Only a target the reader can open shows its kind: a neutral chip says nothing about what it was. */}
      {shown.kind === 'title' ? <><span aria-hidden="true" className="link-chip-mark">{MARK[target.kind]}</span> </> : null}<span className="link-chip-label">{label}</span>
    </a>
  )
}
