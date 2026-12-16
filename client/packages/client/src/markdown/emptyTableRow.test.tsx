import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { ShortMarkdownField } from '../modules/markdown-editor/ShortField'
import { MarkdownView } from './index'

// PFI-109: a table whose last row is intentionally empty is drawn with that row in the preview and in the read view, by the real
// shared renderer; neither changes the source text.

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

const SOURCE = '| Area | State |\n| --- | --- |\n| Docs | Checked |\n|  |  |\n\nafter the table'

function rows(root: ParentNode) {
  return Array.from(root.querySelectorAll('tbody tr')).map((row) => Array.from(row.querySelectorAll('td')).map((cell) => cell.textContent ?? ''))
}

describe('a table with an intentional empty last row (PFI-109)', () => {
  it('is drawn with the empty row in the read view', () => {
    const { container } = render(<I18nProvider><MarkdownView context="document" source={SOURCE} /></I18nProvider>)
    expect(container.querySelectorAll('table')).toHaveLength(1)
    expect(rows(container)).toEqual([['Docs', 'Checked'], ['', '']])
    expect(container.textContent).toContain('after the table')
  })

  it('is drawn with the empty row in the editor preview, and the text in the box stays as written', async () => {
    let current = SOURCE
    const { container } = render(
      <I18nProvider>
        <ShortMarkdownField label="Text" value={current} onChange={(next) => { current = next }} />
      </I18nProvider>,
    )
    const box = await waitFor(() => {
      const found = container.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
      if (!found) throw new Error('editor not loaded')
      return found
    })
    fireEvent.click(screen.getByRole('button', { name: /Format/ }))
    fireEvent.click(await screen.findByRole('tab', { name: 'Preview' }))
    await waitFor(() => expect(rows(container)).toEqual([['Docs', 'Checked'], ['', '']]))
    fireEvent.click(screen.getByRole('tab', { name: 'Write' }))
    expect((container.querySelector<HTMLTextAreaElement>('textarea.md-textarea') ?? box).value).toBe(SOURCE)
    expect(current).toBe(SOURCE)
  })
})
