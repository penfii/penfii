import { useQuery } from '@tanstack/react-query'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import type { ExampleContext } from './exampleValues'

export type Examples = {
  context: ExampleContext
  /** The name of the one Project the examples follow, as written by its owner; null for the neutral examples. */
  project: string | null
}

/**
 * The examples of the rule's text (PFI-118): in the screen's language, and with the Ticket prefix of the rule's Project
 * when the rule has exactly one and the person may see it (it is in their Space). Only that prefix and the Project's name
 * are used, both already shown to them; several Projects, none, or one they may not see give the same neutral examples.
 */
export function useExamples(workspaceId: string, projectIds: readonly string[]): Examples {
  const { t } = useI18n()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId !== '' && projectIds.length === 1 })
  const project = projectIds.length === 1 ? (space.data?.projects.find((item) => item.id === projectIds[0]) ?? null) : null
  const prefix = project?.ticketPrefix ? project.ticketPrefix : null
  return {
    context: {
      prefix,
      words: {
        title: t('automation.example.title'),
        person: t('automation.example.person'),
        actor: t('automation.example.actor'),
        list: [t('automation.example.first'), t('automation.example.second'), t('automation.example.third')],
        status: t('automation.example.status'),
        statusBefore: t('automation.example.statusBefore'),
      },
    },
    project: prefix && project ? project.name : null,
  }
}
