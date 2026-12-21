import { describe, expect, it } from 'vitest'
import { koreanParticle } from './koreanParticle'

describe('Korean particles (PFI-178)', () => {
  it('follow the last syllable of a Hangul word', () => {
    expect(koreanParticle('프로젝트', 'topic')).toBe('는')
    expect(koreanParticle('채널', 'topic')).toBe('은')
    expect(koreanParticle('프로젝트', 'object')).toBe('를')
    expect(koreanParticle('채널', 'object')).toBe('을')
    expect(koreanParticle('작업', 'subject')).toBe('이')
    expect(koreanParticle('티켓', 'subject')).toBe('이')
    expect(koreanParticle('보드', 'subject')).toBe('가')
  })

  it('give 로 to a word that ends in ㄹ or a vowel and 으로 to any other consonant', () => {
    expect(koreanParticle('채널', 'direction')).toBe('로')
    expect(koreanParticle('프로젝트', 'direction')).toBe('로')
    expect(koreanParticle('작업', 'direction')).toBe('으로')
  })

  it('read a final digit as its Korean name', () => {
    // 일, 칠, 팔 end in ㄹ; 영, 삼, 육 in a consonant; 이, 사, 오, 구 in a vowel.
    expect(koreanParticle('QNWW-001', 'direction')).toBe('로')
    expect(koreanParticle('티켓 8', 'direction')).toBe('로')
    expect(koreanParticle('티켓 3', 'direction')).toBe('으로')
    expect(koreanParticle('티켓 3', 'object')).toBe('을')
    expect(koreanParticle('티켓 2', 'object')).toBe('를')
    expect(koreanParticle('티켓 9', 'topic')).toBe('는')
  })

  it('skip a closing quote or bracket to the last letter', () => {
    expect(koreanParticle('로그인 오류”', 'subject')).toBe('가')
    expect(koreanParticle('결제 (임시)', 'object')).toBe('를')
    expect(koreanParticle('결제 (임시)', 'subject')).toBe('가')
  })

  it('keeps both forms for a word that ends in a Latin letter or has no letter', () => {
    expect(koreanParticle('API', 'object')).toBe('을(를)')
    expect(koreanParticle('API', 'direction')).toBe('(으)로')
    expect(koreanParticle('…', 'topic')).toBe('은(는)')
    expect(koreanParticle('', 'subject')).toBe('이(가)')
  })
})
