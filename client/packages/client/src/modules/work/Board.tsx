import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CardActions } from './BoardCard'
import { useRenderCaps } from './renderCap'
import { useQueryClient } from '@tanstack/react-query'
import { useParams } from 'react-router'
import { newIdempotencyKey, type TransitionExtra } from '@penfii/api-client'
import type { MovePlacement, ProjectBoard, ProjectMember, ProjectPlanning, BoardTicket, ViewDefinition } from '@penfii/contracts'
import { api } from '../../api'
import { EmptyState, useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { isSamePlace, placeInBoard, placementAt, placementForStep } from './boardMoves'
import { BoardColumn } from './BoardColumn'
import { BulkLifecycleBar } from './BulkLifecycleBar'
import { answerLost, archivePlan, finishedSelection, restoreFromTrash, useBulkLifecycle, type LifecycleAction } from './bulkLifecycle'
import { announceArchived } from './archiveFeedback'
import { notify } from '../../design/notices'
import { useIsMobile } from '../../design/useIsMobile'
import { useTicketPanel } from './panelParam'
import { boardHeld, holdBoardRefresh, refreshTicket } from './refresh'
import { refreshTicketCard } from './boardCards'
import { moveErrorKey } from './moveErrors'
import { useTransitionFlow } from './transition'
import { allTickets } from './ticketModel'
import { buildColumns, canReorder, siblingIds, type LabelGroupContext } from './viewModel'
import { useMirrorMoves } from './MirrorCards'
import { useStateGate } from './statePaths'
import { useScrollMemory } from './useScrollMemory'
import { holdOwnEchoes, refreshOwn } from '../../data/ownWrites'
import { noAnswer } from '../../ui/lostAnswer'

/**
 * The Board layout of a Project's View. Cards are Tickets; columns come from the View's grouping
 * (Workflow States by default). Creating, moving, reordering and opening all keep the Board in
 * place, and the shared order is kept on the server. Which Tickets show, and in what grouping, is
 * decided by the View; this component only draws and moves them.
 */
export function BoardLayout({
  projectId,
  data,
  definition,
  labelGroup,
  planning,
  members,
  onMessage,
  message,
}: {
  projectId: string
  data: ProjectBoard
  definition: ViewDefinition
  /** The Label group the columns are by, when the View groups by one. */
  labelGroup?: LabelGroupContext
  planning: ProjectPlanning | undefined
  members: ProjectMember[]
  message: string
  onMessage: (message: string) => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const boardKey = queryKeys.projectBoard(projectId)
  const { selectedId, open, openCreate } = useTicketPanel()
  const [moving, setMoving] = useState<Set<string>>(() => new Set())
  const gate = useStateGate(projectId)
  const scrollMemory = useScrollMemory('board')
  const [draggingId, setDraggingId] = useState<string | null>(null)
  // A Mirror card in the air (its source Ticket id). It is placed on this Board only, never moved as a Ticket.
  const [draggingMirrorId, setDraggingMirrorId] = useState<string | null>(null)
  const mirrorMoves = useMirrorMoves(projectId)
  const [focusId, setFocusId] = useState<string | null>(null)
  const setMessage = onMessage
  const { workspaceId = '' } = useParams()
  // Completed and Canceled cards can be chosen for a bulk archive or trash, by the Project admin.
  const [chosen, setChosen] = useState<Set<string>>(() => new Set())
  const lifecycle = useBulkLifecycle(workspaceId, (outcome) => {
    // What was not processed stays chosen; what was processed has left the Board.
    setChosen(new Set(outcome.items.filter((item) => !item.ok).map((item) => item.ticketId)))
    void refreshOwn(queryClient, [boardKey, queryKeys.projectArchive(projectId), queryKeys.projectTrash(projectId)])
  })
  const selectedIds = useMemo(() => finishedSelection(chosen, data), [chosen, data])
  const finishedStates = useMemo(() => new Set(data.states.filter((state) => state.category === 'DONE' || state.category === 'CANCELED').map((state) => state.id)), [data.states])
  // What an Archive would take, with the reasons for the rest. The server still decides for every Ticket.
  const plan = useMemo(() => {
    const byId = new Map(allTickets(data).map((ticket) => [ticket.id, ticket]))
    return archivePlan(selectedIds.flatMap((id) => { const ticket = byId.get(id); return ticket ? [{ ...ticket, finished: finishedStates.has(ticket.statusId) }] : [] }), () => data.canManageWorkflow)
  }, [selectedIds, data, finishedStates])
  // A choice belongs to the filter, grouping, sorting and view it was made in: when one of those changes the choice is released.
  const definitionKey = JSON.stringify([definition.filter, definition.group, definition.sort])
  const seenKey = useRef(definitionKey)
  useEffect(() => {
    if (seenKey.current === definitionKey) return
    seenKey.current = definitionKey
    if (chosen.size === 0) return
    setChosen(new Set())
    notify({ message: t('bulk.selectionReset') })
  }, [definitionKey, chosen, t])
  const { confirm, dialog: confirmDialog } = useConfirm()
  const mobile = useIsMobile()
  const refreshLifecycle = () => {
    void refreshOwn(queryClient, [boardKey, queryKeys.projectArchive(projectId), queryKeys.projectTrash(projectId)])
  }
  /** Trash is asked about first and can be taken back; the result also stays in the bar until it is dismissed. */
  async function runLifecycle(action: LifecycleAction) {
    // On a phone the result carries Undo instead of a blocking question (the design's choice for the small screen).
    if (action === 'TRASH' && !mobile && !(await confirm({ title: t('bulk.lifecycle.trashConfirmTitle'), body: t('bulk.lifecycle.trashConfirm', { count: selectedIds.length }), confirmLabel: t('bulk.lifecycle.trash') }))) return
    if (action === 'ARCHIVE' && !(await confirm({ title: t('bulk.lifecycle.archiveConfirmTitle'), body: t('bulk.lifecycle.archiveConfirm', { count: plan.ids.length }), confirmLabel: t('bulk.lifecycle.archive') }))) return
    const outcome = await lifecycle.run(action, action === 'ARCHIVE' ? plan.ids : selectedIds)
    if (!outcome) return
    if (action === 'ARCHIVE') {
      announceArchived(t, outcome, (restored) => {
        refreshLifecycle()
        // The bar's "archived" is no longer true once they are back.
        if (restored > 0) lifecycle.clear()
      })
      return
    }
    if (action !== 'TRASH') return
    const moved = outcome.items.filter((item) => item.ok).map((item) => item.ticketId)
    if (outcome.failed > 0) {
      notify({ kind: 'error', message: answerLost(outcome) ? t('lost.done') : t('bulk.lifecycle.trashPartial', { total: outcome.total, ok: outcome.succeeded, failed: outcome.failed }) })
    } else if (moved.length > 0) {
      notify({
        message: t('bulk.lifecycle.trashDone', { total: outcome.total }),
        action: {
          label: t('notice.undo'),
          run: () => void restoreFromTrash(moved).then(({ ok, failed, lost }) => {
            refreshLifecycle()
            // The bar's "moved to the trash" is no longer true once they are back.
            if (ok > 0) lifecycle.clear()
            if (failed === 0) notify({ message: t('bulk.lifecycle.undone', { count: ok }) })
            else notify({ kind: 'error', message: lost ? t('lost.done') : t('bulk.lifecycle.undonePartial', { total: moved.length, ok: ok, failed: failed }) })
          }),
        },
      })
    }
  }
  function pickMany(ticketIds: string[], on: boolean) {
    setChosen((current) => {
      const next = new Set(current)
      for (const id of ticketIds) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }
  function togglePick(ticketId: string) {
    setChosen((current) => {
      const next = new Set(current)
      if (!next.delete(ticketId)) next.add(ticketId)
      return next
    })
  }

  useEffect(() => {
    if (!focusId) return
    const target = document.querySelector<HTMLElement>(`[data-ticket-id="${focusId}"] .ticket-card-open`)
    target?.focus()
    setFocusId(null)
  }, [focusId, data])

  const columns = useMemo(
    () =>
      buildColumns(
        data,
        definition,
        planning?.sprints ?? [],
        members,
        { unassigned: t('view.group.none'), noPriority: t('view.group.noPriority'), backlog: t('view.group.backlog'), priority: (value) => t(`work.priority.${value as 'LOW'}`), noLabel: t('view.group.noLabel') },
        labelGroup,
      ),
    [data, definition, planning, members, labelGroup, t],
  )

  const states = new Map(data.states.map((state) => [state.id, state]))
  const initialId = data.states.find((state) => state.isInitial)?.id
  const byOrder = canReorder(definition)

  const flow = useTransitionFlow()
  const caps = useRenderCaps('board', definitionKey)
  // The same object for the life of the Board, calling what this render knows (cards are drawn again only when they change).
  const latest = useRef<CardActions | null>(null)
  const actions = useMemo<CardActions>(() => ({
    open: (ticket) => latest.current?.open(ticket),
    moveBy: (ticket, step) => latest.current?.moveBy(ticket, step),
    moveTo: (ticket, columnId) => latest.current?.moveTo(ticket, columnId),
    reorder: (ticket, step) => latest.current?.reorder(ticket, step),
    moveToTop: (columnId, ticket) => latest.current?.moveToTop(columnId, ticket),
    pick: (ticketId) => latest.current?.pick(ticketId),
  }), [])
  // Kept while the columns' names are the same: a new array would draw every card again.
  const choicesKey = JSON.stringify(columns.filter((column) => column.stateId !== null).map((column) => [column.id, column.name]))
  const moveChoices = useMemo(() => (JSON.parse(choicesKey) as Array<[string, string]>).map(([id, name]) => ({ id, name })), [choicesKey])
  const shownIds = useMemo(() => new Set(columns.flatMap((column) => column.tickets.map((ticket) => ticket.id))), [columns])
  const picked = useMemo(() => new Set(selectedIds), [selectedIds])

  /** Why the card being dragged cannot go to `column`'s State, if it cannot. */
  function blockedFor(column: (typeof columns)[number]): string | null {
    if (!draggingId || column.stateId === null) return null
    const dragged = allTickets(data).find((item) => item.id === draggingId)
    if (!dragged || column.stateIds.includes(dragged.statusId)) return null
    return gate(dragged, column.stateIds[0] ?? '')
  }

  function explain(cause: unknown) {
    setMessage(t(moveErrorKey(cause)))
  }

  /**
   * Puts a card in a column at a place. A State column changes the State and/or the shared
   * order in one command; a Sprint column assigns the Sprint, then orders.
   */
  async function drop(ticketId: string, column: (typeof columns)[number], placement: MovePlacement | null, keepFocus = false) {
    if (moving.has(ticketId)) return
    const current = queryClient.getQueryData<ProjectBoard>(boardKey)
    const ticket = current ? allTickets(current).find((item) => item.id === ticketId) : undefined
    if (!current || !ticket) return
    setMessage('')
    const toStatus = column.stateId !== null && !column.stateIds.includes(ticket.statusId) ? column.stateIds[0] : undefined
    const toSprint = column.sprintId !== undefined && (ticket.sprint?.id ?? null) !== column.sprintId
    if (column.sprintId !== undefined && toSprint && ticket.hierarchyKind !== 'TASK') {
      setMessage(t('work.move.sprintTask'))
      return
    }
    if (toStatus === undefined && !toSprint && !placement) return
    // A State the Workflow does not lead to is refused here, with the reason, before the card moves (M43).
    const blocked = toStatus !== undefined ? gate(ticket, toStatus) : null
    if (blocked) {
      setMessage(blocked)
      return
    }
    const sprint = toSprint
      ? column.sprintId === null
        ? null
        : { id: column.sprintId ?? '', name: column.name, state: planning?.sprints.find((item) => item.id === column.sprintId)?.state ?? 'PLANNED', inherited: false }
      : undefined
    setMoving((items) => new Set(items).add(ticketId))
    // No read of the Board may land on the card's way, and what is on screen now is what to go back to if the move fails.
    const release = holdBoardRefresh(queryClient, projectId)
    let failed = false
    // A Board read that is due or on its way is about to be cancelled, and the card placed below takes its mark off: the
    // whole Board is then read at the end, not the one card (PFI-325).
    const state = queryClient.getQueryState(boardKey)
    const due = state !== undefined && (state.isInvalidated || state.fetchStatus !== 'idle')
    await queryClient.cancelQueries({ queryKey: boardKey })
    const before = queryClient.getQueryData<ProjectBoard>(boardKey) ?? current
    queryClient.setQueryData(boardKey, placeInBoard(before, ticketId, { statusId: toStatus, sprint, placement: placement ?? undefined }))
    // A Sprint column is two writes when the card also gets a place in it (a Sprint column sets no State, so nothing is
    // asked in between). The echo of the first waits for the second, so that the lists are read once for both.
    const endGroup = toSprint ? holdOwnEchoes() : null
    try {
      if (toSprint) await api.assignSprint(ticketId, column.sprintId ?? null, newIdempotencyKey())
      if (toStatus !== undefined || placement) {
        const send = async (extra: TransitionExtra) => {
          await api.moveTicket(
            ticketId,
            { ...(toStatus !== undefined ? { expectedRevision: ticket.revisionNo, statusId: toStatus } : {}), ...(placement ?? {}), ...extra },
            newIdempotencyKey(),
          )
        }
        if (toStatus === undefined) {
          await send({})
        } else {
          // The card stays in its new column while a choice or input is asked for; Cancel puts it back without a message.
          const outcome = await flow.run({ id: ticket.id, key: ticket.key, title: ticket.title, projectId }, states.get(toStatus)?.name ?? '', send)
          if (!outcome.ok) {
            if (outcome.cancelled) {
              queryClient.setQueryData(boardKey, before)
              return
            }
            throw outcome.cause
          }
        }
      }
      // A card that moves without the pointer keeps the keyboard focus, also into an empty column (no placement then).
      if (placement || keepFocus) setFocusId(ticketId)
    } catch (cause) {
      // Back to what was there. When the first step (the Sprint) worked and the second did not, the read below shows the truth.
      failed = true
      queryClient.setQueryData(boardKey, before)
      explain(cause)
    } finally {
      setMoving((items) => {
        const next = new Set(items)
        next.delete(ticketId)
        return next
      })
      // Read in the background: the card is free to move again as soon as the server has answered.
      if (endGroup) {
        // Everything but the Board while it is still held, so that the held echoes find it read; then the Board.
        void refreshTicket(queryClient, ticketId, projectId)
        endGroup()
        release(false)
        if (!boardHeld(projectId)) void refreshOwn(queryClient, [boardKey])
      } else {
        // Only this card is read, unless the move failed or a read of the Board was held back for another change.
        const missed = release(false)
        if (failed || missed || due) void refreshTicket(queryClient, ticketId, projectId)
        else void refreshTicketCard(queryClient, ticketId, projectId)
      }
    }
  }

  function onDropTicket(column: (typeof columns)[number], ticketId: string, slot: number | null, ids: string[]) {
    // In a grouped column only siblings of the same parent are ordered by hand; a parent or a lone
    // card changes State but never the shared order.
    if (slot === null || !byOrder || (column.hierarchical && ids.length === 0)) {
      void drop(ticketId, column, null)
      return
    }
    if (isSamePlace(ids, slot, ticketId)) return
    void drop(ticketId, column, placementAt(ids, slot, ticketId))
  }

  function moveBy(ticket: BoardTicket, step: -1 | 1) {
    const index = columns.findIndex((column) => column.tickets.some((item) => item.id === ticket.id))
    const target = columns[index + step]
    if (!target || target.stateId === null) return
    const at = siblingIds(target, ticket)
    void drop(ticket.id, target, byOrder && (at.length > 0 || !target.hierarchical) ? placementAt(at, at.length, ticket.id) : null, true)
  }

  /** A phone cannot drag: a card goes to a State column chosen by name (the same move as Alt+←/→, to any column). */
  function moveTo(ticket: BoardTicket, columnId: string) {
    const target = columns.find((column) => column.id === columnId)
    if (!target || target.stateId === null) return
    const at = siblingIds(target, ticket)
    void drop(ticket.id, target, byOrder && (at.length > 0 || !target.hierarchical) ? placementAt(at, at.length, ticket.id) : null, true)
  }
  function reorderBy(ticket: BoardTicket, step: -1 | 1) {
    if (!byOrder) return
    const column = columns.find((item) => item.tickets.some((entry) => entry.id === ticket.id))
    if (!column) return
    const placement = placementForStep(siblingIds(column, ticket), ticket.id, step)
    if (placement) void drop(ticket.id, column, placement)
  }

  /**
   * "Move to top": a child goes first among the children of its parent; a parent or a card on its
   * own goes first in the shared order, which is what the column shows. Not offered where the View
   * orders by something else.
   */
  function moveToTopFor(column: (typeof columns)[number], ticket: BoardTicket): (() => void) | null {
    if (!byOrder) return null
    const own = column.rows.find((row) => row.kind === 'ticket' && row.ticket.id === ticket.id)
    if (column.hierarchical && own?.kind === 'ticket' && own.nested) {
      const siblings = siblingIds(column, ticket)
      const first = siblings[0]
      return first === undefined || first === ticket.id ? null : () => void drop(ticket.id, column, { beforeId: first })
    }
    if (column.hierarchical && column.rows.findIndex((row) => row.kind === 'ticket' && row.ticket.id === ticket.id) === 0) return null
    if (!column.hierarchical && column.tickets[0]?.id === ticket.id) return null
    return () => void drop(ticket.id, column, { position: 'first' })
  }

  useLayoutEffect(() => {
    latest.current = {
      open: (ticket) => {
        setMessage('')
        open(ticket.id)
      },
      moveBy,
      moveTo,
      reorder: reorderBy,
      moveToTop: (columnId, ticket) => {
        const column = columns.find((item) => item.id === columnId)
        if (column) moveToTopFor(column, ticket)?.()
      },
      pick: togglePick,
    }
  })

  async function setWip(stateId: string, limit: number | null): Promise<'saved' | 'lost' | 'failed'> {
    try {
      await api.updateWorkflowState(projectId, stateId, { expectedWorkflowVersion: data.workflowVersion, wipLimit: limit })
      await queryClient.invalidateQueries({ queryKey: boardKey })
      return 'saved'
    } catch (cause) {
      await queryClient.invalidateQueries({ queryKey: boardKey })
      return noAnswer(cause) ? 'lost' : 'failed'
    }
  }

  const draggingMirror = draggingMirrorId ? (data.columns.flatMap((column) => column.mirrors ?? []).find((card) => card.ticket.id === draggingMirrorId) ?? null) : null
  if (data.columns.length === 0) return <EmptyState title={t('shell.project.work')} body={t('projects.workflowEmpty')} />
  const total = allTickets(data).length
  const stateGrouping = definition.group === 'STATUS'
  const sprintGrouping = definition.group === 'SPRINT'
  const hint = !data.canEdit || total === 0
    ? null
    : definition.group === 'ASSIGNEE' || definition.group === 'PRIORITY' || definition.group === 'LABEL_GROUP'
      ? t('view.hint.fixedGroup')
      : !byOrder
        ? t('view.hint.fixedSort')
        : columns.some((column) => column.hierarchical)
          ? t('work.board.hierarchyHint')
          : t('work.board.reorderHint')

  return (
    <>
      {flow.dialog}
      {hint ? <small className="field-hint board-hint">{hint}</small> : null}
      {message ? <p className="board-error" role="alert">{message}</p> : null}
      {data.canManageWorkflow && (selectedIds.length > 0 || lifecycle.result) ? (
        <BulkLifecycleBar
          count={selectedIds.length}
          hidden={selectedIds.filter((id) => !shownIds.has(id)).length}
          plan={plan}
          scope={t('bulk.lifecycle.scopeBoard')}
          running={lifecycle.running}
          result={lifecycle.result}
          last={lifecycle.last}
          names={new Map(allTickets(data).map((ticket) => [ticket.id, { key: ticket.key, title: ticket.title }]))}
          onRun={(action) => void runLifecycle(action)}
          onClear={() => {
            setChosen(new Set())
            lifecycle.clear()
          }}
        />
      ) : null}
      {confirmDialog}
      {total === 0 && !data.columns.some((column) => (column.mirrors?.length ?? 0) > 0) ? <p className="board-empty">{t('work.board.empty')}</p> : null}
      <div className="board-viewport" ref={scrollMemory}>
        <div
          onFocus={caps.onFocus}
          className={selectedIds.length > 0 ? 'board is-selecting' : 'board'}
          style={{ ['--board-cols' as string]: columns.length }}
          onDragStart={(event) => {
            const from = event.target as HTMLElement
            setDraggingId(from.closest<HTMLElement>('[data-ticket-id]')?.dataset.ticketId ?? null)
            setDraggingMirrorId(from.closest<HTMLElement>('[data-mirror-ticket-id]')?.dataset.mirrorTicketId ?? null)
          }}
          onDragEnd={() => {
            setDraggingId(null)
            setDraggingMirrorId(null)
          }}
          onDrop={() => {
            setDraggingId(null)
            setDraggingMirrorId(null)
          }}
        >
          {columns.map((column) => (
            <BoardColumn
              key={column.id}
              column={column}
              states={states}
              selectedId={selectedId}
              moving={moving}
              canEdit={data.canEdit}
              canDrop={stateGrouping || (sprintGrouping && column.sprintId !== undefined)}
              canReorder={byOrder}
              canSetWip={data.canManageWorkflow && stateGrouping}
              columnMenu={stateGrouping}
              projectId={projectId}
              showCreate={data.canEdit && stateGrouping && column.stateId !== null && column.stateIds.includes(initialId ?? '')}
              dragging={draggingId !== null}
              draggingId={draggingId}
              dropBlocked={blockedFor(column)}
              groupIds={(ticketId) => {
                const dragged = allTickets(data).find((item) => item.id === ticketId)
                return dragged ? siblingIds(column, dragged) : []
              }}
              showSprint={!sprintGrouping}
              showState={!stateGrouping}
              mirrorColumns={data.columns.map((item) => ({ id: item.stateId, name: item.name }))}
              mirrorMoves={mirrorMoves}
              draggingMirror={draggingMirror}
              onCreate={() => openCreate({ projectId })}
              onDropTicket={(ticketId, slot, ids) => onDropTicket(column, ticketId, slot, ids)}
              actions={actions}
              caps={caps}
              movedId={focusId}
              onOpenRef={(id) => {
                setMessage('')
                open(id)
              }}
              moveChoices={moveChoices}
              canMoveToTop={(ticket) => moveToTopFor(column, ticket) !== null}
              onSetWip={setWip}
              picked={data.canManageWorkflow ? picked : undefined}
              onPickMany={pickMany}
            />
          ))}
        </div>
      </div>
    </>
  )
}
