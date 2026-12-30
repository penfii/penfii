import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ me: vi.fn(), setMyLocale: vi.fn() }))
vi.mock('../api', () => ({ api }))

import { LanguageSetting } from './LanguageSetting'
import { renderWithProviders } from '../test/renderWithProviders'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockReset().mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'A', notificationLocale: 'ko-KR' })
  api.setMyLocale.mockReset()
})
afterEach(cleanup)

describe('PFI-358: the language of the screen and of e-mail and push', () => {
  it('saves nothing on its own, and offers to use the screen\'s language when they differ', async () => {
    api.setMyLocale.mockResolvedValue({ locale: 'en-US', notificationLocale: 'en-US' })
    renderWithProviders(<LanguageSetting />)
    expect(await screen.findByText('E-mail and push language: 한국어')).toBeTruthy()
    expect(api.setMyLocale).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Use English for e-mail and push' }))
    expect(await screen.findByText('E-mail and push language: English')).toBeTruthy()
    expect(api.setMyLocale).toHaveBeenCalledWith('en-US')
    expect(screen.queryByRole('button', { name: /for e-mail and push/ })).toBeNull()
  })

  it('sends a second choice only after the first is answered, so the account ends with the later one', async () => {
    api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'A', notificationLocale: 'en-US' })
    let answerFirst = () => {}
    api.setMyLocale
      .mockImplementationOnce(() => new Promise((resolve) => { answerFirst = () => resolve({ locale: 'ko-KR', notificationLocale: 'ko-KR' }) }))
      .mockResolvedValue({ locale: 'en-US', notificationLocale: 'en-US' })
    renderWithProviders(<LanguageSetting />)
    await screen.findByText('E-mail and push language: English')
    fireEvent.click(screen.getByRole('radio', { name: '한국어' }))
    fireEvent.click(screen.getByRole('radio', { name: 'English' }))
    await act(async () => {})
    expect(api.setMyLocale.mock.calls).toEqual([['ko-KR']])
    await act(async () => answerFirst())
    await waitFor(() => expect(api.setMyLocale.mock.calls).toEqual([['ko-KR'], ['en-US']]))
    expect(await screen.findByText('E-mail and push language: English')).toBeTruthy()
  })

  it('changes both when a language is chosen, and keeps the old line with an error when saving fails', async () => {
    api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'A', notificationLocale: 'en-US' })
    api.setMyLocale.mockRejectedValue(new Error('offline'))
    renderWithProviders(<LanguageSetting />)
    await screen.findByText('E-mail and push language: English')
    fireEvent.click(screen.getByRole('radio', { name: '한국어' }))
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
    expect(api.setMyLocale).toHaveBeenCalledWith('ko-KR')
    // The screen is Korean now; the line still says what is saved.
    expect(await screen.findByText('메일·푸시 알림 언어: English')).toBeTruthy()
    expect(screen.getByRole('button', { name: '메일과 푸시도 한국어로' })).toBeTruthy()
  })
})
