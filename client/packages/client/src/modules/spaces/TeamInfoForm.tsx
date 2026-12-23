import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Team } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { Button, Field } from '../../design/ui'
import { ShortLeaveGuard } from '../markdown-editor/ShortLeaveGuard'
import { ShortMarkdownField } from '../markdown-editor/ShortField'
import { shortLength, shortText } from '../markdown-editor/shortCount'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../queryKeys'
import { focusFirstOver } from '../../ui/countedInput'
import { LABEL_MAX } from '../../ui/labelRule'

/** Name and description of a Team; the description is Markdown in the short form of the shared Editor (PFI-106). */
const TEAM_DESCRIPTION_MAX_CHARS = 2000

export function TeamInfoForm({ workspaceId, team }: { workspaceId: string; team: Team }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [name, setName] = useState(team.name)
  const [description, setDescription] = useState(team.description ?? '')
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const unchanged = name.trim() === team.name && shortText(description) === (team.description ?? '')
  async function save() {
    if (busy || !name.trim() || unchanged || shortLength(description) > TEAM_DESCRIPTION_MAX_CHARS) return
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      await api.updateTeam(workspaceId, team.id, { name: name.trim(), description: shortText(description) === '' ? null : shortText(description) })
      await queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
      setSaved(true)
    } catch (caught) {
      if (isApiError(caught) && caught.code === 'validation') setError(t('teams.descriptionTooLong'))
      else if (isApiError(caught) && caught.code === 'team_archived') setError(t('teams.error.archived'))
      else setError(t('error.generic'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="card settings-card team-info-form" onSubmit={(event) => { event.preventDefault(); if (!focusFirstOver(event.currentTarget)) void save() }}>
      <ShortLeaveGuard active={!unchanged} />
      <h2>{t('teams.info')}</h2>
      <Field label={t('teams.rename')} limit={{ value: name, max: LABEL_MAX }}>
        <input value={name} onChange={(event) => { setName(event.target.value); setSaved(false) }} />
      </Field>
      <div className="field short-markdown-host">
        <span className="field-label">{t('teams.description')}</span>
        <ShortMarkdownField
          label={t('teams.description')}
          value={description}
          onChange={(next) => { setDescription(next); setSaved(false) }}
          maxChars={TEAM_DESCRIPTION_MAX_CHARS}
          counter="over"
          disabled={busy}
        />
        <small className="field-hint">{t('teams.descriptionHint')}</small>
      </div>
      <p className="hint">{t('teams.infoWho')}</p>
      {error ? <p className="field-error" role="alert">{error}</p> : null}
      {saved ? <p role="status" className="hint">{t('teams.infoSaved')}</p> : null}
      <Button type="submit" disabled={busy || !name.trim() || unchanged || shortLength(description) > TEAM_DESCRIPTION_MAX_CHARS}>{t('teams.infoSave')}</Button>
    </form>
  )
}
