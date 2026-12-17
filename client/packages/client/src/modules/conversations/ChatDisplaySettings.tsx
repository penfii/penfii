import type { ReactNode } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { CHAT_DENSITIES, SEND_KEYS, useChatDensity, useSendKey } from './chatPreferences'

/** A group of radios that applies at once; the description under each choice says what it does. */
function Choice<T extends string>({ name, legend, values, value, onChange, label, hint }: {
  name: string
  legend: string
  values: readonly T[]
  value: T
  onChange: (next: T) => void
  label: (value: T) => ReactNode
  hint: (value: T) => string
}) {
  return (
    <fieldset className="chat-choice">
      <legend>{legend}</legend>
      {values.map((option) => (
        <label key={option} className="chat-choice-row">
          <input type="radio" name={name} checked={value === option} onChange={() => onChange(option)} />
          <span>
            <span className="chat-choice-label">{label(option)}</span>
            <span className="hint">{hint(option)}</span>
          </span>
        </label>
      ))}
    </fieldset>
  )
}

/** Settings › Appearance, below the language and the theme: how chat looks (PFI-162) and which key sends (PFI-161). Both are kept in this browser. */
export function ChatDisplaySettings() {
  const { t } = useI18n()
  const [density, setDensity] = useChatDensity()
  const [sendKey, setSendKey] = useSendKey()
  return (
    <>
      <Choice
        name="chat-density"
        legend={t('appearance.chat.density')}
        values={CHAT_DENSITIES}
        value={density}
        onChange={setDensity}
        label={(value) => t(value === 'basic' ? 'appearance.chat.density.basic' : 'appearance.chat.density.compact')}
        hint={(value) => t(value === 'basic' ? 'appearance.chat.density.basicHint' : 'appearance.chat.density.compactHint')}
      />
      <Choice
        name="chat-send-key"
        legend={t('appearance.chat.send')}
        values={SEND_KEYS}
        value={sendKey}
        onChange={setSendKey}
        label={(value) => t(value === 'enter' ? 'appearance.chat.send.enter' : 'appearance.chat.send.modEnter')}
        hint={(value) => t(value === 'enter' ? 'appearance.chat.send.enterHint' : 'appearance.chat.send.modEnterHint')}
      />
    </>
  )
}
