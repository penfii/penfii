import { createElement, type ReactNode } from 'react'
import type {
  RichTextBlock,
  RichTextDoc,
  RichTextInline,
  RichTextMark,
  RichTextText,
} from '@penfii/contracts'
import { CodeBlockView } from './CodeBlockView'
import { isSafeHttpUrl } from './url'
import { useMentionName, useResolverVersion, useRichTextEnv } from './env'
import { LinkView, onPlainClick } from './InternalLink'
import { REFERENCE_MARK, referenceShown, type ObjectKind } from './reference'
import { useI18n } from '../i18n/I18nProvider'

export type DisplayNames = Readonly<Record<string, string>>

function renderMarked(text: string, marks: readonly RichTextMark[] | undefined): ReactNode {
  return (marks ?? []).reduce<ReactNode>((child, mark) => {
    switch (mark.type) {
      case 'bold':
        return <strong>{child}</strong>
      case 'italic':
        return <em>{child}</em>
      case 'strike':
        return <s>{child}</s>
      case 'code':
        return <code>{child}</code>
      case 'link':
        if (!isSafeHttpUrl(mark.attrs.href)) return child
        return <LinkView href={mark.attrs.href} text={text}>{child}</LinkView>
      default:
        return child
    }
  }, text)
}

/** A person mentioned in the text. The id is never shown: a name, a pause while it is asked for, or "Unknown user". */
function MentionView({ userId, names }: { userId: string; names?: DisplayNames }) {
  const { t } = useI18n()
  const { name, pending } = useMentionName(userId, names)
  const label = name ?? (pending ? '…' : t('mention.unknown'))
  return <span className="mention" data-mention-user={userId}>@{label}</span>
}

/**
 * A Ticket or Doc picked from `@`. Only a reader who can open it sees its current title, its mark and a link (a plain click
 * stays in the app, a new-tab click is the browser's). While it is checked, and for anything they cannot open, it shows a
 * neutral chip with no title, mark, address or link.
 */
function ReferenceView({ kind, id }: { kind: ObjectKind; id: string }) {
  const { t } = useI18n()
  const env = useRichTextEnv()
  useResolverVersion(env)
  const shown = referenceShown(env, kind, id)
  if (shown.state === 'loading') {
    return <span className="link-chip is-loading" aria-busy="true"><span className="visually-hidden">{t('reference.checking')}</span><span aria-hidden="true">…</span></span>
  }
  if (shown.state === 'unavailable' || !env) return <span className="link-chip is-unavailable">{t('reference.unavailable')}</span>
  return (
    <a
      href={shown.path}
      title={shown.title}
      className={`link-chip link-chip-${kind === 'DOC' ? 'doc' : 'ticket'}`}
      data-reference-kind={kind}
      onClick={(event) => onPlainClick(event, shown.path, env.navigate)}
    >
      <span aria-hidden="true" className="link-chip-mark">{REFERENCE_MARK[kind]}</span> <span className="link-chip-label">{shown.title}</span>
      {shown.archived ? <span>{t('mention.archived')}</span> : null}
    </a>
  )
}

function InlineView({ node, names }: { node: RichTextInline; names?: DisplayNames }) {
  if (node.type === 'mention') return <MentionView userId={node.attrs.userId} names={names} />
  if (node.type === 'reference') return <ReferenceView kind={node.attrs.kind} id={node.attrs.id} />
  return <>{renderMarked(node.text, node.marks)}</>
}

function Inlines({ nodes, names }: { nodes: readonly RichTextInline[] | undefined; names?: DisplayNames }) {
  return (
    <>
      {(nodes ?? []).map((node, index) => (
        <InlineView key={node.type === 'mention' ? node.attrs.occurrenceId : index} node={node} names={names} />
      ))}
    </>
  )
}

function textOf(nodes: readonly RichTextText[] | undefined): string {
  return (nodes ?? []).map((node) => node.text).join('')
}

function isInlineNode(node: { type?: string }): boolean {
  return node.type === 'text' || node.type === 'mention' || node.type === 'reference'
}

function Flow({ nodes, names }: { nodes: readonly unknown[] | undefined; names?: DisplayNames }) {
  const list = (nodes ?? []) as Array<{ type?: string }>
  if (list.length > 0 && list.every(isInlineNode)) {
    return <Inlines nodes={list as RichTextInline[]} names={names} />
  }
  return (
    <>
      {list.map((node, index) => (
        <BlockView key={index} block={node as RichTextBlock} names={names} />
      ))}
    </>
  )
}

function BlockView({ block, names }: { block: RichTextBlock; names?: DisplayNames }) {
  switch (block.type) {
    case 'paragraph':
      return (
        <p>
          <Inlines nodes={block.content} names={names} />
        </p>
      )
    case 'heading': {
      const level = Math.min(6, Math.max(1, block.attrs?.level ?? 1))
      return createElement(`h${String(level)}`, null, <Inlines nodes={block.content} names={names} />)
    }
    case 'blockquote':
      return (
        <blockquote>
          <Flow nodes={block.content} names={names} />
        </blockquote>
      )
    case 'bulletList':
      return (
        <ul>
          {(block.content ?? []).map((item, index) => (
            <li key={index}>
              <Flow nodes={item.content} names={names} />
            </li>
          ))}
        </ul>
      )
    case 'orderedList':
      return (
        <ol>
          {(block.content ?? []).map((item, index) => (
            <li key={index}>
              <Flow nodes={item.content} names={names} />
            </li>
          ))}
        </ol>
      )
    case 'codeBlock':
      return <CodeBlockView language={block.attrs?.language ?? null} text={textOf(block.content)} />
    default:
      return null
  }
}

export function RichTextView({ doc, names }: { doc: RichTextDoc; names?: DisplayNames }) {
  if (doc.type !== 'doc' || !Array.isArray(doc.content)) return null
  return (
    <div className="rich-text">
      {doc.content.map((block, index) => (
        <BlockView key={index} block={block} names={names} />
      ))}
    </div>
  )
}
