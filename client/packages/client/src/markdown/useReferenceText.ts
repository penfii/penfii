import { useCallback } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import { useResolverVersion, useRichTextEnv } from './env'
import { referenceShown } from './referenceTarget'

/** The text a Ticket or Doc reference stands for in plain text. The id is never written out. */
export type ReferenceText = (kind: 'TICKET' | 'DOC', id: string) => string

/**
 * How a Ticket or Doc reference reads in plain text for this reader: `url` (copying a message) gives the address of one
 * they can open, `title` (a quote) its title; one they cannot open, or one still being checked, reads as neutral words and
 * never as its id or address.
 */
export function useReferenceText(as: 'url' | 'title'): ReferenceText {
  const { t } = useI18n()
  const env = useRichTextEnv()
  useResolverVersion(env)
  const version = env?.resolver.getVersion() ?? 0
  return useCallback(
    (kind, id) => {
      const shown = referenceShown(env, kind, id)
      if (shown.state === 'loading') return t('reference.checking')
      if (shown.state === 'unavailable') return t('reference.unavailable')
      return as === 'url' ? new URL(shown.path, window.location.origin).toString() : shown.title
    },
    // A new version means answers arrived: a new callback makes callers read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [env, t, as, version],
  )
}
