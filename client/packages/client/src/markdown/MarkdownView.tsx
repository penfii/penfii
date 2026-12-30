import { Children, createContext, type ComponentProps, isValidElement, useContext, useEffect, useId, useMemo, useRef, type ReactNode } from 'react'
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import type { PluggableList } from 'unified'
import './markdown.css'
import { CodeBlockView } from './CodeBlockView'
import { LinkView } from './InternalLink'
import { onPlainClick } from './InternalLink'
import { useI18n } from '../i18n/I18nProvider'
import { useGemoji } from './gemoji'
import { markdownHeadings, parseRefs } from './excerpt'
import { readingPlugins } from './reading'
import { MermaidBlock } from './MermaidBlock'
import { useEnvNavigate, useEnvOpenTicket, useEnvPlace, useEnvRefResolver } from './envResolver'
import { remarkSafeAutolinks } from './autolink'
import { isInternalImage, rehypeSourcePlaces, remarkHeadingIds, remarkHtmlAsText, remarkPenfiiLinks, safeUrl, sourcePlace, type HeadingEntry } from './plugins'
import { parsePenfiiUrl, type FileResolution, type ParsedRef, type RefResolution } from './reference'
import { defaultFile, renderImage, renderReference, type ReferenceHost } from './references'

/**
 * `document`: a single line break is a soft break (CommonMark). `conversation`: a line break is shown as written (a Ticket's
 * description and comments, chat, threads). The area picks it; Preview and the read view of one area pass the same value.
 */
export type MarkdownContext = 'document' | 'conversation'

export type MarkdownViewProps = {
  source: string
  context: MarkdownContext
  density?: 'comfortable' | 'compact'
  /** Put before every heading id, so two bodies on one page cannot collide. Use the same value for `markdownHeadings`. */
  headingIdPrefix?: string
  /**
   * What the app knows about a reference for this viewer now. Synchronous, from a cache the host fills; never network inside
   * render. Default: the app shell's resolver when there is one, else every reference is shown as unavailable.
   */
  resolveRef?: (ref: ParsedRef) => RefResolution
  /** Default: the file's own content address, shown by how it was written (image or link). */
  resolveFile?: (id: string) => FileResolution
  /** The distinct references of this body, reported when the source changes, so the host can fetch what it lacks. */
  onRefsFound?: (refs: ParsedRef[]) => void
  /** A plain click on a resolved reference. Default: the in-app path through the shell's navigation. */
  onOpenRef?: (ref: ParsedRef) => void
  /** The headings with their ids, reported when the source changes (the outline). */
  onHeadings?: (list: HeadingEntry[]) => void
  /** Draws an ordinary link (never a `penfii:` one); return undefined to let the renderer draw it. */
  renderLink?: (href: string, children: ReactNode) => ReactNode | undefined
  /** Person names the caller already knows, by id, for the default resolver. */
  names?: Readonly<Record<string, string>>
  /** Further steps on the drawn tree (a comparison marks the changed words, PFI-347). */
  rehypeExtra?: PluggableList
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children)
  return ''
}

const REHYPE: PluggableList = [rehypeSourcePlaces]

type RenderInputs = { host: ReferenceHost; renderLink: MarkdownViewProps['renderLink']; context: MarkdownContext; t: ReturnType<typeof useI18n>['t'] }
const RenderContext = createContext<RenderInputs | null>(null)
function useRender(): RenderInputs {
  const inputs = useContext(RenderContext)
  if (!inputs) throw new Error('Markdown renderer used outside MarkdownView')
  return inputs
}

