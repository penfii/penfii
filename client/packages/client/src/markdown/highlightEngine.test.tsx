import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const shiki = vi.hoisted(() => ({ createHighlighterCore: vi.fn() }))
vi.mock('shiki/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('shiki/core')>()),
  createHighlighterCore: shiki.createHighlighterCore,
}))

/** An engine that colors each line as one token, counts the slices it tokenizes and runs `onSlice` in each. */
function fakeEngine(onSlice: () => void = () => {}) {
  const codeToTokens = vi.fn((code: string) => {
    onSlice()
    return { tokens: code.split('\n').map((content) => [{ content, color: '#D73A49', offset: 0 }]), grammarState: undefined }
  })
  return { getLoadedLanguages: () => ['typescript'], codeToTokens }
}

// highlight.ts keeps the engine for the page's life: each test starts from a fresh module.
beforeEach(() => {
  vi.resetModules()
  shiki.createHighlighterCore.mockReset()
})

describe('the highlighting engine', () => {
  it('loads again for the next block after a load that failed', async () => {
    const { highlightCode } = await import('./highlight')
    const engine = fakeEngine()
    shiki.createHighlighterCore.mockRejectedValueOnce(new Error('the grammar chunk did not load'))
    shiki.createHighlighterCore.mockResolvedValueOnce(engine)

    const plain = await highlightCode('const a = 1;', 'typescript', 'light')
    expect(plain).toEqual([[{ text: 'const a = 1;' }]])
    const colored = await highlightCode('const a = 1;', 'typescript', 'light')
    expect(colored).toEqual([[{ text: 'const a = 1;', color: '#D73A49' }]])
    expect(shiki.createHighlighterCore).toHaveBeenCalledTimes(2)
    await highlightCode('const b = 2;', 'typescript', 'light')
    expect(shiki.createHighlighterCore).toHaveBeenCalledTimes(2)
  })

  it('stops highlighting a long block once its view is gone', async () => {
    const { HIGHLIGHT_SLICE_CHARS } = await import('./highlight')
    const { CodeBlockView } = await import('./CodeBlockView')
    const { I18nProvider } = await import('../i18n/I18nProvider')
    // The view goes away while the engine works on the first slice: the point between two slices comes after it.
    const during: { slice?: () => void } = {}
    const engine = fakeEngine(() => during.slice?.())
    shiki.createHighlighterCore.mockResolvedValue(engine)
    const line = 'x'.repeat(99)
    const text = Array.from({ length: Math.ceil((HIGHLIGHT_SLICE_CHARS * 4) / 100) }, () => line).join('\n')

    const view = render(
      <I18nProvider>
        <CodeBlockView language="typescript" text={text} />
      </I18nProvider>,
    )
    during.slice = () => {
      during.slice = undefined
      view.unmount()
    }
    await waitFor(() => expect(during.slice).toBeUndefined())
    // Set after the work's own wait for the next slice, so it runs after the work has looked at the signal.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(engine.codeToTokens).toHaveBeenCalledTimes(1)

    const shown = render(
      <I18nProvider>
        <CodeBlockView language="typescript" text={text} />
      </I18nProvider>,
    )
    await waitFor(() => expect(shown.container.querySelectorAll('code span[style]')).toHaveLength(text.split('\n').length))
    expect(engine.codeToTokens.mock.calls.length).toBeGreaterThanOrEqual(5)
  })
})
