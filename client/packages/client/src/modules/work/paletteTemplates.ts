import type { TicketTemplate } from '@penfii/contracts'
import { paletteExtensions, type PaletteContext } from '../attention/paletteExtensions'
import { queries } from '../../data/queries'
import { CREATE_PANEL } from './panelParam'

/**
 * "New Ticket from a template" in Quick jump (PFI-150 x PFI-148): in a Project the person may create Tickets in (not
 * archived), each of the Project's templates is an action that opens the create form with that template applied, the default
 * template first. The list is the Project's ordinary template query, read once while the palette is open and shared with the
 * create form; a Project without templates adds nothing.
 */
export function templateCommands(context: PaletteContext) {
  const { projectId } = context
  if (!projectId || !context.writableProjectIds.includes(projectId)) return []
  const templates = context.cached<TicketTemplate[]>(queries.ticketTemplates(projectId).queryKey) ?? []
  const ordered = [...templates].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
  return ordered.map((template) => ({
    id: `template:${template.id}`,
    label: context.t('palette.newTicketFrom', { name: template.name }),
    hint: template.isDefault ? context.t('palette.newTicketFrom.default') : undefined,
    run: () => {
      if (new URLSearchParams(context.search).get('panel') === CREATE_PANEL) {
        // A create form is already open (it may hold what was typed): go to it instead of replacing it.
        window.setTimeout(() => document.querySelector<HTMLElement>('.detail-panel input, .detail-panel textarea')?.focus(), 60)
        return
      }
      context.navigate(`/w/${context.workspaceId}/projects/${projectId}/work?panel=${CREATE_PANEL}&newProject=${projectId}&newTemplate=${template.id}`)
    },
  }))
}

let users = 0
let remove: (() => void) | null = null

/**
 * Registers the action with Quick jump; returns the function that gives it up. Every shell that is on screen registers it,
 * and it is added once and removed with the last one.
 */
export function registerTemplateCommands(): () => void {
  if (users === 0) {
    remove = paletteExtensions.add(templateCommands, ({ projectId, writableProjectIds }) =>
      projectId && writableProjectIds.includes(projectId) ? [queries.ticketTemplates(projectId)] : [],
    )
  }
  users += 1
  return () => {
    users -= 1
    if (users === 0) {
      remove?.()
      remove = null
    }
  }
}
