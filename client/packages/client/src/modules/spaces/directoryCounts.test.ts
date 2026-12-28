import { describe, expect, it } from 'vitest'
import { teamDirectoryPageEn as messages } from './teamDirectoryPageMessages.en'

// UI-2 R-8: "1 departments". As with Recovery's "1 members" (C-14), a count stands behind its name.
describe('the counts of the Team screens in English', () => {
  it('never put a count before a plural word', () => {
    const texts = Object.values(messages)
    expect(texts.filter((text) => /\{[a-zA-Z]+\} ([a-z]+ )?(departments|teams|people|members|projects|channels)\b/i.test(text))).toEqual([])
  })
})
