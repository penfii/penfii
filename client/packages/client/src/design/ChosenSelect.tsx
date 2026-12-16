import { useState, type SelectHTMLAttributes } from 'react'
import { useI18n } from '../i18n/I18nProvider'
import { useChosenSelect } from './useChosenSelect'

/**
 * A native select whose value is saved as soon as the person chooses it, and only then: browsing a closed select with the
 * arrow keys or by typing saves nothing until Enter or leaving it (see `useChosenSelect`, X2-08). While a browsed value is
 * shown and not saved, a note next to it says so: a role that looks changed must not be taken for one that is.
 *
 * `holdChosen` (for a caller that starts its save as soon as the value is chosen): the chosen value stays shown during the save,
 * and a refusal puts the saved one back in the same update as its message (SEL-2). A handler that returns the save's promise
 * says exactly when it ends; otherwise the caller's `disabled` says it (and a save that is over before it was ever rendered
 * busy ends the hold one timer tick after the choice). A caller that may still
 * ask first (a confirmation that can be dismissed) leaves it off: the saved value is then shown at once.
 *
 * Callers disable it while a save runs. A disabled element loses the focus, so while it has the focus it stays enabled,
 * marked aria-disabled, and takes no change until the save is done: the person stays where they chose.
 */
export function ChosenSelect({ value, onChoose, disabled, holdChosen, ...rest }: Omit<SelectHTMLAttributes<HTMLSelectElement>, 'value' | 'onChange' | 'onKeyDown' | 'onKeyUp' | 'onBlur' | 'onPointerDown'> & { value: string; holdChosen?: boolean; onChoose: (value: string) => void | Promise<unknown> }) {
  const { t } = useI18n()
  const { props, pending } = useChosenSelect(value, onChoose, holdChosen ? Boolean(disabled) : undefined)
  const [focused, setFocused] = useState(false)
  const held = Boolean(disabled) && focused
  return (
    <>
      <select
        {...rest}
        {...props}
        disabled={disabled && !held}
        aria-disabled={held || undefined}
        onFocus={(event) => { setFocused(true); rest.onFocus?.(event) }}
        onBlur={() => { setFocused(false); props.onBlur() }}
        onKeyDown={(event) => { if (held && event.key !== 'Tab') event.preventDefault(); else props.onKeyDown(event) }}
        onKeyUp={(event) => { if (!held) props.onKeyUp(event) }}
        onPointerDown={(event) => { if (held) event.preventDefault(); else props.onPointerDown() }}
        onChange={(event) => { if (!held) props.onChange(event) }}
      />
      <span className="chosen-select-note" role="status">{pending ? t('select.pendingSave') : ''}</span>
    </>
  )
}
