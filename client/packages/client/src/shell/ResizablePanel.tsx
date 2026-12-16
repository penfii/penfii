import type { CSSProperties, ReactNode } from 'react'
import { ResizeHandle } from './ResizeHandle'
import { useResizableWidth, type ResizableWidthOptions } from './useResizableWidth'

/**
 * A side panel on the right of its region whose width the person sets with a handle on its leading edge (responsive
 * contract §4): stored per person and device under `penfii.pane.<name>`, clamped to the room, reset by a double press, moved
 * by the arrow keys. The panel exposes its width as `--pane-width` for the layout around it (a grid column, a flex basis).
 * Where the shell stacks (≤ 960 px) the handle is hidden and the stylesheet decides the width (`.resizable-panel`).
 */
export function ResizablePanel({
  label,
  resetLabel,
  className,
  as: Tag = 'aside',
  id,
  ariaLabel,
  children,
  ...options
}: ResizableWidthOptions & {
  /** Names the handle: "Resize the info panel". */
  label: string
  resetLabel?: string
  className?: string
  as?: 'aside' | 'div' | 'section'
  id?: string
  ariaLabel?: string
  children: ReactNode
}) {
  const pane = useResizableWidth(options)
  return (
    <Tag id={id} aria-label={ariaLabel} className={['resizable-panel', className].filter(Boolean).join(' ')} style={{ '--pane-width': `${String(pane.width)}px` } as CSSProperties}>
      <ResizeHandle pane={pane} label={label} resetLabel={resetLabel} />
      {children}
    </Tag>
  )
}
