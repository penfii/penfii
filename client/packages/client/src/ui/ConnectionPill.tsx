import { useId, useState, type CSSProperties } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import { useConnectionState, type ConnectionState } from '../realtime/connectionStatus'
import './connectionPill.css'

type Shown = Exclude<ConnectionState, 'ok'>

const WORDS = {
  offline: ['connection.offline', 'connection.offlineDetail'],
  reconnecting: ['connection.reconnecting', 'connection.reconnectingDetail'],
  restored: ['connection.restored', 'connection.restoredDetail'],
} as const

const PATHS: Record<Shown, string> = {
  offline: 'M3 3l18 18M8.5 16.4a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 5-2.8M19 12.9a10 10 0 0 0-3-2.1M12 20h.01',
  reconnecting: 'M20 11a8 8 0 0 0-14-4L4 9M4 4v5h5M4 13a8 8 0 0 0 14 4l2-2M20 20v-5h-5',
  restored: 'M5 12l5 5L20 7',
}

/** Where the sentence is drawn: beside a pill at the left edge (the desktop rail), below one in a top bar. Fixed, so no scrolling parent cuts it off. */
function place(pill: HTMLElement): CSSProperties {
  const rect = pill.getBoundingClientRect()
  return rect.left < 100 && rect.top > 100
    ? { left: rect.right + 8, bottom: window.innerHeight - rect.bottom }
    : { top: rect.bottom + 8, right: Math.max(8, window.innerWidth - rect.right) }
}

/** The one place that says the app is offline, reconnecting or connected again. It takes no focus and cannot be dismissed. */
export function ConnectionPill({ iconOnly = false }: { iconOnly?: boolean }) {
  const { t } = useI18n()
  const state = useConnectionState()
  const id = useId()
  const [at, setAt] = useState<CSSProperties | null>(null)
  const words = state === 'ok' ? null : WORDS[state]
  return (
    <>
      {/* Always there, so that a screen reader hears each change once. */}
      <span className="visually-hidden" role="status">{words ? t(words[1]) : ''}</span>
      {words && state !== 'ok' ? (
        <span className={`connection-pill is-${state}${iconOnly ? ' is-icon' : ''}`}>
          <button type="button" aria-describedby={id}
            onMouseEnter={(event) => setAt(place(event.currentTarget))} onMouseLeave={() => setAt(null)}
            onFocus={(event) => setAt(place(event.currentTarget))} onBlur={() => setAt(null)}
            onClick={(event) => setAt(place(event.currentTarget))}
            onKeyDown={(event) => {
              if (event.key !== 'Escape' || !at) return
              event.stopPropagation()
              setAt(null)
            }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[state]} /></svg>
            <span className={iconOnly ? 'visually-hidden' : undefined}>{t(words[0])}</span>
          </button>
          <span id={id} role="tooltip" className="connection-detail" style={at ?? undefined} hidden={!at}>{t(words[1])}</span>
        </span>
      ) : null}
    </>
  )
}
