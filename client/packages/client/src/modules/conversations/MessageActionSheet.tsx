import { Link } from 'react-router'
import type { ReactNode } from 'react'
import { BookmarkIcon, ThreadIcon } from '../../design/icons'
import { Sheet } from '../../design/Sheet'
import { useI18n } from '../../i18n/I18nProvider'
import { MenuEntries, type MenuEntry } from './messageActions'
import { REPLY_FOCUS_STATE } from './messageHref'

/** The same actions on a phone, as a bottom sheet. */
export function MessageActionSheet({ onClose, reactions, threadHref, onLater, entries }: {
  onClose: () => void
  reactions: ReactNode
  threadHref?: string
  onLater: () => void
  entries: MenuEntry[]
}) {
  const { t } = useI18n()
  return (
        <Sheet open title={t('message.more')} onClose={onClose}>
          {reactions === null ? null : <div className="m-sheet-reactions">{reactions}</div>}
          <div className="m-sheet-menu" role="menu" aria-label={t('message.more')}>
            {threadHref ? (
              <Link role="menuitem" to={threadHref} state={{ [REPLY_FOCUS_STATE]: true }} onClick={() => onClose()}><span className="menu-icon" aria-hidden="true"><ThreadIcon /></span><span>{t('message.replyShort')}</span></Link>
            ) : null}
            <button type="button" role="menuitem" onClick={onLater}><span className="menu-icon" aria-hidden="true"><BookmarkIcon /></span><span>{t('saved.later.addMessage')}</span></button>
            <hr className="menu-separator" />
            <MenuEntries entries={entries} />
          </div>
        </Sheet>
  )
}
