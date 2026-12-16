import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import { useClipboardCopy } from '../ui/clipboard'
import { codeLanguageLabel } from './codeLabel'
import { highlightCode, type HighlightTheme, type HighlightToken } from './highlight'

export const CODE_COPY_RESET_MS = 1600

type CopyState = 'idle' | 'copied' | 'failed'

function useHighlightTheme(): HighlightTheme {
  const [theme, setTheme] = useState<HighlightTheme>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  )
  useEffect(() => {
    const root = document.documentElement
    const sync = () => setTheme(root.dataset.theme === 'dark' ? 'dark' : 'light')
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return theme
}

/** `place`: attributes for the outer element (the source place of a top-level block, CC-12b). */
export function CodeBlockView({ language, text, place }: { language: string | null; text: string; place?: Record<string, string> }) {
  const { t } = useI18n()
  const theme = useHighlightTheme()
  const [lines, setLines] = useState<HighlightToken[][] | null>(null)
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const clipboard = useClipboardCopy()
  const resetTimer = useRef<number | null>(null)
  const label = codeLanguageLabel(language)
  const content = useRef<HTMLDivElement>(null)
  const [scrolls, setScrolls] = useState(false)
  // Only a block that scrolls (a line wider than the page, or more lines than its height) is a place of its own for the
  // keyboard; a short one is not one more Tab stop.
  useEffect(() => {
    const el = content.current
    if (!el) return
    const measure = () => setScrolls(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    return () => watch.disconnect()
  }, [text, lines])

  useEffect(() => {
    // A block that is gone (or now shows other text) stops its highlighting between two slices.
    const work = new AbortController()
    setLines(null)
    void highlightCode(text, language, theme, work.signal).then((next) => {
      if (!work.signal.aborted) setLines(next)
    })
    return () => work.abort()
  }, [text, language, theme])

  useEffect(() => () => {
    if (resetTimer.current != null) window.clearTimeout(resetTimer.current)
  }, [])

  function scheduleReset() {
    if (resetTimer.current != null) window.clearTimeout(resetTimer.current)
    resetTimer.current = window.setTimeout(() => {
      resetTimer.current = null
      setCopyState('idle')
    }, CODE_COPY_RESET_MS)
  }

  async function copy() {
    const copied = await clipboard.copy(text)
    setCopyState(copied ? 'copied' : 'failed')
    scheduleReset()
  }

  const copyLabel = copyState === 'copied'
    ? t('code.copied')
    : copyState === 'failed'
      ? t('code.copyFailed')
      : t('code.copy')

  return (
    <div className="code-block" {...place}>
      <div className="code-block-header">
        {label ? <span className="code-language">{label}</span> : null}
        <button
          type="button"
          className="code-copy"
          data-state={copyState}
          aria-live="polite"
          onClick={() => void copy()}
        >
          {copyLabel}
        </button>
      </div>
      {/* A long line or a tall block scrolls this: then, and only then, the keyboard has to reach and scroll it (axe: scrollable-region-focusable). */}
      <div ref={content} className="code-block-content" {...(scrolls ? { role: 'region', tabIndex: 0, 'aria-label': t('markdown.code') } : {})}>
        <pre>
          <code>
            {lines
              ? lines.map((line, index) => (
                  <span key={index}>
                    {index > 0 ? '\n' : null}
                    {line.map((token, tokenIndex) =>
                      token.color ? (
                        <span key={tokenIndex} style={{ color: token.color }}>
                          {token.text}
                        </span>
                      ) : (
                        token.text
                      ),
                    )}
                  </span>
                ))
              : text}
          </code>
        </pre>
      </div>
      {clipboard.fallback}
    </div>
  )
}
