import { describe, expect, it } from 'vitest'
import { lifecycleEn } from './lifecycleMessages.en'
import { lifecycleKo } from './lifecycleMessages'
import { lifecycleScreenEn } from './lifecycleScreenMessages.en'
import { lifecycleScreenKo } from './lifecycleScreenMessages'

describe('where the trash is restored', () => {
  it('names the settings entry by the name the settings list shows', () => {
    expect(lifecycleScreenKo['life.card.where']).toContain(`> ${lifecycleKo['life.trash.title']}에서`)
    expect(lifecycleScreenEn['life.card.where']).toContain(`> ${lifecycleEn['life.trash.title']}.`)
  })
})
