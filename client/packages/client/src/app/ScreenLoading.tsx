import { useI18n } from '../i18n/I18nProvider'
import { useScreenLoading } from './screenLoads'
import './screenLoading.css'

/** A bar along the top while a screen is downloaded. It shows only after a moment, so a fast download draws nothing. */
export function ScreenLoading() {
  const { t } = useI18n()
  const loading = useScreenLoading()
  return loading ? <div className="screen-loading" role="status"><span className="visually-hidden">{t('loading')}</span></div> : null
}
