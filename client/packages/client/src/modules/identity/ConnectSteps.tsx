import { useI18n } from '../../i18n/I18nProvider'
import './connect.css'

const STEPS = ['consent.step.login', 'consent.step.review', 'consent.step.return'] as const

/** Where a person is in connecting an app: signing in, reviewing access, going back to the app. */
export function ConnectSteps({ current }: { current: 1 | 2 | 3 }) {
  const { t } = useI18n()
  return (
    <ol className="connect-steps" aria-label={t('consent.steps')}>
      {STEPS.map((key, index) => {
        const step = index + 1
        const state = step < current ? 'done' : step === current ? 'current' : 'next'
        return (
          <li key={key} data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
            <span className="connect-step-mark" aria-hidden="true">{state === 'done' ? '✓' : step}</span>
            {state === 'done' ? (
              <span className="connect-step-label">
                <span aria-hidden="true">{t(key)}</span>
                <span className="visually-hidden">{t('consent.stepDone', { step: t(key) })}</span>
              </span>
            ) : (
              <span className="connect-step-label">{t(key)}</span>
            )}
          </li>
        )
      })}
    </ol>
  )
}
