import type { RichTextDoc } from '@penfii/contracts'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { Editor } from '@tiptap/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { QueryWrapper } from '../../test/queryWrapper'
import { Composer } from './Composer'
import { RichTextEnvContext, type RichTextEnv } from '../../richtext/env'
import type { ReferenceCandidates } from '@penfii/contracts'
import { mentionRank } from './useMentionSearch'

const empty: RichTextDoc = { type: 'doc', content: [{ type: 'paragraph' }] }
const people = [
  { id: 'u-member', name: 'Mina Kim', detail: 'mina', member: true },
  { id: 'u-other', name: 'Minho Park', detail: 'minho', member: false },
]

function setup(search = vi.fn().mockResolvedValue(people), value: RichTextDoc = empty) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  const onSend = vi.fn().mockResolvedValue(true)
  const onChange = vi.fn()
  render(
    <QueryWrapper><I18nProvider>
      <Composer value={value} onChange={onChange} onSend={onSend} messageBodyMaxBytes={10_000} busy={false} label="message" workspaceId="w" searchMentions={search} />
    </I18nProvider></QueryWrapper>,
  )
  const textbox = screen.getByRole('textbox')
  const editor = (textbox as unknown as { editor: Editor }).editor
  return { search, onSend, onChange, textbox, editor }
}

beforeEach(() => localStorage.clear())

