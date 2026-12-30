import { useId, type ChangeEvent } from 'react'
import { Button } from '../design/ui'
import { notify } from '../design/notices'
import { CONTENT_SIZES, DENSITIES, DISPLAY_DEFAULT, UI_SIZES, readDisplay, saveDisplay, useDisplay, type Display } from '../design/display'
import { scrollParent } from '../modules/markdown-editor/scroll'
import { useI18n } from '../i18n/I18nProvider'

/** Every size changes with the choice: the button that was pressed stays where it was on the screen. */
function chooseInPlace(event: ChangeEvent<HTMLInputElement>, change: Partial<Display>): void {
  const input = event.currentTarget
  const before = input.getBoundingClientRect().top
  saveDisplay(change)
  const moved = input.getBoundingClientRect().top - before
  if (moved) scrollParent(input).scrollTop += moved
}

/** One setting as joined radio buttons: the arrows choose, Tab goes to the next setting, and the choice applies at once. */
function Segments<F extends keyof Display>({ field, legend, hint, values, value, label }: {
  field: F
  legend: string
  hint: string
  values: readonly Display[F][]
  value: Display[F]
  label: (value: Display[F]) => string
}) {
  const hintId = useId()
  return (
    <fieldset className="segments" aria-describedby={hintId}>
      <legend>{legend}</legend>
      <div className="segments-row">
        {values.map((option) => (
          <label key={option} className="segment">
            <input type="radio" name={`display-${field}`} checked={value === option} onChange={(event) => chooseInPlace(event, { [field]: option })} />
            <span>{label(option)}</span>
          </label>
        ))}
      </div>
      <p className="hint" id={hintId}>{hint}</p>
    </fieldset>
  )
}

/** A list row and a chat message drawn with the product's own styles; nothing in it can be pressed or takes the focus. */
function Preview() {
  const { t } = useI18n()
  const labelId = useId()
  return (
    <div className="display-preview">
      <p className="display-preview-label" id={labelId}>{t('appearance.display.preview')}</p>
      <div role="group" aria-labelledby={labelId}>
        <ul className="list-rows">
          <li className="list-row">
            <span className="list-row-open">
              <small className="ticket-key">PAY-42</small>
              <span className="list-row-title">{t('appearance.display.sample.title')}</span>
            </span>
            <span className="list-row-meta">
              <span className="badge">{t('appearance.display.sample.state')}</span>
              <span>{t('appearance.display.sample.date')}</span>
            </span>
          </li>
        </ul>
        <div className="message group-start">
          <div className="message-gutter"><span className="avatar" aria-hidden="true">{t('appearance.display.sample.initial')}</span></div>
          <div className="message-main">
            <p className="message-meta"><strong>{t('appearance.display.sample.name')}</strong> <span>{t('appearance.display.sample.time')}</span></p>
            <div className="md-body" data-density="compact">
              <p>{t('appearance.display.sample.text')} <code>retry_count</code></p>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Settings › Appearance: interface text size, content text size and density (PFI-352). */
export function DisplaySettings() {
  const { t } = useI18n()
  const display = useDisplay()
  const untouched = display.ui === DISPLAY_DEFAULT.ui && display.content === DISPLAY_DEFAULT.content && display.density === DISPLAY_DEFAULT.density
  return (
    <section className="card settings-card">
      <h2>{t('appearance.display')}</h2>
      <p className="hint">{t('appearance.display.kept')}</p>
      <Preview />
      <Segments field="ui" legend={t('appearance.display.ui')} hint={t('appearance.display.uiHint')} values={UI_SIZES} value={display.ui} label={(value) => t(`appearance.display.size.${value}`)} />
      <Segments field="content" legend={t('appearance.display.content')} hint={t('appearance.display.contentHint')} values={CONTENT_SIZES} value={display.content} label={(value) => t(`appearance.display.size.${value}`)} />
      <Segments field="density" legend={t('appearance.display.density')} hint={t('appearance.display.densityHint')} values={DENSITIES} value={display.density} label={(value) => t(`appearance.display.density.${value}`)} />
      <div className="row-actions">
        <Button
          type="button"
          variant="secondary"
          // Not `disabled`: the button that was just pressed keeps the keyboard.
          aria-disabled={untouched || undefined}
          onClick={() => {
            if (untouched) return
            const before = readDisplay()
            saveDisplay(DISPLAY_DEFAULT)
            notify({ message: t('appearance.display.resetDone'), action: { label: t('notice.undo'), run: () => saveDisplay(before) } })
          }}
        >
          {t('appearance.display.reset')}
        </Button>
      </div>
    </section>
  )
}
