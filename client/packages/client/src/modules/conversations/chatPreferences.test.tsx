import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { purgeUserStorage } from '../../app/userBoundary'
import { ChatDisplaySettings } from './ChatDisplaySettings'
import { useChatDensity, useSendKey } from './chatPreferences'

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
})
afterEach(cleanup)

describe('the chat display preferences (PFI-161, PFI-162)', () => {
  it('start as the basic density and Enter to send', () => {
    expect(renderHook(() => useChatDensity()).result.current[0]).toBe('basic')
    expect(renderHook(() => useSendKey()).result.current[0]).toBe('enter')
  })

  it('are kept in this browser, and read again after a reload', () => {
    const density = renderHook(() => useChatDensity())
    act(() => density.result.current[1]('compact'))
    expect(localStorage.getItem('penfii.chat.density')).toBe('compact')
    expect(renderHook(() => useChatDensity()).result.current[0]).toBe('compact')
    const key = renderHook(() => useSendKey())
    act(() => key.result.current[1]('mod-enter'))
    expect(renderHook(() => useSendKey()).result.current[0]).toBe('mod-enter')
  })

  it('ignore a value nobody offers', () => {
    localStorage.setItem('penfii.chat.density', 'huge')
    localStorage.setItem('penfii.chat.sendKey', 'space')
    expect(renderHook(() => useChatDensity()).result.current[0]).toBe('basic')
    expect(renderHook(() => useSendKey()).result.current[0]).toBe('enter')
  })

  it('follow the person, not the browser: the next person to sign in does not inherit them', () => {
    localStorage.setItem('penfii.chat.density', 'compact')
    localStorage.setItem('penfii.chat.sendKey', 'mod-enter')
    purgeUserStorage()
    expect(localStorage.getItem('penfii.chat.density')).toBeNull()
    expect(localStorage.getItem('penfii.chat.sendKey')).toBeNull()
  })

  it('are changed in Settings with two groups of choices, each saying what it does', () => {
    render(<I18nProvider><ChatDisplaySettings /></I18nProvider>)
    expect(screen.getByRole('group', { name: 'Chat message layout' })).toBeTruthy()
    expect(screen.getByRole('group', { name: 'Sending messages' })).toBeTruthy()
    expect(screen.getByText('Enter breaks the line; Ctrl or ⌘ with Enter sends. Not used on a phone or a touch keyboard.')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: /One line/ }))
    expect(localStorage.getItem('penfii.chat.density')).toBe('compact')
    fireEvent.click(screen.getByRole('radio', { name: /Ctrl/ }))
    expect(localStorage.getItem('penfii.chat.sendKey')).toBe('mod-enter')
  })
})
