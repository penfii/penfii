import type { TicketLabel } from '@penfii/contracts'

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

/**
 * A Label by its name. The colour the API stores is shown as a dot beside the name (PR-14), never as the only sign, and
 * only when it is a plain hex colour.
 */
export function LabelChip({ label }: { label: TicketLabel }) {
  const color = label.color && HEX.test(label.color) ? label.color : null
  return (
    <span className="label-chip">
      {color ? <span className="label-dot" aria-hidden="true" style={{ backgroundColor: color }} /> : null}
      {label.name}
    </span>
  )
}
