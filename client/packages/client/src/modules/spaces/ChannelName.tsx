import { useId, useRef, useState } from 'react'
import type { Channel } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { useReadFields } from '../../app/useReadFields'
import { ConflictNote } from '../../design/ConflictNote'
import { focusIsLost } from '../../design/focusMain'
import { Button, Field } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { CHANNEL_NAME_MAX, channelNameProblem } from '../../shell/channelName'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { noAnswer } from '../../ui/lostAnswer'

/** A channel's name in its settings, for who may change the channel (PFI-360). A refused name stays in the box. */
export default function ChannelName({ channel, onChanged, reread }: { channel: Channel; onChanged: () => void; reread: () => Promise<unknown> }) {
  const { t } = useI18n()
  const fields = useReadFields({ name: channel.name }, (_key, value) => value.trim())
  const { name } = fields.draft
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const errorId = useId()
  const box = useRef<HTMLInputElement>(null)
  const unchanged = fields.changed.length === 0
  const clashing = fields.clashes.length > 0
  const problem = unchanged ? null : channelNameProblem(name)
  const shown = problem ? t(problem === 'blank' ? 'channel.nameRequired' : problem === 'tooLong' ? 'channel.nameTooLong' : 'channel.nameControl') : error

  async function save() {
    if (busy || clashing || unchanged || problem) return
    setBusy(true)
    setError(null)
    try {
      const next = name.trim()
      await api.updateChannel(channel.id, { name: next, expected: { name: fields.read.name } })
      fields.settle({ name: next })
      onChanged()
    } catch (caught) {
      if (isApiError(caught) && caught.code === 'version_conflict') {
        await reread()
        fields.refuse()
      } else if (isApiError(caught) && caught.code === 'channel_name_taken') setError(t('channel.nameTaken'))
      else if (isApiError(caught) && caught.code === 'validation') setError(t('channel.nameRejected'))
      else setError(t(noAnswer(caught) ? 'lost.save' : 'error.generic'))
    } finally {
      setBusy(false)
      // The button was disabled and may be gone: the focus goes to the name, unless the person has moved on meanwhile.
      if (focusIsLost()) box.current?.focus()
    }
  }

  return (
    <form className="stack" noValidate onSubmit={(event) => { event.preventDefault(); void save() }}>
      <ShortLeaveGuard active={!unchanged} />
      <Field label={t('channel.name')} limit={{ value: name, max: CHANNEL_NAME_MAX }}>
        <input ref={box} value={name} aria-invalid={shown ? true : undefined} aria-describedby={shown ? errorId : undefined} onChange={(event) => { fields.set('name', event.target.value); setError(null) }} />
      </Field>
      {shown ? <small id={errorId} className="field-error field-error-block" role="alert">{shown}</small> : null}
      {clashing ? (
        <ConflictNote
          items={[{ key: 'name', label: t('channel.name'), mine: name, latest: channel.name }]}
          onLatest={fields.useLatest}
          onMine={fields.keepMine}
        />
      ) : null}
      {fields.unexplained && !busy ? <p className="form-error" role="alert">{t('error.generic')}</p> : null}
      {unchanged ? null : <Button type="submit" disabled={busy || clashing || Boolean(problem)}>{t('channel.nameSave')}</Button>}
    </form>
  )
}
