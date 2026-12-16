import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReferenceCandidates } from '@penfii/contracts'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { QueryWrapper } from '../../test/queryWrapper'
import { Composer } from './Composer'
import { RichTextEnvContext, type RichTextEnv } from '../../markdown/env'
import { mentionRank } from './useMentionSearch'

// What the screen asks the server and the test does not care about is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({ me: vi.fn(), serverInfo: vi.fn() }))
vi.mock('../../api', () => ({ api }))
beforeEach(() => {
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Dana', email: 'dana@example.test' })
  api.serverInfo.mockResolvedValue({ features: [], limits: {} })
})

const MEMBER = '0a1b2c3d-0000-4000-8000-00000000a001'
const OTHER = '0a1b2c3d-0000-4000-8000-00000000a002'
const TICKET = '0a1b2c3d-0000-4000-8000-00000000b001'
const DOC = '0a1b2c3d-0000-4000-8000-00000000b002'
const people = [
  { id: MEMBER, name: 'Mina Kim', detail: 'mina', member: true },
  { id: OTHER, name: 'Minho Park', detail: 'minho', member: false },
]

const box = () => document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')!
function typeText(text: string) {
  fireEvent.input(box(), { target: { value: text } })
  box().setSelectionRange(text.length, text.length)
  fireEvent.keyUp(box(), { key: 'ArrowRight' })
}
const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(box(), { key, cancelable: true, ...init })
// The Editor waits 150 ms after the last keystroke before it searches; the clock is faked so no load makes that late.
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(160) })

type Search = (query: string) => Promise<typeof people>
const emptyEnv = (over: Partial<RichTextEnv> = {}): RichTextEnv => ({
  workspaceId: 'w',
  resolver: { subscribe: () => () => undefined, getVersion: () => 0, want: () => undefined },
  space: undefined,
  navigate: vi.fn(),
  ...over,
})

function Harness({ search, env, onSend, initial = '' }: { search?: Search; env?: RichTextEnv; onSend: () => Promise<boolean>; initial?: string }) {
  const [value, setValue] = useState(initial)
  const composer = (
    <Composer value={value} onChange={setValue} onSend={onSend} messageBodyMaxBytes={10_000} busy={false} label="message" workspaceId="w" searchMentions={search} />
  )
  // What the composer hands out (drafts, sending) is shown here: the stored form, never the name shown while writing.
  return <QueryWrapper><I18nProvider>{env ? <RichTextEnvContext.Provider value={env}>{composer}</RichTextEnvContext.Provider> : composer}<div data-testid="stored" hidden>{value}</div></I18nProvider></QueryWrapper>
}

function mount(search?: Search, env?: RichTextEnv, initial = '') {
  const onSend = vi.fn().mockResolvedValue(true)
  const view = render(<Harness search={search} env={env} onSend={onSend} initial={initial} />)
  return { onSend, rerender: (next: { search?: Search; env?: RichTextEnv }) => view.rerender(<Harness search={next.search} env={next.env} onSend={onSend} initial={initial} />) }
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  vi.useFakeTimers()
})
afterEach(() => vi.useRealTimers())

