import { useEffect } from 'react'
import { CommandPalette } from '../modules/attention/CommandPalette'
import { registerTemplateCommands } from '../modules/work/paletteTemplates'

/** What Quick jump loads as one chunk: the palette and the actions other areas add to it (the Ticket templates, PFI-150). */
export function QuickJumpPalette({ workspaceId, startOpen }: { workspaceId: string; startOpen?: boolean }) {
  useEffect(() => registerTemplateCommands(), [])
  return <CommandPalette workspaceId={workspaceId} startOpen={startOpen} />
}
