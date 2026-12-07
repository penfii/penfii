import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Button } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'

/** Writes `text` to the clipboard. `false` when the browser refused (permission denied, no focus). */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

/**
 * What a person sees when the browser refused a clipboard write: the value, already selected, so they
 * can copy it by hand. This answers a permission refusal in a supported browser; it does not stand in
 * for the clipboard API where the page is not a secure context (the app does not open there).
 */
export function CopyFallback({ value, onClose }: { value: string; onClose?: () => void }) {
  const { t } = useI18n()
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    field.current?.focus()
    field.current?.select()
  }, [value])
  return (
    <div className="copy-fallback" role="group" aria-label={t('copy.fallback.label')}>
      <p className="hint">{t('copy.fallback.hint')}</p>
      <textarea
        ref={field}
        readOnly
        rows={Math.min(6, Math.max(1, value.split('\n').length))}
        aria-label={t('copy.fallback.label')}
        value={value}
        onFocus={(event) => event.currentTarget.select()}
      />
      {onClose ? <Button type="button" variant="secondary" onClick={onClose}>{t('copy.fallback.close')}</Button> : null}
    </div>
  )
}

/**
 * Copies a value, and when the browser refuses shows `fallback` for the caller to render next to the
 * control: the same pattern wherever the app copies something.
 */
export function useClipboardCopy(): { copy: (text: string) => Promise<boolean>; fallback: ReactNode } {
  const [refused, setRefused] = useState<string | null>(null)
  const copy = useCallback(async (text: string) => {
    const copied = await writeClipboard(text)
    setRefused(copied ? null : text)
    return copied
  }, [])
  const fallback = refused === null ? null : <CopyFallback value={refused} onClose={() => setRefused(null)} />
  return { copy, fallback }
}
