import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { mergeUnits, sameValue, useVersionedDraft, type Versioned } from './useVersionedDraft'

type Form = { name: string; days: number; extra?: Record<string, number> }
const merge = mergeUnits<Form>([
  { key: 'name', pick: (form) => form.name, put: (into, from) => ({ ...into, name: from.name }) },
  { key: 'days', pick: (form) => form.days, put: (into, from) => ({ ...into, days: from.days }) },
])
const at = (version: number, name: string, days = 1, readAt = version): Versioned<Form> => ({ value: { name, days }, version, readAt })
const refusal = new ApiError(403, 'forbidden', 'no')

type Props = { id?: string; latest?: Versioned<Form>; error?: unknown }

function mount(initial: Props) {
  const view = renderHook((props: Props) => useVersionedDraft<Form>({ id: props.id ?? 'a', latest: props.latest, error: props.error, merge }), { initialProps: initial })
  return {
    get draft() { return view.result.current },
    server: (props: Props) => view.rerender(props),
    type: (patch: Partial<Form>) => act(() => view.result.current.edit((form) => ({ ...form, ...patch }))),
  }
}

/** A read held until the test answers it. */
function held() {
  let resolve!: (answer: Versioned<Form>) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<Versioned<Form>>((ok, no) => { resolve = ok; reject = no })
  return { read: () => promise, resolve, reject }
}

afterEach(cleanup)