describe('@mention picking in the composer', () => {
  it('lists people as soon as @ is typed, then narrows as more is typed', async () => {
    const { search, editor } = setup()
    act(() => { editor.commands.insertContent('@') })
    expect(await screen.findByRole('listbox')).toBeTruthy()
    expect(search).toHaveBeenCalledWith('')
    act(() => { editor.commands.insertContent('m') })
    await waitFor(() => expect(search).toHaveBeenCalledWith('m'))
    const options = screen.getAllByRole('option')
    expect(options.map((o) => o.textContent)).toEqual(['Mina Kimmina', 'Minho Parkminho'.concat('Not a member of this channel')])
    expect(options[1].className).toContain('is-nonmember')
    expect(options[0].className).not.toContain('is-nonmember')
  })

  it('chooses with Enter instead of sending, and stores a USER mention', async () => {
    const { onSend, onChange, textbox, editor } = setup()
    act(() => { editor.commands.insertContent('hi @m') })
    await screen.findByRole('listbox')
    fireEvent.keyDown(textbox, { key: 'ArrowDown', keyCode: 40 })
    fireEvent.keyDown(textbox, { key: 'Enter', keyCode: 13 })
    expect(onSend).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    const last = onChange.mock.calls.at(-1)?.[0] as RichTextDoc
    const mention = JSON.stringify(last).match(/"type":"mention","attrs":\{"occurrenceId":"[^"]+","kind":"USER","userId":"([^"]+)"\}/)
    expect(mention?.[1]).toBe('u-other')
    expect(JSON.stringify(last)).not.toContain('label')
  })

  it('does not send with Enter while the list is open with nothing to choose, and sends once it is closed', async () => {
    const search = vi.fn().mockResolvedValue([])
    const { onSend, textbox, editor } = setup(search, { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ready' }] }] })
    act(() => { editor.commands.insertContent('x @zz') })
    await waitFor(() => expect(search).toHaveBeenCalledWith('zz'))
    expect(await screen.findByText('No one matches')).toBeTruthy()
    fireEvent.keyDown(textbox, { key: 'Enter', keyCode: 13, isComposing: false })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(textbox, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByText('No one matches')).toBeNull())
    fireEvent.keyDown(textbox, { key: 'Enter', keyCode: 13, isComposing: false })
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('does not treat an address as a mention', async () => {
    const { search, editor } = setup()
    act(() => { editor.commands.insertContent('mail me at a@b') })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(search).not.toHaveBeenCalled()
  })
})

describe('Tickets and Docs in the @ list', () => {
  const ticket = { kind: 'TICKET' as const, id: 't1', title: 'Fix login', key: 'PEN-1', context: 'Payments', status: 'Todo', restricted: false }
  const doc = { kind: 'DOC' as const, id: 'd1', title: 'Login notes', key: null, context: null, status: null, restricted: true }
  const answer = (over: Partial<ReferenceCandidates> = {}): ReferenceCandidates => ({ tickets: [ticket], moreTickets: false, docs: [doc], moreDocs: false, ...over })

  function setupWithObjects(searchReferences: RichTextEnv['searchReferences'], people = vi.fn().mockResolvedValue([])) {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
    const onSend = vi.fn().mockResolvedValue(true)
    const onChange = vi.fn()
    const env: RichTextEnv = {
      workspaceId: 'w',
      resolver: { subscribe: () => () => undefined, getVersion: () => 0, want: () => undefined },
      space: undefined,
      navigate: vi.fn(),
      searchReferences,
    }
    render(
      <QueryWrapper><I18nProvider><RichTextEnvContext.Provider value={env}>
        <Composer value={empty} onChange={onChange} onSend={onSend} messageBodyMaxBytes={10_000} busy={false} label="message" workspaceId="w" searchMentions={people} />
      </RichTextEnvContext.Provider></I18nProvider></QueryWrapper>,
    )
    const textbox = screen.getByRole('textbox')
    const editor = (textbox as unknown as { editor: Editor }).editor
    return { onSend, onChange, textbox, editor }
  }

  it('lists readable Tickets and Docs under their headings and stores a picked one as kind and id only', async () => {
    const search = vi.fn().mockResolvedValue(answer())
    const { onSend, onChange, textbox, editor } = setupWithObjects(search)
    act(() => { editor.commands.insertContent('see @log') })
    expect(await screen.findByRole('group', { name: 'Tickets' })).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Docs' }).textContent).toContain('Shared with chosen people')
    expect(search).toHaveBeenCalledWith('log', expect.any(AbortSignal))
    fireEvent.keyDown(textbox, { key: 'Enter', keyCode: 13 })
    expect(onSend).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    const last = JSON.stringify(onChange.mock.calls.at(-1)?.[0])
    expect(last).toContain('{"type":"reference","attrs":{"kind":"TICKET","id":"t1"}}')
    expect(last).not.toContain('Fix login')
  })

  it('offers Try again apart from the choices: Enter does nothing, Tab moves to it, and it asks again', async () => {
    const search = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(answer())
    const { onSend, textbox, editor } = setupWithObjects(search)
    act(() => { editor.commands.insertContent('@log') })
    const again = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.queryByRole('option')).toBeNull()
    fireEvent.keyDown(textbox, { key: 'Enter', keyCode: 13 })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(textbox, { key: 'Tab', keyCode: 9 })
    expect(document.activeElement).toBe(again)
    fireEvent.click(again)
    expect(await screen.findByRole('group', { name: 'Tickets' })).toBeTruthy()
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('drops an answer to an earlier query (A, then B, then A again)', async () => {
    let releaseFirst: (value: ReferenceCandidates) => void = () => undefined
    const search = vi.fn()
      .mockImplementationOnce(() => new Promise<ReferenceCandidates>((resolve) => { releaseFirst = resolve }))
      .mockResolvedValueOnce(answer({ tickets: [{ ...ticket, id: 't2', title: 'Second' }], docs: [] }))
      .mockResolvedValueOnce(answer({ tickets: [{ ...ticket, id: 't3', title: 'Third' }], docs: [] }))
    const { editor } = setupWithObjects(search)
    act(() => { editor.commands.insertContent('@a') })
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1))
    act(() => { editor.commands.insertContent('b') })
    expect(await screen.findByText(/Second/)).toBeTruthy()
    act(() => { editor.commands.deleteRange({ from: editor.state.doc.content.size - 2, to: editor.state.doc.content.size - 1 }) })
    expect(await screen.findByText(/Third/)).toBeTruthy()
    await act(async () => { releaseFirst(answer({ tickets: [{ ...ticket, id: 'old', title: 'Stale' }], docs: [] })) })
    expect(screen.queryByText(/Stale/)).toBeNull()
    expect(screen.getByText(/Third/)).toBeTruthy()
  })
})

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
  function mount(search: (query: string) => Promise<typeof people>, env: RichTextEnv) {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
    const tree = (searchFn: typeof search, current: RichTextEnv) => (
      <QueryWrapper><I18nProvider><RichTextEnvContext.Provider value={current}>
        <Composer value={empty} onChange={vi.fn()} onSend={vi.fn()} messageBodyMaxBytes={10_000} busy={false} label="message" workspaceId="w" searchMentions={searchFn} />
      </RichTextEnvContext.Provider></I18nProvider></QueryWrapper>
    )
    const view = render(tree(search, env))
    const editor = (screen.getByRole('textbox') as unknown as { editor: Editor }).editor
    return { editor, rerender: (searchFn: typeof search, current: RichTextEnv) => view.rerender(tree(searchFn, current)) }
  }
  const baseEnv = (resolver: RichTextEnv['resolver']): RichTextEnv => ({ workspaceId: 'w', resolver, space: undefined, navigate: vi.fn() })
  const resolverA: RichTextEnv['resolver'] = { subscribe: () => () => undefined, getVersion: () => 0, want: () => undefined }

  it('keeps the list open and the typed word when the space of the same workspace arrives or is fetched again', async () => {
    const search = vi.fn().mockResolvedValue(people)
    const env = baseEnv(resolverA)
    const { editor, rerender } = mount(search, env)
    act(() => { editor.commands.insertContent('hi @mi') })
    await screen.findByRole('listbox')
    const calls = search.mock.calls.length
    rerender(search, { ...env, space: { channels: [], dms: [], teams: [] } as unknown as RichTextEnv['space'] })
    rerender(search, { ...env, space: { channels: [], dms: [], teams: [], again: true } as unknown as RichTextEnv['space'] })
    expect(screen.getByRole('listbox')).toBeTruthy()
    expect(screen.getAllByRole('option')).toHaveLength(2)
    // and typing on still searches (the word was not put in the dismissed state)
    act(() => { editor.commands.insertContent('n') })
    await waitFor(() => expect(search).toHaveBeenCalledWith('min'))
    expect(search.mock.calls.length).toBeGreaterThan(calls)
    expect(screen.getAllByRole('option')).toHaveLength(2)
  })

  it('asks again for the word being typed when the people search is replaced (the scope arrived late)', async () => {
    const early = vi.fn().mockResolvedValue([])
    const late = vi.fn().mockResolvedValue(people)
    const env = baseEnv(resolverA)
    const { editor, rerender } = mount(early, env)
    act(() => { editor.commands.insertContent('hi @mi') })
    await waitFor(() => expect(early).toHaveBeenCalledWith('mi'))
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    rerender(late, env)
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2))
    expect(late).toHaveBeenCalledWith('mi')
  })

  it('asks again for a later word too, after an earlier @ was left', async () => {
    const early = vi.fn().mockResolvedValue([])
    const late = vi.fn().mockResolvedValue(people)
    const env = baseEnv(resolverA)
    const { editor, rerender } = mount(early, env)
    act(() => { editor.commands.insertContent('a @x') })
    await waitFor(() => expect(early).toHaveBeenCalledWith('x'))
    act(() => { editor.commands.insertContent(' and @mi') })
    await waitFor(() => expect(early).toHaveBeenCalledWith('mi'))
    rerender(late, env)
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2))
  })

  it('shows nothing of the old scope after the search is replaced, even when its answer comes late', async () => {
    let release: (value: typeof people) => void = () => undefined
    const old = vi.fn().mockImplementation(() => new Promise<typeof people>((resolve) => { release = resolve }))
    const next = vi.fn().mockResolvedValue([{ id: 'u-new', name: 'Nora New', member: true }])
    const env = baseEnv(resolverA)
    const { editor, rerender } = mount(old, env)
    act(() => { editor.commands.insertContent('hi @n') })
    await waitFor(() => expect(old).toHaveBeenCalledWith('n'))
    rerender(next, env)
    await screen.findByText(/Nora New/)
    await act(async () => { release(people) })
    expect(screen.queryByText(/Mina Kim/)).toBeNull()
    expect(screen.getByText(/Nora New/)).toBeTruthy()
  })

  it('closes the list for another workspace or person (a new resolver), and does not reopen what Escape closed', async () => {
    const search = vi.fn().mockResolvedValue(people)
    const env = baseEnv(resolverA)
    const { editor, rerender } = mount(search, env)
    act(() => { editor.commands.insertContent('hi @mi') })
    await screen.findByRole('listbox')
    rerender(search, baseEnv({ ...resolverA }))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())

    act(() => { editor.commands.insertContent(' @mi') })
    await screen.findByRole('listbox')
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    const late = vi.fn().mockResolvedValue(people)
    rerender(late, env)
    rerender(late, { ...env, space: { channels: [], dms: [], teams: [] } as unknown as RichTextEnv['space'] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})
