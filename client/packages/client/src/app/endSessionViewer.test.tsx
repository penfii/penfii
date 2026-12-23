// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { MediaViewerHost, openMediaViewer } from '../modules/files/mediaViewer'
import { endUserSession } from './userBoundary'

afterEach(cleanup)

describe('the file viewer when the session ends', () => {
  it.each([['signed out', true], ['expired', false]])('is closed (%s): nothing of the file stays over the sign-in page', async (_, forget) => {
    render(<I18nProvider><p>ready</p><MediaViewerHost /></I18nProvider>)
    await screen.findByText('ready')
    await act(async () => openMediaViewer([{ kind: 'image', src: '/v1/attachments/a/content', name: 'plan.png' }]))
    await screen.findByRole('dialog')
    await act(async () => endUserSession(new QueryClient(), { forget }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.body.innerHTML).not.toContain('/v1/attachments/a/content')
  })
})
