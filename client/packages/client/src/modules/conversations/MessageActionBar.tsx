import { Link } from 'react-router'
import type { ReactNode } from 'react'
import { BookmarkIcon, MoreIcon, ReactionAddIcon, ThreadIcon } from '../../design/icons'
import { useI18n } from '../../i18n/I18nProvider'
import { MenuEntries, useBarTip, useRovingBar, type MenuEntry } from './messageActions'
import { REPLY_FOCUS_STATE } from './messageHref'
import type { useActionMenu } from './useActionMenu'

/** The bar a message row shows to a pointer or the keyboard: react, reply in thread, later, more. */
export function MessageActionBar({ hidden, menu, tabbable, reactions, thread, onLater, entries }: {
  /** Not drawn, but kept mounted: which control is the Tab stop is remembered while an edit is open. */
  hidden: boolean
  menu: ReturnType<typeof useActionMenu>
  tabbable: boolean
  /** The choice of reactions, or `null` where one cannot react. */
  reactions: ((after?: (byKeyboard: boolean) => void) => ReactNode) | null
  thread?: { href: string; active: boolean }
  onLater: () => void
  entries: MenuEntry[]
}) {
  const { t } = useI18n()
  const reacts = reactions === null ? 0 : 1
  const replies = thread ? 1 : 0
  const roving = useRovingBar(tabbable, 2 + reacts + replies)
  const barTip = useBarTip(roving.bar)
  const replyLabel = t('message.replyInThread')
  if (hidden) return null
  return (
    <div
      className="hover-actions"
      role="toolbar"
      aria-label={t('message.barLabel')}
      ref={roving.bar}
      onKeyDown={roving.onKeyDown}
      onFocus={(event) => { roving.onFocus(event); barTip.handlers.onFocus(event) }}
      onBlur={barTip.handlers.onBlur}
      onPointerOver={barTip.handlers.onPointerOver}
      onPointerLeave={barTip.handlers.onPointerLeave}
      onClick={barTip.handlers.onClick}
    >
      {reactions === null ? null : (
        <>
          <span className="bar-react">
            <button
              type="button"
              ref={menu.reactRef}
              className="bar-button"
              data-bar-item
              data-tip={t('message.react')}
              tabIndex={roving.tabIndexOf(0)}
              aria-label={t('message.react')}
              aria-haspopup="true"
              aria-expanded={menu.pickerOpen}
              onClick={() => menu.setPickerOpen((open) => !open)}
              onKeyDown={(event) => { if (event.key === 'Escape' && menu.pickerOpen) { event.stopPropagation(); menu.setPickerOpen(false) } }}
            >
              <ReactionAddIcon />
            </button>
            {menu.pickerOpen ? (
              // Escape here closes the picker only, not the thread around it.
              <div className="reaction-popover" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); menu.closePicker(true) } }}>{reactions(menu.closePicker)}</div>
            ) : null}
          </span>
          <span className="bar-divider" aria-hidden="true" />
        </>
      )}
      {thread ? (
        <Link
          className="bar-button bar-reply thread-open"
          to={thread.href}
          state={{ [REPLY_FOCUS_STATE]: true }}
          data-bar-item
          data-tip={replyLabel}
          tabIndex={roving.tabIndexOf(reacts)}
          aria-label={replyLabel}
          aria-current={thread.active ? 'page' : undefined}
        >
          <ThreadIcon />
          <span aria-hidden="true">{t('message.replyShort')}</span>
        </Link>
      ) : null}
      <button type="button" className="bar-button hover-later" data-bar-item data-tip={t('saved.later.addMessage')} tabIndex={roving.tabIndexOf(reacts + replies)} aria-label={t('saved.later.addMessage')} onClick={onLater}>
        <BookmarkIcon />
      </button>
      <button
        type="button"
        className="bar-button more-toggle"
        ref={menu.toggleRef}
        data-bar-item
        data-tip={t('message.more')}
        tabIndex={roving.tabIndexOf(reacts + replies + 1)}
        aria-haspopup="menu"
        aria-expanded={menu.more}
        aria-label={t('message.more')}
        onClick={() => menu.setMore((current) => !current)}
      >
        <MoreIcon />
      </button>
      {barTip.tip ? <span className="bar-tip" aria-hidden="true" data-end={barTip.tip.end ? '' : undefined} style={barTip.tip.end ? undefined : { left: barTip.tip.left }}>{barTip.tip.text}</span> : null}
      {menu.more ? (
        <div
          className="hover-menu"
          role="menu"
          aria-label={t('message.more')}
          ref={menu.menuRef}
          onKeyDown={menu.onMenuKey}
          // An item chosen by keyboard goes away with the menu: the menu's button takes the focus before the item's action,
          // so that what the action opens has a place to give it back to (a mouse click moves nothing).
          onClickCapture={(event) => { if (event.detail === 0) menu.toggleRef.current?.focus({ preventScroll: true }) }}
        >
          <MenuEntries entries={entries} />
        </div>
      ) : null}
    </div>
  )
}
