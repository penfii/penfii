import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { I18nProvider } from '../../i18n/I18nProvider'
import { QueryWrapper } from '../../test/queryWrapper'
import { Composer } from './Composer'

// What the screen asks the server and the test does not care about is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({ me: vi.fn(), serverInfo: vi.fn() }))
vi.mock('../../api', () => ({ api }))
beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.test' })
  api.serverInfo.mockResolvedValue({ features: [], limits: {} })
})

describe('composer enter key', () => {
  it('does not send when Enter is pressed during IME composition', () => {
    const onSend = vi.fn<(fileIds: string[]) => Promise<boolean>>()
    render(
      <QueryWrapper><I18nProvider>
        <Composer value={'안녕'} onChange={() => undefined} onSend={onSend} messageBodyMaxBytes={10_000} busy={false} label="message" workspaceId="workspace" />
      </I18nProvider></QueryWrapper>,
    )
    const textbox = screen.getByRole('textbox')
    fireEvent.keyDown(textbox, { key: 'Enter', shiftKey: false, isComposing: true })
    expect(onSend).not.toHaveBeenCalled()

    const native = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(native, 'isComposing', { get: () => false })
    Object.defineProperty(native, 'keyCode', { get: () => 229 })
    textbox.dispatchEvent(native)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('sends on Enter when the field is not composing, and not on Shift+Enter', () => {
    const onSend = vi.fn<(fileIds: string[]) => Promise<boolean>>()
    render(
      <QueryWrapper><I18nProvider>
        <Composer value={'hello'} onChange={() => undefined} onSend={onSend} messageBodyMaxBytes={10_000} busy={false} label="message" workspaceId="workspace" />
      </I18nProvider></QueryWrapper>,
    )
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', shiftKey: true, isComposing: false, keyCode: 13 })
    expect(onSend).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 })
    expect(onSend).toHaveBeenCalledTimes(1)
  })
})

afterEach(cleanup)

// PFI-161: which key sends is the person's choice on a physical keyboard; Ctrl/⌘+Enter always sends.
describe('composer send key setting (PFI-161)', () => {
  const mount = (onSend: (fileIds: string[]) => Promise<boolean>, value = 'hello') =>
    render(
      <QueryWrapper><I18nProvider>
        <Composer value={value} onChange={() => undefined} onSend={onSend} messageBodyMaxBytes={10_000} busy={false} label="message" workspaceId="workspace" />
      </I18nProvider></QueryWrapper>,
    )
  const press = (init: KeyboardEventInit & { isComposing?: boolean; keyCode?: number }) => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ...init })

  it('says Enter sends and Shift+Enter breaks the line by default', () => {
    mount(vi.fn<(fileIds: string[]) => Promise<boolean>>())
    expect(screen.getByText('Enter to send · Shift+Enter for a new line')).toBeTruthy()
  })

  it('with Ctrl/⌘+Enter chosen, plain Enter makes a line and Ctrl+Enter and ⌘+Enter send', () => {
    localStorage.setItem('penfii.chat.sendKey', 'mod-enter')
    const onSend = vi.fn<(fileIds: string[]) => Promise<boolean>>()
    mount(onSend)
    press({ keyCode: 13 })
    expect(onSend).not.toHaveBeenCalled()
    press({ keyCode: 13, ctrlKey: true })
    expect(onSend).toHaveBeenCalledTimes(1)
    press({ keyCode: 13, metaKey: true })
    expect(onSend).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Ctrl/⌘+Enter to send · Enter for a new line')).toBeTruthy()
  })

  it('sends on Ctrl+Enter in the default mode too', () => {
    const onSend = vi.fn<(fileIds: string[]) => Promise<boolean>>()
    mount(onSend)
    press({ keyCode: 13, ctrlKey: true })
    expect(onSend).toHaveBeenCalledTimes(1)
  })

  it('does not send on the Enter of an input method in either mode, even with Ctrl held', () => {
    const onSend = vi.fn<(fileIds: string[]) => Promise<boolean>>()
    for (const key of ['enter', 'mod-enter']) {
      localStorage.setItem('penfii.chat.sendKey', key)
      const view = mount(onSend, '안녕')
      press({ isComposing: true })
      press({ isComposing: true, ctrlKey: true })
      press({ keyCode: 229, ctrlKey: true })
      view.unmount()
    }
    expect(onSend).not.toHaveBeenCalled()
  })

  it('puts a line break in a code block on Enter in the default mode', () => {
    const onSend = vi.fn<(fileIds: string[]) => Promise<boolean>>()
    mount(onSend, '```\nconst a = 1')
    const box = screen.getByRole<HTMLTextAreaElement>('textbox')
    box.setSelectionRange(box.value.length, box.value.length)
    press({ keyCode: 13 })
    expect(onSend).not.toHaveBeenCalled()
  })

  it('keeps Enter as the send key on a touch device, whatever the setting says', () => {
    localStorage.setItem('penfii.chat.sendKey', 'mod-enter')
    const original = window.matchMedia
    window.matchMedia = ((query: string) => ({ matches: query === '(pointer: coarse)', media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia
    try {
      const onSend = vi.fn<(fileIds: string[]) => Promise<boolean>>()
      mount(onSend)
      press({ keyCode: 13 })
      expect(onSend).toHaveBeenCalledTimes(1)
    } finally {
      window.matchMedia = original
    }
  })
})
