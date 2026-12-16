import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccessEnded } from './AccessEnded'
import { renderWithProviders } from '../test/renderWithProviders'

beforeEach(() => localStorage.setItem('penfii.locale', 'ko-KR'))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('AccessEnded (M53)', () => {
  it('says what happened and shows only my own text, read-only, with 복사 and no retry', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    renderWithProviders(<AccessEnded title="이 작업을 볼 수 없습니다" body="다음 할 일" texts={[{ part: 'comment', text: '확인 부탁드립니다' }]} />)
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '이 작업을 볼 수 없습니다' })).toBeTruthy()
    const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 댓글' })
    expect(box.readOnly).toBe(true)
    expect(box.value).toBe('확인 부탁드립니다')
    expect(screen.getByText(/지금 복사해 두세요/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /다시 시도/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '내가 쓴 댓글 복사' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('확인 부탁드립니다'))
  })

  it('says a kept draft stays in this browser, and shows no text box when nothing was typed', () => {
    renderWithProviders(<AccessEnded title="t" body="b" texts={[{ part: 'body', text: '본문', kept: true }]} />)
    expect(screen.getByText(/이 브라우저에 남아 있어/)).toBeTruthy()
    expect(screen.queryByText('이 브라우저에도 남아 있습니다')).toBeNull()
    cleanup()
    // A comment kept in the browser next to a description held only on screen: the general advice is to copy now,
    // and the comment says it is kept.
    renderWithProviders(<AccessEnded title="t" body="b" texts={[{ part: 'description', text: '설명' }, { part: 'comment', text: '댓글', kept: true }]} />)
    expect(screen.getByText(/지금 복사해 두세요/)).toBeTruthy()
    expect(screen.getAllByText('이 브라우저에도 남아 있습니다')).toHaveLength(1)
    cleanup()
    renderWithProviders(<AccessEnded title="t" body="b" texts={[]} />)
    expect(screen.queryByRole('textbox')).toBeNull()
  })
})
