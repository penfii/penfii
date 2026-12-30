import type { SearchResult } from '@penfii/contracts'
import { formatDate, formatMessageTime } from '../../format'
import type { useI18n } from '../../i18n/I18nProvider'

export type I18nValue = ReturnType<typeof useI18n>

/** A day for what was made or changed: the time today, else the date (with the year when it is another one). */
function day(iso: string, locale: string, now: Date): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  if (date.toDateString() === now.toDateString()) return formatMessageTime(iso, locale, now)
  return formatDate(locale, { month: 'short', day: 'numeric', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) }, date)
}

/** A Space hit says what it is: the Channel, the Project or the Team. */
export function kindLabel(t: I18nValue['t'], result: SearchResult): string {
  const spaceKind = result.kind === 'space' ? result.fields.spaceKind : null
  return spaceKind === 'PROJECT' || spaceKind === 'TEAM' || spaceKind === 'CHANNEL' ? t(`search2.kind.space.${spaceKind}`) : t(`search2.kind.${result.kind}`)
}

/** A DM by the names of the others in it, or "DM" when there is none to name (a conversation with oneself). */
function dmOf(result: SearchResult): string {
  const names = result.fields.dmWith
  return Array.isArray(names) && names.length > 0 ? names.join(', ') : 'DM'
}

/** The conversation of a message hit: `#channel`, or who the DM is with; empty when the answer does not say. */
function conversationOf(result: SearchResult): string {
  if (result.subtitle) return `#${result.subtitle}`
  const kind = result.fields.conversationKind
  return typeof kind === 'string' && kind !== 'CHANNEL' ? dmOf(result) : ''
}

/** The name of the one place a file hit opens: its channel, its DM, its Ticket or its Doc. */
function placeOf(result: SearchResult): string {
  const { conversationKind, placeName } = result.fields
  if (conversationKind === 'DM') return dmOf(result)
  if (typeof placeName !== 'string') return ''
  return conversationKind === 'CHANNEL' ? `#${placeName}` : placeName
}

/**
 * Where, who and when of a hit (PFI-362), in that order, from the answer itself and the Project list already read.
 * What is not known is left out. A Space has none: its kind chip says enough.
 */
export function resultMeta(result: SearchResult, { t, locale }: Pick<I18nValue, 't' | 'locale'>, projects: ReadonlyArray<{ id: string; name: string }>, now = new Date()): string[] {
  const text = (key: string) => (typeof result.fields[key] === 'string' ? (result.fields[key] as string) : '')
  const parts = (): string[] => {
    switch (result.kind) {
      case 'ticket':
        // The server's subtitle is "KEY · Project".
        return [result.subtitle ?? '', result.createdAt ? t('search2.meta.created', { date: day(result.createdAt, locale, now) }) : '']
      case 'doc':
        return [
          result.fields.projectId === null ? t('search2.meta.workspaceDoc') : (projects.find((project) => project.id === result.fields.projectId)?.name ?? ''),
          text('authorName') || (result.subtitle ?? ''),
          text('updatedAt') ? t('search2.meta.updated', { date: day(text('updatedAt'), locale, now) }) : '',
        ]
      case 'message':
        return [conversationOf(result), result.createdAt ? formatMessageTime(result.createdAt, locale, now) : '']
      case 'file':
        return [result.subtitle ?? '', result.createdAt ? day(result.createdAt, locale, now) : '', placeOf(result)]
      case 'view': {
        if (result.subtitle === 'PERSONAL') return [t('search2.meta.view.PERSONAL')]
        const target = text('targetKind')
        return result.subtitle === 'PROJECT' ? [t(target === 'TEAM' ? 'search2.meta.view.TEAM' : target === 'WORKSPACE' ? 'search2.meta.view.WORKSPACE' : 'search2.meta.view.PROJECT')] : []
      }
      // A Space's kind chip says it all; a person's row is drawn by the directory.
      case 'space':
      case 'person':
        return []
    }
  }
  return parts().filter((part) => part !== '')
}

/** The quick jump's row of a hit: what it says first, and a second line that begins with the kind. */
export function paletteRow(result: SearchResult, i18n: Pick<I18nValue, 't' | 'locale'>, projects: ReadonlyArray<{ id: string; name: string }>): { label: string; hint: string } {
  const { t } = i18n
  const kind = kindLabel(t, result)
  const join = (...parts: string[]) => parts.filter(Boolean).join(' · ')
  switch (result.kind) {
    case 'message':
      // A message is chosen by what it says; its sender and place follow.
      return { label: result.snippet.map((segment) => segment.text).join('') || result.title, hint: join(kind, result.title, conversationOf(result)) }
    case 'person':
      return { label: result.title, hint: join(kind, t('search2.meta.sendMessage')) }
    case 'doc': {
      const place = result.fields.projectId === null ? t('search2.meta.workspaceDoc') : projects.find((project) => project.id === result.fields.projectId)?.name
      return { label: result.title, hint: join(kind, place ?? '') }
    }
    case 'ticket':
      return { label: result.title, hint: join(kind, result.subtitle ?? '') }
    case 'file':
    case 'space':
    case 'view':
      return { label: result.title, hint: join(kind, ...resultMeta(result, i18n, projects).slice(0, 1)) }
  }
}
