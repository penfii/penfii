// UI-2-A-2: the search's refusals are shown as they are written; no Markdown is read in them.
import { describe, expect, it } from 'vitest'
import { attentionPageKo as ko } from './pageMessages'
import { attentionPageEn as en } from './pageMessages.en'

describe('the text of a refused search term', () => {
  it.each([['ko', ko], ['en', en]])('has no Markdown marks in %s', (_, messages) => {
    const errors = Object.entries(messages).filter(([key]) => key.startsWith('search2.error.'))
    expect(errors.length).toBeGreaterThan(5)
    for (const [key, text] of errors) expect(text, key).not.toContain('`')
  })
})
