import { useRef, useState, type MouseEvent } from 'react'
import { notify } from '../../design/notices'
import { DownloadIcon } from '../../design/icons'
import { useI18n } from '../../i18n/I18nProvider'

/** How long the check before a download may take. */
export const DOWNLOAD_CHECK_MS = 15_000

/**
 * Asks for the first byte of the file before the browser's own download starts, so a file the server cannot serve right
 * now (storage not answering, no longer allowed, gone) is told here, with a way to try again, instead of ending as a
 * failed entry in the browser's download list that the page cannot see. The answer to this request is not a promise
 * about the download that follows: it is a separate request and can still fail, which only the browser shows. An empty
 * file answers 416 to a range and is let through. The body is cancelled unread.
 */
export async function checkDownload(href: string, signal: AbortSignal): Promise<'ok' | 'busy' | 'failed'> {
  try {
    const response = await fetch(href, { headers: { Range: 'bytes=0-0' }, credentials: 'same-origin', signal })
    void response.body?.cancel().catch(() => undefined)
    if (response.ok || response.status === 416) return 'ok'
    return response.status === 503 ? 'busy' : 'failed'
  } catch {
    return 'failed'
  }
}

/** A download link. A plain click checks first; a new-tab click, a context menu or a keyboard "save link as" is the browser's own. */
export function DownloadLink({ href, name }: { href: string; name: string }) {
  const { t } = useI18n()
  const link = useRef<HTMLAnchorElement>(null)
  const go = useRef(false)
  const [checking, setChecking] = useState(false)

  async function start() {
    setChecking(true)
    const stop = new AbortController()
    const timer = window.setTimeout(() => stop.abort(), DOWNLOAD_CHECK_MS)
    const result = await checkDownload(href, stop.signal)
    window.clearTimeout(timer)
    setChecking(false)
    if (result === 'ok') {
      // The browser's own download, which is the request that counts.
      go.current = true
      link.current?.click()
      go.current = false
      return
    }
    notify({
      kind: 'error',
      message: result === 'busy' ? t('composer.downloadBusy') : t('composer.downloadFailed'),
      action: { label: t('composer.downloadRetry'), run: () => void start() },
    })
  }

  function onClick(event: MouseEvent<HTMLAnchorElement>) {
    if (go.current || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (!checking) void start()
  }

  return (
    <a
      ref={link}
      className="attachment-action"
      href={href}
      download={name}
      aria-label={`${t('composer.download')}: ${name}`}
      aria-busy={checking}
      title={checking ? t('composer.downloadChecking') : t('composer.download')}
      onClick={onClick}
    >
      <DownloadIcon />
    </a>
  )
}
