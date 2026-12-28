import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TicketTemplate } from '@penfii/contracts'
import { queries } from '../../data/queries'
import { paletteExtensions, type PaletteContext } from '../attention/paletteExtensions'
import { registerTemplateCommands, templateCommands } from './paletteTemplates'

const template = (id: string, name: string, isDefault = false) => ({ id, projectId: 'p', name, isDefault }) as TicketTemplate
const KEY = queries.ticketTemplates('p').queryKey

function context(over: Partial<PaletteContext> & { templates?: TicketTemplate[] } = {}): PaletteContext {
  const { templates, ...rest } = over
  return {
    workspaceId: 'w',
    projectId: 'p',
    navigate: vi.fn(),
    writableProjectIds: ['p'],
    search: '',
    t: (key, values) => `${key}${values ? JSON.stringify(values) : ''}`,
    cached: <T,>(queryKey: readonly unknown[]) => (JSON.stringify(queryKey) === JSON.stringify(KEY) ? (templates as T | undefined) : undefined),
    ...rest,
  }
}

afterEach(() => document.body.replaceChildren())

describe('the template actions of Quick jump (PFI-150)', () => {
  it('lists the Project\'s templates with the default first', () => {
    const commands = templateCommands(context({ templates: [template('a', 'Bug'), template('b', 'Plain', true), template('c', 'Idea')] }))
    expect(commands.map((command) => command.id)).toEqual(['template:b', 'template:a', 'template:c'])
    expect(commands[0]!.hint).toBe('palette.newTicketFrom.default')
    expect(commands[1]!.hint).toBeUndefined()
    expect(commands[0]!.label).toContain('Plain')
  })

  it('lists nothing for a Project without templates, before they arrive, outside a Project, or where Tickets cannot be created', () => {
    expect(templateCommands(context({ templates: [] }))).toEqual([])
    expect(templateCommands(context())).toEqual([])
    expect(templateCommands(context({ projectId: null, templates: [template('a', 'Bug')] }))).toEqual([])
    // A viewer's Project and an archived one are not among the writable Projects.
    expect(templateCommands(context({ writableProjectIds: [], templates: [template('a', 'Bug')] }))).toEqual([])
  })

  it('opens the create form of the Project with the template named in the address', () => {
    const ctx = context({ templates: [template('a', 'Bug')] })
    templateCommands(ctx)[0]!.run()
    expect(ctx.navigate).toHaveBeenCalledWith('/w/w/projects/p/work?panel=ticket-new&newProject=p&newTemplate=a')
  })

  it('goes to a create form that is already open instead of replacing what was typed', () => {
    vi.useFakeTimers()
    document.body.innerHTML = '<div class="detail-panel"><input id="typed" /></div>'
    const ctx = context({ search: '?panel=ticket-new&newProject=p', templates: [template('a', 'Bug')] })
    templateCommands(ctx)[0]!.run()
    vi.advanceTimersByTime(100)
    expect(ctx.navigate).not.toHaveBeenCalled()
    expect(document.activeElement?.id).toBe('typed')
    vi.useRealTimers()
  })

  it('asks for the template query only where the person may create Tickets, and registers once however many shells are open', () => {
    const first = registerTemplateCommands()
    const second = registerTemplateCommands()
    expect(paletteExtensions.all().filter((extension) => extension === templateCommands)).toHaveLength(1)
    expect(paletteExtensions.queries({ workspaceId: 'w', projectId: 'p', writableProjectIds: ['p'] }).map((query) => query.queryKey)).toEqual([KEY])
    expect(paletteExtensions.queries({ workspaceId: 'w', projectId: 'p', writableProjectIds: [] })).toEqual([])
    expect(paletteExtensions.queries({ workspaceId: 'w', projectId: null, writableProjectIds: ['p'] })).toEqual([])
    first()
    expect(paletteExtensions.all()).toContain(templateCommands)
    second()
    expect(paletteExtensions.all()).not.toContain(templateCommands)
  })
})
