import type { HierarchyKind, ProjectBoard, Ticket } from '@penfii/contracts'
import { boardTicket } from './boardMoves'
import { readCarried } from './fromDoc'
import { recallPrefill } from './fromChat'
import type { CreateContext } from './panelParam'
import type { TemplateValues } from './templateApply'
import type { TemplateField } from './templateFields'
import type { TicketDraft } from './ticketDraft'
import { isEstimateText } from './planValues'
import { allTickets, parentCandidates, parentKind } from './ticketModel'

export type Form = {
  title: string
  descriptionMd: string
  kind: HierarchyKind
  parentId: string | null
  channelId: string | null
  assigneeId: string | null
  /** Who asked for the work; null is the person creating. Not kept in a draft. */
  requesterId: string | null
  priority: string | null
  dueOn: string | null
  typeId: string | null
  labelIds: string[]
  /** Task only, in the Project's unit; empty is unestimated. */
  estimate: string
  /** The ticket template this form was started from (PFI-150) and where each field's value came from. */
  templateId: string | null
  templateName: string | null
  templateFilled: TemplateField[]
  templateTouched: TemplateField[]
}

export const NO_DOC_SOURCE = { docId: '', selKey: '' }

/** The form fields a person's edit marks as typed, so a template never replaces them. */
export const TOUCH_OF: Record<string, TemplateField | undefined> = { title: 'title', descriptionMd: 'description', typeId: 'typeId', priority: 'priority', assigneeId: 'assigneeId', labelIds: 'labelIds', estimate: 'estimate' }

export function initialForm(context: CreateContext, board: ProjectBoard | undefined): Form {
  const parent = context.parentId && board ? allTickets(board).find((item) => item.id === context.parentId) : undefined
  const kind: HierarchyKind = context.kind ?? (parent ? (parent.hierarchyKind === 'EPIC' ? 'TASK' : 'SUBTASK') : 'TASK')
  const prefill = context.source ? recallPrefill(context.source.messageId) : null
  // A Ticket made from a Doc starts with what was typed before the target changed; the Doc's own part comes later, once the target is known to be safe for it.
  const carried = context.docSource ? readCarried(context.docSource.selKey) : null
  return {
    title: prefill?.title ?? carried?.title ?? '',
    descriptionMd: prefill?.descriptionMd ?? carried?.descriptionMd ?? '',
    kind,
    parentId: parent?.id ?? null,
    // A Subtask stays in its parent's channel; otherwise the channel comes from where Create was opened.
    channelId: kind === 'EPIC' ? null : kind === 'SUBTASK' && parent ? parent.channelId : (context.channelId ?? null),
    assigneeId: context.assigneeId ?? null,
    requesterId: null,
    priority: null,
    dueOn: null,
    typeId: null,
    labelIds: [],
    estimate: '',
    templateId: null,
    templateName: null,
    templateFilled: [],
    // What a message or a Doc brought counts as typed: a template never replaces it.
    templateTouched: [...(prefill?.title || carried?.title ? ['title' as const] : []), ...(prefill?.descriptionMd || carried?.descriptionMd || context.docSource ? ['description' as const] : [])],
  }
}

export function formFromDraft(draft: TicketDraft): Form {
  return {
    title: draft.title,
    descriptionMd: draft.descriptionMd,
    kind: draft.kind,
    parentId: draft.parentId,
    channelId: draft.channelId,
    assigneeId: draft.assigneeId,
    requesterId: null,
    priority: draft.priority,
    dueOn: draft.dueOn,
    typeId: draft.typeId,
    labelIds: draft.labelIds,
    estimate: draft.estimate,
    templateId: draft.templateId,
    templateName: draft.templateName,
    templateFilled: draft.templateFilled,
    templateTouched: draft.templateTouched,
  }
}

/** Equal forms give equal text; used to tell an edit from no edit. */
export function formSignature(form: Form, attachments: number): string {
  return JSON.stringify([form.title.trim(), form.descriptionMd, form.kind, form.parentId, form.channelId, form.assigneeId, form.requesterId, form.priority, form.dueOn, form.typeId, [...form.labelIds].sort(), form.estimate.trim(), attachments > 0, form.templateId, [...form.templateFilled].sort(), [...form.templateTouched].sort()])
}

/** The part of the form a ticket template fills. */
export function templateValues(form: Form): TemplateValues {
  return { title: form.title, descriptionMd: form.descriptionMd, typeId: form.typeId, priority: form.priority, assigneeId: form.assigneeId, labelIds: form.labelIds, estimate: form.estimate }
}

export function fromTemplateValues(values: TemplateValues): Pick<Form, 'title' | 'descriptionMd' | 'typeId' | 'priority' | 'assigneeId' | 'labelIds' | 'estimate'> {
  return { ...values }
}

export function withBoardAdded(board: ProjectBoard, created: Ticket): ProjectBoard {
  // The Board lists Tickets without their description; the cache holds what the server would send.
  const ticket = boardTicket(created)
  return {
    ...board,
    columns: board.columns.map((column) => (column.stateIds.includes(ticket.statusId) ? { ...column, tickets: [...column.tickets, ticket] } : column)),
  }
}

/** What the form's values mean on this Board. */
export function formFacts(form: Form, board: ProjectBoard) {
  const initialState = board.states.find((state) => state.isInitial)
  const parentWanted = parentKind(form.kind)
  const parents = parentCandidates(form.kind, form.channelId, null, board)
  const parent = form.parentId ? allTickets(board).find((item) => item.id === form.parentId) : undefined
  const subtaskNeedsParent = form.kind === 'SUBTASK' && !form.parentId
  const titleMissing = !form.title.trim()
  const estimateWanted = form.kind === 'TASK' && (board.estimateUnit ?? 'NONE') !== 'NONE'
  const estimateInvalid = estimateWanted && form.estimate.trim() !== '' && !isEstimateText(form.estimate)
  return { initialState, parentWanted, parents, parent, subtaskNeedsParent, titleMissing, estimateWanted, estimateInvalid }
}

export type FormFacts = ReturnType<typeof formFacts>