describe('useVersionedDraft', () => {
  it('follows new answers while nothing was typed', () => {
    const form = mount({})
    expect(form.draft.value).toBeUndefined()
    form.server({ latest: at(1, 'abc') })
    expect(form.draft.value).toEqual({ name: 'abc', days: 1 })
    form.server({ latest: at(2, 'xyz') })
    expect(form.draft.value?.name).toBe('xyz')
    expect(form.draft.baseVersion).toBe(2)
    expect(form.draft.dirty).toBe(false)
    expect(form.draft.changedElsewhere).toBe(false)
  })

  it('keeps what was typed, and the version it started from, when someone else saves', () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'mine' })
    form.server({ latest: at(2, 'theirs') })
    expect(form.draft.value?.name).toBe('mine')
    expect(form.draft.baseVersion).toBe(1)
    expect(form.draft.changedElsewhere).toBe(true)
  })

  it('does not swap in the other value when the typing passes through the starting one', () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'abcd' })
    form.server({ latest: at(2, 'xyz') })
    form.type({ name: 'abc' })
    expect(form.draft.value?.name).toBe('abc')
    expect(form.draft.baseVersion).toBe(1)
    expect(form.draft.changedElsewhere).toBe(true)
    // The next answer that does arrive is followed.
    form.server({ latest: at(2, 'xyz', 1, 3) })
    expect(form.draft.value?.name).toBe('xyz')
  })

  it('ignores an older answer and takes the same version with another value', () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'mine' })
    act(() => form.draft.saved({ name: 'mine', days: 1 }, at(2, 'mine')))
    // The cache from before the save comes back.
    form.server({ latest: at(1, 'abc', 1, 9) })
    expect(form.draft.value?.name).toBe('mine')
    expect(form.draft.baseVersion).toBe(2)
    expect(form.draft.changedElsewhere).toBe(false)
    form.server({ latest: at(2, 'mine', 7) })
    expect(form.draft.value?.days).toBe(7)
  })

  it('takes the saved answer as the start and keeps only what was typed after sending', () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'mine' })
    const sent = form.draft.value!
    const saved = form.draft.saved
    form.type({ days: 30 })
    act(() => saved(sent, at(2, 'Mine')))
    expect(form.draft.value).toEqual({ name: 'Mine', days: 30 })
    expect(form.draft.baseVersion).toBe(2)
    expect(form.draft.dirty).toBe(true)
    // Saving again at once sends the version just received.
    act(() => form.draft.saved({ name: 'Mine', days: 30 }, at(3, 'Mine', 30)))
    expect(form.draft.baseVersion).toBe(3)
    expect(form.draft.dirty).toBe(false)
  })

  it.each([
    ['only I changed it', { name: 'mine' }, at(2, 'abc', 1), { name: 'mine', days: 1 }, []],
    ['only they changed it', {}, at(2, 'theirs', 1), { name: 'theirs', days: 1 }, []],
    ['each changed another item', { days: 30 }, at(2, 'theirs', 1), { name: 'theirs', days: 30 }, []],
    ['both changed it differently', { name: 'mine' }, at(2, 'theirs', 5), { name: 'mine', days: 5 }, ['name']],
    ['both changed it the same', { name: 'same' }, at(2, 'same', 1), { name: 'same', days: 1 }, []],
  ])('applies my changes on the latest values: %s', async (_case, typed, latest, expected, both) => {
    const form = mount({ latest: at(1, 'abc') })
    form.type(typed)
    act(() => form.draft.conflict())
    expect(form.draft.phase).toBe('conflict')
    await act(() => form.draft.applyMine(async () => latest))
    expect(form.draft.value).toEqual(expected)
    expect(form.draft.both).toEqual(both)
    expect(form.draft.baseVersion).toBe(2)
    expect(form.draft.phase).toBe('applied')
  })

  it('takes the latest value of one item both changed', async () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'mine', days: 30 })
    await act(() => form.draft.applyMine(async () => at(2, 'theirs')))
    act(() => form.draft.takeItem('name'))
    expect(form.draft.value).toEqual({ name: 'theirs', days: 30 })
    expect(form.draft.both).toEqual([])
  })

  it('stays in conflict until the person chooses, keeps the input when the read fails, and can conflict again', async () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'mine' })
    act(() => form.draft.conflict())
    form.server({ latest: at(2, 'theirs') })
    form.type({ days: 2 })
    expect(form.draft.phase).toBe('conflict')

    const failing = held()
    let applying!: Promise<void>
    act(() => { applying = form.draft.applyMine(failing.read) })
    expect(form.draft.applying).toBe(true)
    await act(async () => { failing.reject(new Error('offline')); await applying })
    expect(form.draft.phase).toBe('applyFailed')
    expect(form.draft.value).toEqual({ name: 'mine', days: 2 })
    expect(form.draft.baseVersion).toBe(1)

    await act(() => form.draft.applyMine(async () => at(2, 'theirs')))
    expect(form.draft.phase).toBe('applied')
    act(() => form.draft.conflict())
    expect(form.draft.phase).toBe('conflict')
  })

  it('throws the input away for the latest values on request', async () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'mine' })
    act(() => form.draft.conflict())
    await act(() => form.draft.takeLatest(async () => at(2, 'theirs', 4)))
    expect(form.draft.value).toEqual({ name: 'theirs', days: 4 })
    expect(form.draft.phase).toBe('idle')
    expect(form.draft.dirty).toBe(false)
  })

  it('keeps the form through a failed read that is not a refusal', () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'mine' })
    form.server({ latest: at(1, 'abc'), error: new ApiError(500, 'internal', 'x') })
    expect(form.draft.closed).toBe(false)
    expect(form.draft.value?.name).toBe('mine')
  })

  it('closes on a refusal, stays closed while asked again, and opens fresh on a new answer', () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'mine' })
    const saved = form.draft.saved
    form.server({ error: refusal })
    expect(form.draft.closed).toBe(true)
    expect(form.draft.value).toBeUndefined()
    expect(form.draft.latestValue).toBeUndefined()
    expect(form.draft.lost?.value.name).toBe('mine')
    expect(form.draft.lost?.base.name).toBe('abc')
    // Asked again: the error is gone, nothing has arrived.
    form.server({})
    expect(form.draft.closed).toBe(true)
    // The answer to the save that was on its way.
    act(() => saved({ name: 'mine', days: 1 }, at(2, 'mine')))
    expect(form.draft.closed).toBe(true)
    expect(form.draft.value).toBeUndefined()
    form.server({ latest: at(3, 'new') })
    expect(form.draft.closed).toBe(false)
    expect(form.draft.value?.name).toBe('new')
    expect(form.draft.lost).toBeNull()
    // Nor does it change the form that was opened anew.
    act(() => saved({ name: 'mine', days: 1 }, at(9, 'mine')))
    expect(form.draft.value?.name).toBe('new')
    expect(form.draft.baseVersion).toBe(3)
  })

  it('keeps nothing of an untouched form that is refused', () => {
    const form = mount({ latest: at(1, 'abc') })
    form.server({ error: refusal })
    expect(form.draft.lost).toBeNull()
  })

  it('does not carry the draft to another target', async () => {
    const form = mount({ latest: at(1, 'abc') })
    form.type({ name: 'mine' })
    const reading = held()
    let applying!: Promise<void>
    act(() => { applying = form.draft.applyMine(reading.read) })
    form.server({ id: 'b', latest: at(1, 'other') })
    expect(form.draft.value).toEqual({ name: 'other', days: 1 })
    await act(async () => { reading.resolve(at(2, 'theirs')); await applying })
    expect(form.draft.value).toEqual({ name: 'other', days: 1 })
    expect(form.draft.baseVersion).toBe(1)
  })

  it('without versions, keeps what was typed and lets the rest follow', () => {
    const form = mount({ latest: { value: { name: 'abc', days: 1 } } })
    form.type({ name: 'mine' })
    form.server({ latest: { value: { name: 'theirs', days: 7 } } })
    expect(form.draft.value).toEqual({ name: 'mine', days: 7 })
    act(() => form.draft.reset())
    expect(form.draft.value?.name).toBe('theirs')
    form.server({ latest: { value: { name: 'newer', days: 7 } } })
    expect(form.draft.value?.name).toBe('newer')
  })

  it('compares structurally: key order and a missing key make no change', () => {
    expect(sameValue({ a: 1, b: [{ c: 2, d: undefined }] }, { b: [{ c: 2 }], a: 1 })).toBe(true)
    expect(sameValue([1, 2], [2, 1])).toBe(false)
    expect(sameValue(null, {})).toBe(false)
    const form = mount({ latest: { value: { name: 'abc', days: 1, extra: { x: 1, y: 2 } }, version: 1 } })
    form.type({ extra: { y: 2, x: 1 } })
    expect(form.draft.dirty).toBe(false)
  })
})
