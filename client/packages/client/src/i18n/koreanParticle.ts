/**
 * The Korean particle that follows a word, by how the word ends (PFI-178). A sentence that puts a name or a title into it cannot
 * say "을(를)" and leave the choice to the reader: the particle is chosen here and given to the message as a value.
 *
 *  - `topic`      은 / 는
 *  - `object`     을 / 를
 *  - `subject`    이 / 가
 *  - `direction`  으로 / 로 (a word ending in ㄹ takes 로)
 *
 * The last letter or digit decides; a digit is read as its Korean name (8 is 팔, which ends in ㄹ). A word that ends in a Latin letter
 * has no one reading, and a word with no letter or digit at all has nothing to go by: both get the two forms, "을(를)", as before.
 */
export type Particle = 'topic' | 'object' | 'subject' | 'direction'

const FORMS: Record<Particle, { closed: string; open: string; both: string }> = {
  topic: { closed: '은', open: '는', both: '은(는)' },
  object: { closed: '을', open: '를', both: '을(를)' },
  subject: { closed: '이', open: '가', both: '이(가)' },
  direction: { closed: '으로', open: '로', both: '(으)로' },
}

/** Digits by the final sound of their Korean name: 영 일 이 삼 사 오 육 칠 팔 구. */
const DIGIT_END: Record<string, 'closed' | 'open' | 'rieul'> = {
  '0': 'closed', '1': 'rieul', '2': 'open', '3': 'closed', '4': 'open', '5': 'open', '6': 'closed', '7': 'rieul', '8': 'rieul', '9': 'open',
}

function ending(word: string): 'closed' | 'open' | 'rieul' | null {
  const letters = Array.from(word.trim())
  for (let at = letters.length - 1; at >= 0; at -= 1) {
    const char = letters[at] as string
    const code = char.charCodeAt(0) - 0xac00
    if (code >= 0 && code < 11172) {
      const final = code % 28
      return final === 0 ? 'open' : final === 8 ? 'rieul' : 'closed'
    }
    const digit = DIGIT_END[char]
    if (digit) return digit
    // A Latin letter ends in a sound that depends on how the word is read: nothing to go by.
    if (/[A-Za-z]/.test(char)) return null
  }
  return null
}

export function koreanParticle(word: string, particle: Particle): string {
  const forms = FORMS[particle]
  const sound = ending(word)
  if (sound === null) return forms.both
  if (particle === 'direction') return sound === 'closed' ? forms.closed : forms.open
  return sound === 'open' ? forms.open : forms.closed
}
