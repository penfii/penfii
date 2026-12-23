import { Suspense, lazy, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { TypedDialog } from '../../ui/TypedDialog'
import { ShortMarkdownField } from '../markdown-editor/ShortField'
import { shortLength, shortText } from '../markdown-editor/shortCount'
import { useQuery } from '@tanstack/react-query'
import { useParams } from 'react-router'
import type { TransitionExtra } from '@penfii/api-client'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { moveErrorKey } from './moveErrors'
import { PRIORITIES, errorCode, errorDetails, markdownFits } from './ticketModel'

const TicketMarkdownEditor = lazy(() => import('./TicketMarkdown').then((module) => ({ default: module.TicketMarkdownEditor })))

/*
 * A status change may need more than a target: several transitions can lead there (choose one), and a transition can ask for
 * values, a reason or a comment (PFI-064). The change is tried as it is; only when the server answers with one of these
 * needs does this dialog open, with what the answer says. What the person typed stays through a refusal, a second press while
 * a request is running does nothing, and Escape or Cancel leaves the ticket where it was.
 */

export type TransitionCandidate = { id: string; name: string }
export type MissingInput = { field: string }
export type TransitionNeed = {
  candidates: TransitionCandidate[]
  missing: string[]
  reasonRequired: boolean
  commentRequired: boolean
}
export type TransitionFailure = { kind: string; field?: string | null }

const NEED_CODES = new Set(['transition_selection_required', 'transition_selection_invalid', 'transition_input_required'])

/** What a refused status change asks the person for, or `null` when it is a refusal rather than a question. */
export function transitionNeed(cause: unknown, previous?: TransitionNeed): TransitionNeed | null {
  const code = errorCode(cause)
  if (!NEED_CODES.has(code)) return null
  const details = errorDetails(cause)
  const candidates = Array.isArray(details.candidates) ? (details.candidates as TransitionCandidate[]) : (previous?.candidates ?? [])
  const missing = Array.isArray(details.missing) ? (details.missing as MissingInput[]).map((item) => item.field) : (previous?.missing ?? [])
  return {
    candidates,
    missing,
    reasonRequired: details.reasonRequired === true || (code !== 'transition_input_required' && previous?.reasonRequired === true),
    commentRequired: details.commentRequired === true || (code !== 'transition_input_required' && previous?.commentRequired === true),
  }
}

export function transitionFailures(cause: unknown): TransitionFailure[] {
  if (errorCode(cause) !== 'transition_validation_failed') return []
  const failures = errorDetails(cause).failures
  return Array.isArray(failures) ? (failures as TransitionFailure[]) : []
}

export type TransitionTarget = { id: string; key: string; title: string; projectId: string }
export type TransitionAttempt = (extra: TransitionExtra) => Promise<unknown>
export type TransitionOutcome = { ok: true } | { ok: false; cause: unknown; cancelled: boolean }
export type TransitionRunner = (target: TransitionTarget, stateName: string, attempt: TransitionAttempt) => Promise<TransitionOutcome>

type Prompt = {
  target: TransitionTarget
  stateName: string
  attempt: TransitionAttempt
  need: TransitionNeed
  settle: (outcome: TransitionOutcome) => void
}

/** Runs status changes and opens the dialog when one needs a choice or input. Render `dialog` once beside the caller. */
export function useTransitionFlow(): { run: TransitionRunner; dialog: ReactNode } {
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const run = useCallback<TransitionRunner>(async (target, stateName, attempt) => {
    try {
      await attempt({})
      return { ok: true }
    } catch (cause) {
      const need = transitionNeed(cause)
      if (!need) return { ok: false, cause, cancelled: false }
      // The screen that would ask is gone (left, or lost, while the first try was on its way): no dialog will ever answer.
      if (!mounted.current) return { ok: false, cause, cancelled: true }
      return new Promise<TransitionOutcome>((settle) => setPrompt({ target, stateName, attempt, need, settle }))
    }
  }, [])
  const close = useCallback((outcome: TransitionOutcome) => {
    setPrompt((current) => {
      current?.settle(outcome)
      return null
    })
  }, [])
  return { run, dialog: prompt ? <TransitionDialog key={prompt.target.id} prompt={prompt} onDone={close} /> : null }
}

type Values = { assignee: string; priority: string; dueOn: string; labels: string[]; description: string; type: string }
const EMPTY: Values = { assignee: '', priority: '', dueOn: '', labels: [], description: '', type: '' }

function extraFrom(need: TransitionNeed, transitionId: string | null, values: Values, reason: string, comment: string): TransitionExtra {
  const inputs: Record<string, unknown> = {}
  for (const field of need.missing) {
    if (field === 'assignee') inputs.assignee = values.assignee || null
    else if (field === 'priority') inputs.priority = values.priority || null
    else if (field === 'dueOn') inputs.dueOn = values.dueOn || null
    else if (field === 'labels') inputs.labels = values.labels
    else if (field === 'description') inputs.description = values.description.trim() ? values.description : null
    else if (field === 'type') inputs.type = values.type || null
  }
  const extra: TransitionExtra = {}
  if (transitionId) extra.transitionId = transitionId
  if (Object.keys(inputs).length > 0) extra.inputs = inputs
  if (shortText(reason)) extra.reason = shortText(reason)
  if (comment.trim()) extra.comment = comment
  return extra
}

/** The most a reason may hold, in characters, Markdown included (the server's limit). */
const REASON_MAX_CHARS = 500

function complete(need: TransitionNeed, transitionId: string | null, values: Values, reason: string, comment: string): boolean {
  if (need.candidates.length > 1 && !transitionId) return false
  if (need.reasonRequired && !shortText(reason)) return false
  if (shortLength(reason) > REASON_MAX_CHARS) return false
  if (need.commentRequired && !comment.trim()) return false
  return need.missing.every((field) => {
    if (field === 'labels') return values.labels.length > 0
    if (field in values) return String(values[field as keyof Values]).trim() !== ''
    return true
  })
}

/** A field the person must fill in: marked in the label (by CSS, so the name stays the label's words) and `aria-required` on its control. */
function Required({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field field-required">
      <span>{label}</span>
      {children}
    </label>
  )
}

function TransitionDialog({ prompt, onDone }: { prompt: Prompt; onDone: (outcome: TransitionOutcome) => void }) {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const [need, setNeed] = useState(prompt.need)
  const [transitionId, setTransitionId] = useState<string | null>(prompt.need.candidates.length === 1 ? (prompt.need.candidates[0]?.id ?? null) : null)
  const [values, setValues] = useState<Values>(EMPTY)
  const [reason, setReason] = useState('')
  const [comment, setComment] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failures, setFailures] = useState<TransitionFailure[]>([])
  const running = useRef(false)
  const headingId = useId()
  const members = useQuery({ ...queries.projectMembers(prompt.target.projectId), enabled: need.missing.includes('assignee') })
  const labels = useQuery({ ...queries.projectLabels(prompt.target.projectId), enabled: need.missing.includes('labels') })
  const types = useQuery({ ...queries.projectTypes(prompt.target.projectId), enabled: need.missing.includes('type') })
  const ready = complete(need, transitionId, values, reason, comment) && markdownFits(comment) && markdownFits(values.description)
  // A dialog that is really gone without an answer must not leave the caller waiting. React's StrictMode runs the cleanup of an
  // effect and starts it again at once, so the answer is given only if the effect has not started again by the next microtask.
  const settled = useRef(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      queueMicrotask(() => {
        if (!mounted.current && !settled.current) prompt.settle({ ok: false, cause: null, cancelled: true })
      })
    }
  }, [prompt])

  async function submit() {
    if (running.current || !ready) return
    running.current = true
    setBusy(true)
    setMessage('')
    setFailures([])
    try {
      await prompt.attempt(extraFrom(need, transitionId, values, reason, comment))
      settled.current = true
      onDone({ ok: true })
    } catch (cause) {
      const next = transitionNeed(cause, need)
      if (next) {
        // The chosen path may ask for different things: keep what was typed and ask for what is still missing.
        setNeed(next)
        if (next.candidates.length === 1) setTransitionId(next.candidates[0]?.id ?? null)
        if (errorCode(cause) === 'transition_selection_invalid') setTransitionId(null)
        // Asking for more is the dialog's own flow: point at the new fields instead of sending the person elsewhere.
        setMessage(errorCode(cause) === 'transition_input_required' ? t('transition.needMore') : t(moveErrorKey(cause)))
      } else {
        setFailures(transitionFailures(cause))
        setMessage(t(moveErrorKey(cause)))
      }
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  function cancel() {
    if (running.current) return
    settled.current = true
    onDone({ ok: false, cause: null, cancelled: true })
  }

  const set = <K extends keyof Values>(key: K, value: Values[K]) => setValues((current) => ({ ...current, [key]: value }))
  return (
    <TypedDialog open title={prompt.stateName ? t('transition.title', { state: prompt.stateName }) : t('transition.title.plain')} onClose={cancel} size="md">
      <form
        className="transition-dialog"
        aria-labelledby={headingId}
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <p className="hint" id={headingId}>{t('transition.lead', { key: prompt.target.key, title: prompt.target.title })}</p>
        <p className="hint">{t('transition.requiredHint')}</p>
        {need.candidates.length > 1 ? (
          <fieldset className="transition-paths field-required" role="radiogroup" aria-required="true">
            <legend>{t('transition.path.legend')}</legend>
            <p className="hint">{t('transition.path')}</p>
            {need.candidates.map((candidate) => (
              <label key={candidate.id} className="transition-path">
                <input type="radio" name="transition-path" value={candidate.id} checked={transitionId === candidate.id} disabled={busy} onChange={() => setTransitionId(candidate.id)} />
                <span>{candidate.name}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {need.missing.length > 0 ? <h3 className="transition-inputs">{t('transition.inputs')}</h3> : null}
        {need.missing.includes('assignee') ? (
          <Required label={t('transition.field.assignee')}>
            <select aria-required="true" value={values.assignee} disabled={busy} onChange={(event) => set('assignee', event.target.value)}>
              <option value="">{t('transition.field.choose')}</option>
              {(members.data ?? []).map((member) => <option key={member.userId} value={member.userId}>{member.displayName}</option>)}
            </select>
          </Required>
        ) : null}
        {need.missing.includes('priority') ? (
          <Required label={t('transition.field.priority')}>
            <select aria-required="true" value={values.priority} disabled={busy} onChange={(event) => set('priority', event.target.value)}>
              <option value="">{t('transition.field.choose')}</option>
              {PRIORITIES.map((priority) => <option key={priority} value={priority}>{t(`work.priority.${priority}`)}</option>)}
            </select>
          </Required>
        ) : null}
        {need.missing.includes('dueOn') ? (
          <Required label={t('transition.field.dueOn')}>
            <input type="date" aria-required="true" value={values.dueOn} disabled={busy} onChange={(event) => set('dueOn', event.target.value)} />
          </Required>
        ) : null}
        {need.missing.includes('labels') ? (
          <fieldset className="transition-labels field-required" role="group" aria-required="true">
            <legend>{t('transition.field.labels')}</legend>
            {(labels.data ?? []).map((label) => (
              <label key={label.id} className="transition-path">
                <input
                  type="checkbox"
                  checked={values.labels.includes(label.id)}
                  disabled={busy}
                  onChange={(event) => set('labels', event.target.checked ? [...values.labels, label.id] : values.labels.filter((id) => id !== label.id))}
                />
                <span>{label.name}</span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {need.missing.includes('type') ? (
          <Required label={t('transition.field.type')}>
            <select aria-required="true" value={values.type} disabled={busy} onChange={(event) => set('type', event.target.value)}>
              <option value="">{t('transition.field.choose')}</option>
              {(types.data ?? []).map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
            </select>
          </Required>
        ) : null}
        {need.missing.includes('description') ? (
          <div className="field field-required">
            <span>{t('transition.field.description')}</span>
            <Suspense fallback={<p role="status" className="hint">{t('loading')}</p>}>
              <TicketMarkdownEditor
                workspaceId={workspaceId}
                value={values.description}
                onChange={(value) => set('description', value)}
                context="ticket-description"
                toolbar="full"
                label={t('transition.field.description')}
                disabled={busy}
                onSubmit={() => void submit()}
              />
            </Suspense>
          </div>
        ) : null}
        {need.reasonRequired ? (
          <div className="field field-required">
            <span>{t('transition.reason')}</span>
            <ShortMarkdownField label={t('transition.reason')} value={reason} maxChars={REASON_MAX_CHARS} disabled={busy} onChange={setReason} />
            <small className="field-hint">{t('transition.reasonNote')}</small>
          </div>
        ) : null}
        {need.commentRequired ? (
          <div className="field field-required">
            <span>{t('transition.comment')}</span>
            <Suspense fallback={<p role="status" className="hint">{t('loading')}</p>}>
              <TicketMarkdownEditor
                workspaceId={workspaceId}
                value={comment}
                onChange={setComment}
                context="comment"
                toolbar="compact"
                label={t('transition.comment')}
                rows={3}
                disabled={busy}
                onSubmit={() => void submit()}
              />
            </Suspense>
          </div>
        ) : null}
        {message ? <p className="form-error" role="alert">{message}</p> : null}
        {failures.length > 0 ? (
          <ul className="transition-failures" aria-label={t('transition.failed.title')}>
            {failures.map((failure, index) => (
              <li key={index}>{failure.kind === 'FIELD' ? t('transition.failed.FIELD', { field: failure.field ?? '' }) : t(`transition.failed.${failure.kind}` as 'transition.failed.WAS_IN_STATE')}</li>
            ))}
          </ul>
        ) : null}
        <div className="dialog-actions">
          <Button type="button" variant="secondary" onClick={cancel} disabled={busy}>{t('transition.cancel')}</Button>
          <Button type="submit" disabled={busy || !ready} aria-disabled={busy || !ready}>{busy ? t('transition.submitting') : t('transition.submit')}</Button>
        </div>
      </form>
    </TypedDialog>
  )
}
