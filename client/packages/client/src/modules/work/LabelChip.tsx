import type { TicketLabel } from '@penfii/contracts'
import { useLabelGroups } from './labelGroups'

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

/**
 * A Label by its name. The colour the API stores is shown as a dot beside the name (PR-14), never as the only sign, and
 * only when it is a plain hex colour.
 */
export function LabelChip({ label, groupName }: { label: TicketLabel; /** The label's group: said to assistive technology as "Customer: Acme" while the chip shows the label. */ groupName?: string | null }) {
  const color = label.color && HEX.test(label.color) ? label.color : null
  return (
    <span className="label-chip">
      {color ? <span className="label-dot" aria-hidden="true" style={{ backgroundColor: color }} /> : null}
      {groupName ? <span className="visually-hidden">{groupName}: </span> : null}
      {label.name}
    </span>
  )
}

/** A Ticket's labels in group order, each chip named with its group for assistive technology (PFI-169). */
export function TicketLabelChips({ projectId, labels, limit }: { projectId: string; labels: TicketLabel[]; limit?: number }) {
  const groups = useLabelGroups(projectId)
  const ordered = groups.order(labels)
  return (
    <>
      {(limit === undefined ? ordered : ordered.slice(0, limit)).map((label) => (
        <LabelChip key={label.id} label={label} groupName={groups.nameOf(label)} />
      ))}
    </>
  )
}