describe('@mention picking in the composer', () => {
  it('lists people as soon as @ is typed, then narrows as more is typed, marking people outside the channel', async () => {
    const search = vi.fn<Search>().mockResolvedValue(people)
    mount(search)
    typeText('@')
    await settle()
    expect(screen.getByRole('listbox')).toBeTruthy()
    expect(search).toHaveBeenCalledWith('')
    typeText('@m')
    await settle()
    expect(search).toHaveBeenCalledWith('m')
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Mina Kimmina', 'Minho Parkminho · Not a member of this channel'])
  })

  it('chooses with Enter instead of sending; the box shows the name, what is kept and sent is the neutral link with the id (M38)', async () => {
    const { onSend } = mount(vi.fn<Search>().mockResolvedValue(people))
    typeText('hi @m')
    await settle()
    press('ArrowDown')
    press('Enter')
    expect(onSend).not.toHaveBeenCalled()
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(box().value).toBe(`hi [@Minho Park](penfii:user/${OTHER}) `)
    expect(screen.getByTestId('stored').textContent).toBe(`hi [@](penfii:user/${OTHER}) `)
  })

  it('does not send with Enter while the list is open with nothing to choose, and sends once it is closed', async () => {
    const search = vi.fn<Search>().mockResolvedValue([])
    const { onSend } = mount(search, undefined, 'ready')
    typeText('ready @zz')
    await settle()
    expect(search).toHaveBeenCalledWith('zz')
    expect(screen.getByText('Nothing found.')).toBeTruthy()
    press('Enter')
    expect(onSend).not.toHaveBeenCalled()
    press('Escape')
    expect(screen.queryByRole('listbox')).toBeNull()
    press('Enter')
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('does not treat an address as a mention', async () => {
    const search = vi.fn<Search>().mockResolvedValue(people)
    mount(search)
    typeText('mail me at a@b')
    await settle()
    expect(search).not.toHaveBeenCalled()
  })
})

describe('Tickets and Docs in the @ list', () => {
  const ticket = { kind: 'TICKET' as const, id: TICKET.toUpperCase(), title: 'Fix login', key: 'PEN-1', context: 'Payments', status: 'Todo', restricted: false, updatedAt: null }
  const doc = { kind: 'DOC' as const, id: DOC, title: 'Login notes', key: null, context: null, status: null, restricted: true, updatedAt: null }
  const answer = (over: Partial<ReferenceCandidates> = {}): ReferenceCandidates => ({ tickets: [ticket], moreTickets: false, docs: [doc], moreDocs: false, ...over })

  it('lists readable Tickets and Docs after the people and writes a Ticket as kind and id only', async () => {
    const searchReferences = vi.fn().mockResolvedValue(answer())
    const { onSend } = mount(vi.fn<Search>().mockResolvedValue([]), emptyEnv({ searchReferences }))
    typeText('see @log')
    await settle()
    expect(searchReferences).toHaveBeenCalledWith('log', expect.any(AbortSignal), undefined)
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Fix loginPEN-1 · Payments', 'Login notesShared with chosen people'])
    press('Enter')
    expect(onSend).not.toHaveBeenCalled()
    // The id is written in lower case; neither the key nor the title is stored, though the box shows them.
    expect(box().value).toBe(`see [#PEN-1 Fix login](penfii:ticket/${TICKET}) `)
    expect(screen.getByTestId('stored').textContent).toBe(`see [#](penfii:ticket/${TICKET}) `)
  })

  it('keeps the people when the Ticket search fails, and shows the error only when both fail', async () => {
    const searchReferences = vi.fn().mockRejectedValue(new Error('down'))
    mount(vi.fn<Search>().mockResolvedValue(people), emptyEnv({ searchReferences }))
    typeText('@mi')
    await settle()
    expect(screen.getAllByRole('option')).toHaveLength(2)
    typeText('@mi ')
    cleanupMenu()
    mount(vi.fn<Search>().mockRejectedValue(new Error('down')), emptyEnv({ searchReferences }))
  })

  it('drops an answer to an earlier query', async () => {
    let releaseFirst: (value: ReferenceCandidates) => void = () => undefined
    const searchReferences = vi.fn()
      .mockImplementationOnce(() => new Promise<ReferenceCandidates>((resolve) => { releaseFirst = resolve }))
      .mockResolvedValueOnce(answer({ tickets: [{ ...ticket, title: 'Second' }], docs: [] }))
    mount(vi.fn<Search>().mockResolvedValue([]), emptyEnv({ searchReferences }))
    typeText('@a')
    await settle()
    typeText('@ab')
    await settle()
    expect(screen.getByText(/Second/)).toBeTruthy()
    await act(async () => { releaseFirst(answer({ tickets: [{ ...ticket, title: 'Stale' }], docs: [] })) })
    expect(screen.queryByText(/Stale/)).toBeNull()
  })
})

function cleanupMenu() {
  document.body.innerHTML = ''
}

describe('mentionRank', () => {
  const cathy = { name: 'Cathy Park', username: 'cp', email: 'cathy.park@example.com' }
  it('fits on the name, the username and the part of the email before the @', () => {
    expect(mentionRank('cath', cathy)).toBe(0)
    expect(mentionRank('cp', cathy)).toBe(1)
    expect(mentionRank('cathy.p', { name: 'Kate', email: 'cathy.park@example.com' })).toBe(2)
    expect(mentionRank('par', cathy)).toBe(3)
    expect(mentionRank('thy', cathy)).toBe(4)
    expect(mentionRank('athy.pa', { name: 'Kate', email: 'cathy.park@example.com' })).toBe(5)
  })
  it('never fits on the domain of the email', () => {
    expect(mentionRank('example', cathy)).toBeNull()
    expect(mentionRank('com', cathy)).toBeNull()
    expect(mentionRank('c', { name: 'Bo Peep', email: 'bo@example.com' })).toBeNull()
  })
  it('accepts anyone when nothing is typed', () => {
    expect(mentionRank('', cathy)).toBe(0)
  })
})

describe('@mention list while the workspace data arrives (PFI-025)', () => {
  it('asks again for the word being typed when the people search is replaced (the scope arrived late)', async () => {
    const early = vi.fn<Search>().mockResolvedValue([])
    const late = vi.fn<Search>().mockResolvedValue(people)
    const view = mount(early)
    typeText('hi @mi')
    await settle()
    expect(early).toHaveBeenCalledWith('mi')
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    view.rerender({ search: late })
    await settle()
    expect(screen.getAllByRole('option')).toHaveLength(2)
    expect(late).toHaveBeenCalledWith('mi')
  })

  it('shows nothing of the old scope after the search is replaced, even when its answer comes late', async () => {
    let release: (value: typeof people) => void = () => undefined
    const old = vi.fn<Search>().mockImplementation(() => new Promise<typeof people>((resolve) => { release = resolve }))
    const next = vi.fn<Search>().mockResolvedValue([{ id: '0a1b2c3d-0000-4000-8000-00000000a003', name: 'Nora New', detail: undefined as unknown as string, member: true }])
    const view = mount(old)
    typeText('hi @n')
    await settle()
    view.rerender({ search: next })
    await settle()
    expect(screen.getByText(/Nora New/)).toBeTruthy()
    await act(async () => { release(people) })
    expect(screen.queryByText(/Mina Kim/)).toBeNull()
    expect(screen.getByText(/Nora New/)).toBeTruthy()
  })

  it('does not reopen a list that Escape closed when the space of the same workspace arrives', async () => {
    const search = vi.fn<Search>().mockResolvedValue(people)
    const env = emptyEnv()
    const view = mount(search, env)
    typeText('hi @mi')
    await settle()
    expect(screen.getByRole('listbox')).toBeTruthy()
    press('Escape')
    expect(screen.queryByRole('listbox')).toBeNull()
    view.rerender({ search, env: { ...env, space: { channels: [], dms: [], teams: [] } as unknown as RichTextEnv['space'] } })
    await settle()
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})
