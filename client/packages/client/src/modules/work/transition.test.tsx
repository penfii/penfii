import { StrictMode } from 'react'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ getProjectMembers: vi.fn(), getProjectLabels: vi.fn(), getProjectTicketTypes: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { renderWithProviders } from '../../test/renderWithProviders'
import { useTransitionFlow, type TransitionOutcome } from './transition'
import { moveErrorKey } from './moveErrors'

const target = { id: 't1', key: 'PFI-001', title: 'Login', projectId: 'p' }
const needInput = (extra: Record<string, unknown> = {}) => new ApiError(422, 'transition_input_required', 'needs input', { missing: [{ field: 'assignee', rule: 'INPUT' }], reasonRequired: false, commentRequired: false, ...extra })

let outcome: TransitionOutcome | null = null
// Each test is one generation. A dialog a test leaves open is settled ("cancelled") when cleanup unmounts it, a microtask
// later; without the check that answer landed in the NEXT test's `outcome` and could overwrite its own (seen once in a full run).
let generation = 0
function Host({ attempt }: { attempt: (extra: Record<string, unknown>) => Promise<unknown> }) {
  const flow = useTransitionFlow()
  return (
    <>
      <button type="button" onClick={() => {
        const mine = generation
        void flow.run(target, 'Done', attempt).then((value) => { if (mine === generation) outcome = value })
      }}>go</button>
      {flow.dialog}
    </>
  )
}
const mount = (attempt: (extra: Record<string, unknown>) => Promise<unknown>) => renderWithProviders(<Host attempt={attempt} />, { route: '/', path: '/' })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  generation += 1
  outcome = null
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getProjectMembers.mockResolvedValue([{ userId: 'u1', displayName: 'Mina' }])
  api.getProjectLabels.mockResolvedValue([])
  api.getProjectTicketTypes.mockResolvedValue([])
})
afterEach(cleanup)

// The dialog is opened by an effect after it is mounted (`showModal` in Dialog), so for a moment its content is in the DOM but
// not reachable by role: a jsdom <dialog> without `open` is hidden. `findByLabelText` and a DOM query find it in that moment, and
// a `getByRole` right after them then failed now and then on a loaded machine. A test that goes on with role queries first waits
// for the dialog itself, which is found only once it is open.
const opened = () => screen.findByRole('dialog')

async function reasonBox() {
  return waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>('.short-markdown-field textarea.md-textarea')
    if (!found) throw new Error('reason editor not loaded')
    return found
  })
}

