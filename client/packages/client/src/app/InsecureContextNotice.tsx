import { useI18n } from '../i18n/I18nProvider'

/** Where the operator reads how to put Penfii behind HTTPS. */
export const HTTPS_GUIDE_URL = 'https://github.com/penfii/penfii/blob/main/docs/self-hosting.md#network-and-tls'

/**
 * Whether the browser treats this page as a secure context: HTTPS, or `localhost`, `127.0.0.1` and
 * `[::1]`. Penfii needs the browser APIs only a secure context has (`crypto.randomUUID`,
 * `navigator.clipboard`, Service Worker), so it opens only here. This decides what the browser may do;
 * it is not a transport guarantee (that is the server's and the proxy's job).
 */
export function isSecureBrowserContext(scope: Pick<Window, 'isSecureContext'> = window): boolean {
  return scope.isSecureContext === true
}

/**
 * Shown instead of the app, before sign-in, where the page is not a secure context. It reads nothing
 * from the server and sends nothing, so no write can start from here.
 */
export function InsecureContextNotice() {
  const { t } = useI18n()
  return (
    <main className="insecure-context" role="alert">
      <h1>{t('secure.title')}</h1>
      <p>{t('secure.body')}</p>
      <p className="hint">{t('secure.current', { origin: window.location.origin })}</p>
      <h2>{t('secure.supported.title')}</h2>
      <ul>
        <li>{t('secure.supported.https')}</li>
        <li>{t('secure.supported.loopback')}</li>
        <li>{t('secure.supported.proxy')}</li>
      </ul>
      <h2>{t('secure.operator.title')}</h2>
      <p>{t('secure.operator.body')}</p>
      <p><a href={HTTPS_GUIDE_URL} target="_blank" rel="noreferrer noopener">{t('secure.docs')}</a></p>
    </main>
  )
}
