import { useI18n } from '../../i18n/I18nProvider'
import { useCallback } from 'react'
import { useMarkdownExcerpt } from './chatMarkdown'
import { useEnvRefResolver } from '../../markdown/envResolver'
import type { ParsedRef } from '../../markdown/reference'

export function MessageReference({
  name,
  message,
  onOpen,
}: {
  name: string
  message: { deleted: boolean; bodyMd: string | null } | null
  onOpen?: () => void
}) {
  const { t } = useI18n()
  const source = message?.bodyMd
  const missing = !message || message.deleted || source == null
  // One line of the quoted message by the shared excerpt rules, syntax stripped and nothing hidden, with the people, Tickets
  // and Docs this reader may see named (L23); the others stay `@` and `#`.
  const resolve = useEnvRefResolver()
  const label = useCallback((ref: ParsedRef) => {
    const answer = resolve(ref)
    return answer.state === 'ok' ? answer.label : undefined
  }, [resolve])
  const excerpt = useMarkdownExcerpt(message?.deleted ? null : source, 80, label)
  const short = source == null || message?.deleted ? t('message.deleted') : excerpt
  const body = (
    <>
      <span className="reference-name">↳ {missing ? t('message.deleted') : name}</span>
      {missing ? null : <span className="reference-text">{short}</span>}
    </>
  )
  if (!onOpen) return <div className={missing ? 'reference missing' : 'reference'}>{body}</div>
  return (
    <button type="button" className={missing ? 'reference missing' : 'reference'} onClick={onOpen}>
      {body}
    </button>
  )
}
