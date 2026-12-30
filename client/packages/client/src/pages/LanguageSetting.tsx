import { useId } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Me } from '@penfii/contracts'
import { api } from '../api'
import { queries } from '../data/queries'
import { Button } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'
import type { Locale } from '../i18n/messages'
import { noAnswer } from '../ui/lostAnswer'

const LANGUAGES = [['ko-KR', 'locale.ko'], ['en-US', 'locale.en']] as const

/**
 * The language of this screen, and of the person's e-mail and push (PFI-358). Choosing a language here sets both;
 * what the browser already had is never sent by itself, for on a shared computer it may be another person's choice.
 */
export function LanguageSetting() {
  const { t, locale, setLocale } = useI18n()
  const client = useQueryClient()
  const name = useId()
  // Read again each time the screen opens: it can have been changed elsewhere, and an answer to a profile save lacks it.
  const me = useQuery({ ...queries.me(), refetchOnMount: 'always' })
  const save = useMutation({
    mutationFn: (next: Locale) => api.setMyLocale(next),
    // One write at a time, in the order chosen: side by side, the older one could be applied last.
    scope: { id: 'me-locale' },
    onSuccess: (saved) => client.setQueryData<Me>(queries.me().queryKey, (now) => (now ? { ...now, ...saved } : now)),
  })
  const sent = me.data?.notificationLocale
  const korean = (value: string) => !value.toLowerCase().startsWith('en')
  function choose(next: Locale) {
    setLocale(next)
    save.mutate(next)
  }
  return (
    <>
      <fieldset className="segments">
        <legend>{t('appearance.language')}</legend>
        <div className="segments-row">
          {LANGUAGES.map(([value, label]) => (
            <label key={value} className="segment">
              <input type="radio" name={name} checked={locale === value} onChange={() => choose(value)} />
              <span>{t(label)}</span>
            </label>
          ))}
        </div>
      </fieldset>
      {sent ? (
        <div className="row-actions">
          <span>{t('appearance.language.sent', { language: t(korean(sent) ? 'locale.ko' : 'locale.en') })}</span>
          {korean(sent) !== korean(locale) ? (
            <Button type="button" variant="secondary" disabled={save.isPending} onClick={() => choose(locale)}>
              {t('appearance.language.use', { language: t(korean(locale) ? 'locale.ko' : 'locale.en') })}
            </Button>
          ) : null}
        </div>
      ) : null}
      {/* A write, not a read: the button above sends it again. */}
      {save.error ? <p className="form-error" role="alert">{t(noAnswer(save.error) ? 'lost.done' : 'appearance.language.failed')}</p> : null}
    </>
  )
}