function MdLink({ href, children }: ComponentProps<'a'>) {
  const { host, renderLink } = useRender()
  const target = safeUrl(href ?? '')
  if (target === '') return <span>{children}</span>
  const reference = parsePenfiiUrl(target)
  if (reference) return <>{renderReference(reference, children, host)}</>
  const custom = renderLink?.(target, children)
  if (custom !== undefined) return custom
  // An in-app path (`/t/PFI-7`) is read against this origin like an address of it; `#x` stays a plain anchor.
  if (/^https?:/i.test(target) || /^\/(?!\/)/.test(target)) return <LinkView href={target} text={textOf(children)} chip={false}>{children}</LinkView>
  return <a href={target}>{children}</a>
}
function MdImage({ src, alt }: ComponentProps<'img'>) {
  const { host } = useRender()
  const url = safeUrl(src ?? '')
  if (url === '') return <span>{alt}</span>
  const reference = parsePenfiiUrl(url)
  if (reference) return <>{renderImage(reference, alt ?? '', host)}</>
  if (isInternalImage(url, window.location.origin)) return <img src={url} alt={alt ?? ''} loading="lazy" decoding="async" />
  // An outside image is not fetched by reading; it is offered as a link.
  return <a href={url} target="_blank" rel="noreferrer noopener">{alt || url}</a>
}
function MdPre({ children, node }: ComponentProps<'pre'> & ExtraProps) {
  const { context } = useRender()
  const place = sourcePlace(node)
  const child = Children.toArray(children)[0]
  if (!isValidElement<{ className?: string; children?: ReactNode }>(child)) return <pre {...place}>{children}</pre>
  const language = /language-([^\s]+)/.exec(child.props.className ?? '')?.[1] ?? null
  const code = textOf(child.props.children).replace(/\n$/, '')
  if (language?.toLowerCase() === 'mermaid') return <MermaidBlock source={code} onDemand={context === 'conversation'} place={place} />
  return <CodeBlockView language={language} text={code} place={place} />
}
function MdTable({ children, node }: ComponentProps<'table'> & ExtraProps) {
  return <div className="md-scroll" {...sourcePlace(node)}><table>{children}</table></div>
}
function MdInput({ checked, type }: ComponentProps<'input'>) {
  const { t } = useRender()
  // A task-list box is read-only; it needs a name for a screen reader (axe: label), which is its state.
  return type === 'checkbox' ? <input type="checkbox" checked={Boolean(checked)} disabled readOnly aria-readonly="true" aria-label={t(checked ? 'markdown.task.done' : 'markdown.task.open')} /> : null
}

const COMPONENTS: Components = { a: MdLink, img: MdImage, pre: MdPre, table: MdTable, input: MdInput }

export function MarkdownView({ source, context, density = 'comfortable', headingIdPrefix: givenPrefix, resolveRef, resolveFile, onRefsFound, onOpenRef, onHeadings, renderLink, names, rehypeExtra }: MarkdownViewProps) {
  // A message or comment shares its page with many others: without a prefix of its own its heading ids are unique per instance.
  const { t } = useI18n()
  const instance = useId()
  const headingIdPrefix = givenPrefix ?? (context === 'conversation' ? `md-${instance.replace(/:/g, '')}-` : 'md-')
  const fromEnv = useEnvRefResolver(names)
  const navigate = useEnvNavigate()
  const openTicket = useEnvOpenTicket()
  const place = useEnvPlace()
  const gemoji = useGemoji(source)
  const ref = resolveRef ?? fromEnv

  // The host callbacks are called when the source changes, not on every render of the host.
  const found = useRef(onRefsFound)
  const headed = useRef(onHeadings)
  useEffect(() => { found.current = onRefsFound; headed.current = onHeadings })
  useEffect(() => { found.current?.(parseRefs(source)) }, [source])
  useEffect(() => { headed.current?.(markdownHeadings(source, headingIdPrefix)) }, [source, headingIdPrefix])

  const host = useMemo<ReferenceHost>(() => ({
    resolveRef: ref,
    resolveFile: (id, label, image) => (resolveFile ? resolveFile(id) : defaultFile(id, label, image)),
    open: (target, href, event) => {
      if (onOpenRef) { onOpenRef(target); return true }
      // A Ticket chip over a conversation opens the Ticket detail there (PFI-107); elsewhere it goes to its Project as before.
      if (target.kind === 'ticket' && openTicket?.(target.id)) return true
      if (href && navigate) {
        // A click kept until the chip was resolved (PFI-141) has no event: the host moves by itself.
        if (!event) { navigate(href); return true }
        onPlainClick(event, href, navigate)
        return event.defaultPrevented
      }
      return false
    },
    place,
  }), [ref, resolveFile, onOpenRef, navigate, openTicket, place])

  // What the renderers read changes whenever a reference resolves; it travels by context so the renderers keep their identity.
  // A new `components` object would make React Markdown remount every link, chip and block, and a chip that was
  // focused (or is the way back from a detail panel) would be gone.
  const inputs = useMemo<RenderInputs>(() => ({ host, renderLink, context, t }), [host, renderLink, context, t])

  // Heading ids come before the emoji step so they do not depend on whether the emoji table has loaded.
  const plugins = useMemo<PluggableList>(
    () => [...readingPlugins, remarkHtmlAsText, remarkPenfiiLinks, remarkSafeAutolinks, [remarkHeadingIds, headingIdPrefix], ...(gemoji ? [gemoji] : []), ...(context === 'conversation' ? [remarkBreaks] : [])],
    [context, headingIdPrefix, gemoji],
  )
  return (
    <div className="md-body" data-context={context} data-density={density}>
      <RenderContext.Provider value={inputs}>
        <ReactMarkdown remarkPlugins={plugins} rehypePlugins={rehypeExtra ? [...REHYPE, ...rehypeExtra] : REHYPE} components={COMPONENTS} urlTransform={safeUrl}>{source}</ReactMarkdown>
      </RenderContext.Provider>
    </div>
  )
}
