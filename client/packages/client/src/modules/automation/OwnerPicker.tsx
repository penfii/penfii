import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Field } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { api } from '../../api'
import { automationKeys } from './keys'
import type { PickedPerson } from '../spaces/PersonPicker'

/**
 * Finds a rule's owner among the people who may own it (PFI-066 #9): workspace owners and admins, and for a project
 * rule also that project's admins. The server gives the list, so nobody else is offered.
 */
export function OwnerPicker({ workspaceId, projectId, taken, label, onPick }: {
  workspaceId: string
  /** The rule's project; none for a rule over several projects. */
  projectId: string | null
  taken: ReadonlySet<string>
  label: string
  onPick: (person: PickedPerson) => void
}) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const q = query.trim()
  const results = useQuery({
    queryKey: automationKeys.ownerCandidates(workspaceId, projectId ?? '', q),
    queryFn: () => api.listAutomationOwnerCandidates(workspaceId, { projectId: projectId ?? undefined, q: q || undefined }),
    enabled: workspaceId.length > 0 && q.length > 0,
  })
  const people = (results.data?.people ?? []).filter((person) => !taken.has(person.id))
  return (
    <div className="person-picker">
      <Field label={label} hint={t('automation.owner.who')}>
        <input data-lookup value={query} onChange={(event) => setQuery(event.target.value)} />
      </Field>
      {results.isSuccess && people.length === 0 ? <p className="hint">{t('picker.none')}</p> : null}
      <ul className="directory-list">
        {people.map((person) => (
          <li key={person.id}>
            <button type="button" className="directory-row" onClick={() => { onPick({ id: person.id, displayName: person.displayName }); setQuery('') }}>
              <strong>{person.displayName}</strong>
              {person.username ? <small> @{person.username}</small> : null}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
