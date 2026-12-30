import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Team } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { useReadFields } from '../../app/useReadFields'
import { ConflictNote } from '../../design/ConflictNote'
import { Button, Field } from '../../design/ui'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { ShortMarkdownField } from '../markdown-editor/ShortField'
import { shortLength, shortText } from '../../ui/shortCount'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { focusFirstOver } from '../../ui/countedInput'
import { LABEL_MAX } from '../../ui/labelRule'
import { noAnswer } from '../../ui/lostAnswer'

/** Name and description of a Team; the description is Markdown in the short form of the shared Editor (PFI-106). */
const TEAM_DESCRIPTION_MAX_CHARS = 2000

export function TeamInfoForm({ workspaceId, team }: { workspaceId: string; team: Team }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const fields = useReadFields(
    { name: team.name, description: team.description ?? '' },
    (key, value) => (key === 'name' ? value.trim() : shortText(value)),
  )
  const { name, description } = fields.draft
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const unchanged = fields.changed.length === 0
  const clashing = fields.clashes.length > 0
  const form = useRef<HTMLFormElement>(null)
  /** The choice takes the note away: the keyboard goes back to the field it was about. */
  function chosen(choose: () => void) {
    const field = fields.clashes[0] === 'name' ? 'input' : 'textarea'
    choose()
    form.current?.querySelector<HTMLElement>(field)?.focus()
  }
  async function save() {
    if (busy || clashing || !name.trim() || unchanged || shortLength(description) > TEAM_DESCRIPTION_MAX_CHARS) return
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      // Only what was changed goes, each with the value it was changed from.
      const body: Parameters<typeof api.updateTeam>[2] = {}
      const expected: NonNullable<typeof body.expected> = {}
      if (fields.changed.includes('name')) {
        body.name = name.trim()
        expected.name = fields.read.name
      }
      if (fields.changed.includes('description')) {
        body.description = shortText(description) || null
        expected.description = fields.read.description || null
      }
      await api.updateTeam(workspaceId, team.id, { ...body, expected })
      fields.settle({
        ...(body.name === undefined ? {} : { name: body.name }),
        ...(body.description === undefined ? {} : { description: body.description ?? '' }),
      })
      await queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
      setSaved(true)
    } catch (caught) {
      if (isApiError(caught) && caught.code === 'version_conflict') {
        await queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
        fields.refuse()
      } else if (isApiError(caught) && caught.code === 'validation') setError(t('teams.descriptionTooLong'))
      else if (isApiError(caught) && caught.code === 'team_archived') setError(t('teams.error.archived'))
      else setError(t(noAnswer(caught) ? 'lost.save' : 'error.generic'))
    } finally {
      setBusy(false)
    }
  }
  // One note with one choice, directly under the first field it is about (board E3).
  const note = clashing ? (
    <ConflictNote
      items={fields.clashes.map((key) => ({ key, label: t(key === 'name' ? 'teams.rename' : 'teams.description'), mine: fields.draft[key], latest: (key === 'name' ? team.name : team.description) ?? '' }))}
      onLatest={() => chosen(fields.useLatest)}
      onMine={() => chosen(fields.keepMine)}
    />
  ) : null
  return (
    <form ref={form} className="card settings-card team-info-form stack" onSubmit={(event) => { event.preventDefault(); if (!focusFirstOver(event.currentTarget)) void save() }}>
      <ShortLeaveGuard active={!unchanged} />
      <h2>{t('teams.info')}</h2>
      <Field label={t('teams.rename')} limit={{ value: name, max: LABEL_MAX }}>
        <input value={name} onChange={(event) => { fields.set('name', event.target.value); setSaved(false) }} />
      </Field>
      {fields.clashes[0] === 'name' ? note : null}
      <div className="field short-markdown-host">
        <span className="field-label">{t('teams.description')}</span>
        <ShortMarkdownField
          label={t('teams.description')}
          value={description}
          onChange={(next) => { fields.set('description', next); setSaved(false) }}
          maxChars={TEAM_DESCRIPTION_MAX_CHARS}
          counter="over"
          disabled={busy}
        />
        <small className="field-hint">{t('teams.descriptionHint')}</small>
      </div>
      {fields.clashes[0] === 'description' ? note : null}
      <p className="hint">{t('teams.infoWho')}</p>
      {error ? <p className="field-error" role="alert">{error}</p> : null}
      {fields.unexplained && !busy ? <p className="form-error" role="alert">{t('error.generic')}</p> : null}
      {clashing ? <p className="form-error" role="alert">{t('profile.conflict.notSaved')}</p> : null}
      {saved && unchanged ? <p role="status" className="hint">{t('teams.infoSaved')}</p> : null}
      <Button type="submit" disabled={busy || clashing || !name.trim() || unchanged || shortLength(description) > TEAM_DESCRIPTION_MAX_CHARS}>{t('teams.infoSave')}</Button>
    </form>
  )
}
