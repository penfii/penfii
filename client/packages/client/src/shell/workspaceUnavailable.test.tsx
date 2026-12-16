import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WorkspaceUnavailable } from './WorkspaceUnavailable'
import { forgetUnsent, noteUnsent } from '../app/unsent'
import { renderWithProviders } from '../test/renderWithProviders'

beforeEach(() => localStorage.setItem('penfii.locale', 'ko-KR'))
afterEach(() => {
  cleanup()
  forgetUnsent()
})

describe('removed from the Workspace while typing (SI-06, M53)', () => {
  it('says the Workspace cannot be opened and what to do, keeps my unsent text, and leads to my Workspaces', () => {
    noteUnsent('conversation:c1', 'message', '보내려던 메시지')
    renderWithProviders(<WorkspaceUnavailable />, { route: '/w/w1/chat/c1' })
    expect(screen.getByRole('heading', { name: '이 작업공간을 열 수 없습니다' })).toBeTruthy()
    expect(screen.getByText(/관리자에게 문의하세요/)).toBeTruthy()
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 메시지' }).value).toBe('보내려던 메시지')
    expect(screen.getByRole('link', { name: '내 작업공간으로 이동' }).getAttribute('href')).toBe('/')
  })
})
