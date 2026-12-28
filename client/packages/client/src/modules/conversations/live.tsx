import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Conversation, ConversationChange, Message, ConversationFrame, HeartbeatFrame, ReceivedFrame } from '@penfii/contracts'
import { ApiError, isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { openLiveSocket, type LiveSocket } from '../../realtime/liveSocket'
import { readUntilAnswered, wakeReads } from '../../realtime/retryRead'
import { readAllChanges } from './realtime'

type LiveContextValue = {
  /** How many changes have been queued for this conversation. A burst grows this by the whole batch. */
  changeCount: number
  resyncCount: number
  /** Every change since this conversation was opened, in arrival order. Reset when the conversation changes. */
  changes: readonly ConversationChange[]
  /** Conversation snapshot taken before the socket opens. Null until that read finishes. */
  snapshot: Conversation | null
  snapshotError: unknown
  /** Starts the first read again now (the person asked): the error is taken off until it is answered. */
  retrySnapshot: () => void
  catalog: ReadonlyMap<string, Message>
  publish: (messages: readonly Message[]) => void
}

const LiveContext = createContext<LiveContextValue | null>(null)

function parseFrame(data: string): Exclude<ConversationFrame, HeartbeatFrame> | null {
  try {
    const value = JSON.parse(data) as unknown
    if (typeof value !== 'object' || value === null) return null
    const frame = value as ReceivedFrame<ConversationFrame>
    if (frame.v !== 1) return null
    if (frame.type === 'resync_required') return { v: 1, type: 'resync_required' }
    if (
      frame.type === 'conversation.change' &&
      typeof frame.changeSeq === 'number' &&
      typeof frame.messageId === 'string'
    ) {
      return {
        v: 1,
        type: 'conversation.change',
        conversationId: typeof frame.conversationId === 'string' ? frame.conversationId : '',
        changeSeq: frame.changeSeq,
        messageId: frame.messageId,
        messageVersion: typeof frame.messageVersion === 'number' ? frame.messageVersion : 0,
        changeKind: typeof frame.changeKind === 'string' ? frame.changeKind : '',
      }
    }
    return null
  } catch {
    return null
  }
}

function asChange(frame: Extract<ConversationFrame, { type: 'conversation.change' }>): ConversationChange {
  return {
    conversationId: frame.conversationId,
    changeSeq: frame.changeSeq,
    messageId: frame.messageId,
    messageVersion: frame.messageVersion ?? 0,
    changeKind: frame.changeKind,
  }
}

export function ConversationLiveProvider({
  conversationId,
  children,
}: {
  conversationId: string
  children: ReactNode
}) {
  const afterRef = useRef(0)
  const generation = useRef(0)
  const bufferRef = useRef<ConversationChange[]>([])
  const [trackedId, setTrackedId] = useState(conversationId)
  const [snapshot, setSnapshot] = useState<Conversation | null>(null)
  const [snapshotError, setSnapshotError] = useState<unknown>(null)
  const [changes, setChanges] = useState<ConversationChange[]>([])
  const [resyncCount, setResyncCount] = useState(0)
  const [catalog, setCatalog] = useState<ReadonlyMap<string, Message>>(new Map())

  // Drop the previous conversation before children render, so its cursor cannot be sent for the next one.
  if (trackedId !== conversationId) {
    setTrackedId(conversationId)
    setSnapshot(null)
    setSnapshotError(null)
    setChanges([])
    setResyncCount(0)
    setCatalog(new Map())
    afterRef.current = 0
    bufferRef.current = []
    generation.current += 1
  }

  const publish = useCallback((messages: readonly Message[]) => {
    setCatalog((current) => {
      let changed = false
      const next = new Map(current)
      for (const message of messages) {
        if (current.get(message.id) === message) continue
        next.set(message.id, message)
        changed = true
      }
      return changed ? next : current
    })
  }, [])

  const [attempt, setAttempt] = useState(0)
  const retrySnapshot = useCallback(() => {
    setSnapshotError(null)
    setAttempt((count) => count + 1)
  }, [])

  useEffect(() => {
    const epoch = generation.current
    const abort = new AbortController()
    let live: LiveSocket | null = null
    let closed = false
    let flushTimer = 0
    const flush = () => {
      flushTimer = 0
      if (generation.current !== epoch) {
        bufferRef.current = []
        return
      }
      const batch = bufferRef.current
      bufferRef.current = []
      if (batch.length === 0) return
      setChanges((current) => current.concat(batch))
    }
    const enqueue = (batch: readonly ConversationChange[]) => {
      if (generation.current !== epoch || batch.length === 0) return
      for (const change of batch) afterRef.current = Math.max(afterRef.current, change.changeSeq)
      bufferRef.current.push(...batch)
      if (flushTimer) return
      flushTimer = window.setTimeout(flush, 0)
    }
    const onFrame = (data: string) => {
      if (generation.current !== epoch) return
      const frame = parseFrame(data)
      if (!frame) return
      if (frame.type === 'resync_required') {
        setResyncCount((count) => count + 1)
        const from = afterRef.current
        const catchUp = () => readAllChanges(conversationId, from).catch(async (caught: unknown) => {
          if (!(isApiError(caught) && caught.code === 'resync_required')) throw caught
          // The server no longer holds the changes that far back: start from the conversation as it is now.
          const conversation = await api.getConversation(conversationId)
          afterRef.current = conversation.lastChangeSeq
          setResyncCount((count) => count + 1)
          return []
        })
        void readUntilAnswered(catchUp, abort.signal)
          .then((caughtUp) => {
            if (generation.current !== epoch) return
            enqueue(caughtUp)
          })
          .catch(() => undefined)
        return
      }
      enqueue([asChange(frame)])
    }
    void readUntilAnswered(() => api.getConversation(conversationId), abort.signal,
      // Said once, and kept while the read is tried again, so the screen does not blink.
      (caught) => setSnapshotError((current: unknown) => current ?? caught))
      .then((conversation) => {
        if (closed || generation.current !== epoch) return
        afterRef.current = conversation.lastChangeSeq
        setSnapshot(conversation)
        setSnapshotError(null)
        // The cursor is the snapshot's. Connecting before this read would replay the whole log. The cursor is read again
        // for every connection, so a reconnect continues from the last change received.
        live = openLiveSocket({
          path: () => `/v1/ws?conversationId=${encodeURIComponent(conversationId)}`,
          hello: () => ({ v: 1, type: 'hello', afterChangeSeq: afterRef.current }),
          probe: () => api.getConversation(conversationId),
          onFrame,
          onOpen: wakeReads,
          // The person lost this conversation (removed from the channel or the Project): a normal end, said as "cannot
          // open" like a refused read, with no failed request.
          onStop: (status) => {
            if (closed || generation.current !== epoch) return
            setSnapshotError(new ApiError(status, 'not_found', 'not found'))
          },
        })
      })
      .catch((caught: unknown) => {
        if (closed || generation.current !== epoch) return
        setSnapshotError(caught)
      })
    return () => {
      closed = true
      abort.abort()
      live?.close()
      window.clearTimeout(flushTimer)
      bufferRef.current = []
    }
  }, [attempt, conversationId])

  const value = useMemo<LiveContextValue>(() => {
    return {
      changeCount: changes.length,
      resyncCount,
      changes,
      snapshot,
      snapshotError,
      retrySnapshot,
      catalog,
      publish,
    }
  }, [catalog, changes, publish, resyncCount, retrySnapshot, snapshot, snapshotError])

  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>
}

export function useConversationLive(): LiveContextValue {
  const value = useContext(LiveContext)
  if (!value) throw new Error('ConversationLiveProvider is required')
  return value
}

export function useRegisteredMessage(id: string | null): Message | null {
  const { catalog } = useConversationLive()
  if (!id) return null
  return catalog.get(id) ?? null
}
