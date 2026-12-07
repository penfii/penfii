import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../test/renderWithProviders'
import { useClipboardCopy } from './clipboard'

function Copier({ value }: { value: string }) {
  const clipboard = useClipboardCopy()
  return (
    <>
      <button type="button" onClick={() => void clipboard.copy(value)}>copy</button>
      {clipboard.fallback}
    </>
  )
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('the shared copy pattern', () => {
  it('writes through the browser clipboard and shows nothing else when it is allowed', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    localStorage.setItem('penfii.locale', 'en-US')
    renderWithProviders(<Copier value="PFI-1" />)
    fireEvent.click(screen.getByRole('button', { name: 'copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('PFI-1'))
    expect(screen.queryByRole('group')).toBeNull()
  })

  it('shows the value selected for copying by hand when the browser refuses', async () => {
    const writeText = vi.fn().mockRejectedValue(new DOMException('denied', 'NotAllowedError'))
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    localStorage.setItem('penfii.locale', 'en-US')
    renderWithProviders(<Copier value="https://penfii.example.com/invite/abc" />)
    fireEvent.click(screen.getByRole('button', { name: 'copy' }))
    const field = await screen.findByRole('textbox', { name: 'Value to copy by hand' })
    expect((field as HTMLTextAreaElement).value).toBe('https://penfii.example.com/invite/abc')
    // The field is focused and selected by an effect that runs after it is shown, so wait for that state itself.
    await waitFor(() => {
      expect(document.activeElement).toBe(field)
      expect((field as HTMLTextAreaElement).selectionEnd - (field as HTMLTextAreaElement).selectionStart).toBe((field as HTMLTextAreaElement).value.length)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('group')).toBeNull()
  })
})
