import { Component, useEffect, useState, type ReactNode } from 'react'
import { hasOpenEdits } from '../app/openEdits'
import { Button } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'

/** How long the server may take to say what it serves now. */
const PROBE_MS = 5000

/** The entry script of a built page: its name changes with every build. A page with none (the development server) has nothing to compare. */
function entryOf(page: Document): string | null {
  for (const script of page.querySelectorAll('script[type="module"][src]')) {
    const path = new URL(script.getAttribute('src')!, window.location.href).pathname
    if (path.startsWith('/assets/')) return path
  }
  return null
}

/**
 * Why a screen may have failed: the server now serves another build (`updated`), or it could not be asked (`unreachable`: no answer,
 * a refusal, or a page without the script, such as a sign-in proxy's). `null`: the same build, or not yet known.
 */
function useBuildState(): 'updated' | 'unreachable' | null {
  const [state, setState] = useState<'updated' | 'unreachable' | null>(null)
  useEffect(() => {
    const running = entryOf(document)
    if (!running) return undefined
    const control = new AbortController()
    const timer = setTimeout(() => control.abort(), PROBE_MS)
    let live = true
    void (async () => {
      try {
        const answer = await fetch('/', { cache: 'no-store', signal: control.signal })
        const served = answer.ok ? entryOf(new DOMParser().parseFromString(await answer.text(), 'text/html')) : null
        if (live && served !== running) setState(served ? 'updated' : 'unreachable')
      } catch {
        if (live) setState('unreachable')
      }
    })()
    return () => {
      live = false
      clearTimeout(timer)
      control.abort()
    }
  }, [])
  return state
}

/**
 * What the person sees when a screen cannot be drawn; the page reload starts every screen again. Nothing reloads by itself: what
 * is typed elsewhere on the page would go with it.
 */
export function RenderFailure() {
  const { t } = useI18n()
  const build = useBuildState()
  const [warned, setWarned] = useState(false)
  return (
    <div className="render-failure" role="alert" data-state="error">
      <p>{t(build === 'updated' ? 'app.updated' : build === 'unreachable' ? 'app.unreachable' : 'app.renderError')}</p>
      {warned ? <p>{t('app.reloadUnsaved')}</p> : null}
      <Button type="button" onClick={() => { if (!warned && hasOpenEdits()) setWarned(true); else window.location.reload() }}>{t(warned ? 'app.reloadAnyway' : 'app.reload')}</Button>
    </div>
  )
}

/**
 * Keeps a failing screen (a render error, or a page chunk that did not load) from taking the rest of the shell with it:
 * the navigation stays, and going to another screen (`resetKey`) tries again. `fallback` is for a place with a frame and a close
 * button of its own, which must stay.
 */
export class RenderBoundary extends Component<{ children: ReactNode; resetKey: string; fallback?: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  override componentDidUpdate(previous: { resetKey: string }) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false })
  }

  override render() {
    return this.state.failed ? this.props.fallback ?? <RenderFailure /> : this.props.children
  }
}