describe('a status change that needs a choice or input', () => {
  it('goes through without a dialog when the server asks for nothing', async () => {
    const attempt = vi.fn().mockResolvedValue({})
    mount(attempt)
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(outcome).toEqual({ ok: true }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(attempt).toHaveBeenCalledWith({})
  })

  it('asks for the missing input, sends it with the path and keeps it when the server refuses again', async () => {
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(needInput())
      .mockRejectedValueOnce(new ApiError(422, 'transition_validation_failed', 'no', { failures: [{ ruleIndex: 0, kind: 'CHILDREN_FINISHED' }] }))
      .mockResolvedValueOnce({})
    mount(attempt)
    fireEvent.click(screen.getByText('go'))
    await opened()
    const select = await screen.findByLabelText('Assignee')
    const submit = screen.getByRole('button', { name: 'Change' })
    expect((submit as HTMLButtonElement).disabled).toBe(true)
    expect(select.getAttribute('aria-required')).toBe('true')
    expect(screen.getByText('Items marked * are required.')).toBeTruthy()
    // The member list has arrived, checked on the select itself: a role query over the whole document is slow
    // enough under load to use up the wait on its own, though the answer is already there.
    await waitFor(() => expect([...document.querySelectorAll<HTMLOptionElement>('select[aria-required] option')].map((option) => option.textContent)).toContain('Mina'))
    fireEvent.change(select, { target: { value: 'u1' } })
    expect((submit as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(submit)
    await screen.findByText('Every child ticket must be finished.')
    expect(attempt).toHaveBeenLastCalledWith({ inputs: { assignee: 'u1' } })
    expect((screen.getByLabelText('Assignee') as HTMLSelectElement).value).toBe('u1')
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    await waitFor(() => expect(outcome).toEqual({ ok: true }))
    expect(attempt).toHaveBeenCalledTimes(3)
  })

  it('asks which path to take, and reason and comment when the transition requires them', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(new ApiError(409, 'transition_selection_required', 'choose', { candidates: [{ id: 'a', name: 'Review' }, { id: 'b', name: 'Skip review' }] })).mockResolvedValueOnce({})
    mount(attempt)
    fireEvent.click(screen.getByText('go'))
    const review = await screen.findByRole('radio', { name: 'Review' })
    const submit = screen.getByRole('button', { name: 'Change' })
    expect((submit as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(review)
    expect((submit as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(submit)
    await waitFor(() => expect(outcome).toEqual({ ok: true }))
    expect(attempt).toHaveBeenLastCalledWith({ transitionId: 'a' })
  })

  it('previews and submits the required transition comment as Markdown', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(needInput({ missing: [], commentRequired: true })).mockResolvedValueOnce({})
    mount(attempt)
    fireEvent.click(screen.getByText('go'))
    const comment = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Comment' })
    const source = '**Reviewed**  \nsecond line\n'
    fireEvent.change(comment, { target: { value: source } })
    fireEvent.click(screen.getByRole('button', { name: 'Format' })); fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect((await screen.findByText('Reviewed')).tagName).toBe('STRONG')
    fireEvent.click(screen.getByRole('tab', { name: 'Write' }))
    fireEvent.keyDown(comment, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(outcome).toEqual({ ok: true }))
    expect(attempt).toHaveBeenLastCalledWith({ comment: source })
  })

  it('points at the new fields, not away from the dialog, when the chosen path asks for input', async () => {
    const attempt = vi.fn()
      .mockRejectedValueOnce(new ApiError(409, 'transition_selection_required', 'choose', { candidates: [{ id: 'a', name: 'Start' }, { id: 'b', name: 'Start with input' }] }))
      .mockRejectedValueOnce(needInput({ missing: [{ field: 'priority', rule: 'INPUT' }] }))
    mount(attempt)
    fireEvent.click(screen.getByText('go'))
    fireEvent.click(await screen.findByRole('radio', { name: 'Start with input' }))
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('This path needs more. Fill in the items marked * below.')
    expect(screen.getByLabelText(/Priority/)).toBeTruthy()
  })

  it('asks for the reason in the short Markdown field, sends it as written, and refuses one over 500 characters (PFI-106)', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(needInput({ reasonRequired: true, missing: [] })).mockResolvedValueOnce({})
    mount(attempt)
    fireEvent.click(screen.getByText('go'))
    await opened()
    const box = await reasonBox()
    const change = screen.getByRole('button', { name: 'Change' }) as HTMLButtonElement
    expect(change.disabled, 'a required reason is needed').toBe(true)
    fireEvent.input(box, { target: { value: '가'.repeat(501) } })
    expect(document.querySelector('.short-count')?.textContent).toBe('501 of 500 characters · 1 over the limit, so it cannot be saved. Shorten it by 1.')
    expect(change.disabled).toBe(true)
    fireEvent.input(box, { target: { value: '  waiting for **legal**\n- a  ' } })
    await waitFor(() => expect(change.disabled).toBe(false))
    fireEvent.click(change)
    await waitFor(() => expect(attempt).toHaveBeenLastCalledWith({ reason: 'waiting for **legal**\n- a' }))
    await waitFor(() => expect(outcome).toEqual({ ok: true }))
  })

  it('does not send twice while a request runs and leaves the ticket alone on Cancel', async () => {
    let finish: (value: unknown) => void = () => undefined
    const attempt = vi.fn().mockRejectedValueOnce(needInput({ missing: [{ field: 'priority', rule: 'INPUT' }], reasonRequired: true })).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    mount(attempt)
    fireEvent.click(screen.getByText('go'))
    await opened()
    fireEvent.change(await screen.findByLabelText('Priority'), { target: { value: 'HIGH' } })
    fireEvent.input(await reasonBox(), { target: { value: 'customer waiting' } })
    const submit = screen.getByRole('button', { name: 'Change' })
    fireEvent.click(submit)
    fireEvent.click(submit)
    expect(attempt).toHaveBeenCalledTimes(2)
    expect(attempt).toHaveBeenLastCalledWith({ inputs: { priority: 'HIGH' }, reason: 'customer waiting' })
    finish({})
    await waitFor(() => expect(outcome).toEqual({ ok: true }))
  })

  // The order that made a test fail now and then (PFI-142), held still: the dialog's content is in the DOM at the commit, and
  // it can be reached by role only after the effect that opens it has run. Here the effect's `showModal` waits for the test.
  it('has its content in the DOM before it can be reached by role, so a test waits for the open dialog', async () => {
    const showModal = HTMLDialogElement.prototype.showModal
    const held: Array<() => void> = []
    const spy = vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) { held.push(() => showModal.call(this)) })
    try {
      mount(vi.fn().mockRejectedValueOnce(needInput()))
      fireEvent.click(screen.getByText('go'))
      await screen.findByLabelText('Assignee')
      expect(screen.queryByRole('button', { name: 'Change' })).toBeNull()
      expect(screen.queryByRole('dialog')).toBeNull()
      // The effect that calls `showModal` may run after the content is in the DOM: wait for the call instead of assuming it came.
      await waitFor(() => expect(held.length).toBeGreaterThan(0))
      held.forEach((open) => open())
      await opened()
      expect(screen.getByRole('button', { name: 'Change' })).toBeTruthy()
    } finally {
      spy.mockRestore()
    }
  })

  it('reports Cancel as a cancelled change, not a failure', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(needInput())
    mount(attempt)
    fireEvent.click(screen.getByText('go'))
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(outcome).toEqual({ ok: false, cause: null, cancelled: true }))
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('hands a plain refusal back to the caller', async () => {
    const refusal = new ApiError(403, 'transition_not_allowed', 'no path')
    mount(vi.fn().mockRejectedValue(refusal))
    fireEvent.click(screen.getByText('go'))
    await waitFor(() => expect(outcome).toEqual({ ok: false, cause: refusal, cancelled: false }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(moveErrorKey(refusal)).toBe('work.move.transitionNotAllowed')
    expect(moveErrorKey(new ApiError(403, 'transition_forbidden', 'x'))).toBe('work.move.transitionForbidden')
  })

  // The app runs in StrictMode: React mounts, unmounts and mounts an effect once more. That must not answer the caller
  // ("cancelled") while the dialog is open, or a drop is put back although the change is still being asked for (D1).
  it('keeps the caller waiting while the dialog is open under StrictMode, then answers with the result', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(needInput()).mockResolvedValueOnce({})
    renderWithProviders(<StrictMode><Host attempt={attempt} /></StrictMode>, { route: '/', path: '/' })
    fireEvent.click(screen.getByText('go'))
    await opened()
    const select = await screen.findByLabelText('Assignee')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(outcome).toBeNull()
    // The member list has arrived, checked on the select itself: a role query over the whole document is slow
    // enough under load to use up the wait on its own, though the answer is already there.
    await waitFor(() => expect([...document.querySelectorAll<HTMLOptionElement>('select[aria-required] option')].map((option) => option.textContent)).toContain('Mina'))
    fireEvent.change(select, { target: { value: 'u1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    await waitFor(() => expect(outcome).toEqual({ ok: true }))
  })
})
