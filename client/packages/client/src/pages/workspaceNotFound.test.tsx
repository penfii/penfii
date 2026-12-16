import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../i18n/messages'
import { WorkspaceNotFoundPage } from './WorkspaceNotFoundPage'

afterEach(cleanup)
function view(locale: string) {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale)
  return render(
    <MemoryRouter initialEntries={['/w/w1/projects/p1/nope/deeper']}>
      <I18nProvider>
        <Routes><Route path="/w/:workspaceId/*" element={<WorkspaceNotFoundPage />} /></Routes>
      </I18nProvider>
    </MemoryRouter>,
  )
}

// L19: an unknown address inside a workspace is a page of the workspace, with a heading, one sentence of reason and the
// ways on, and it never says whether something hidden is there.
describe('an unknown address inside a workspace (L19)', () => {
  it('says it is not found in one sentence and offers the workspace home and search', () => {
    view('en-US')
    expect(screen.getByRole('heading', { level: 1, name: 'Not found' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Workspace home' }).getAttribute('href')).toBe('/w/w1')
    expect(screen.getByRole('link', { name: 'Search' }).getAttribute('href')).toBe('/w/w1/search')
    expect(document.body.textContent).not.toMatch(/deleted|exists|permission/i)
  })

  it('uses the app word 작업공간 in Korean', () => {
    view('ko-KR')
    expect(screen.getByRole('heading', { level: 1, name: '찾을 수 없습니다' })).toBeTruthy()
    expect(document.body.textContent).toContain('작업공간')
    expect(document.body.textContent).not.toContain('워크스페이스')
  })
})
