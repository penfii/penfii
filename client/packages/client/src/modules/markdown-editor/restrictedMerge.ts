import { lineMatch, mergeText, type MergeLabels, type MergeResult } from './mergeText'

/**
 * A three-way merge that keeps hidden references (M63, CONTRACT.md 4.4).
 *
 * A `penfii:restricted/<token>` is issued per viewer, object, revision and position, so the token for one hidden reference
 * differs between the text the person started from (base, and their own text) and the latest text, and the client cannot
 * learn what either points at. What the client can see is where they sit: where a line of the base and a line of the latest
 * are the same once every token is made one generic sign, their tokens are the same references in the same order (the
 * latest did not touch that line). Those pairs give each base token its token of the latest. Lines that look alike (a list
 * of hidden references) are paired only while both texts have as many of them: with one gone, which one it was cannot be
 * known, and a guess would put the person's words next to another object without anyone seeing it.
 *
 * All three texts are then written with one placeholder per reference, merged as text, and written back with tokens of the
 * latest only, which the server accepts against the latest revision. A reference of the person's text with no partner in
 * the latest (the other person removed it or changed its line) cannot be carried: it is taken out and counted, never
 * silently, and never sent as an old token. No id is ever learned or needed.
 */
export type Reapplied = MergeResult & {
  /** Hidden references of the person's text that the result does not carry. */
  dropped: number
}

const TOKEN_LINK = /!?\[restricted\]\(penfii:restricted\/[A-Za-z0-9_-]{8,64}\)/g
/** Whether a text has any token (no `g` flag: `test` on a global pattern moves its `lastIndex`). */
const HAS_TOKEN = /\[restricted\]\(penfii:restricted\//
const GENERIC = '\uE000'
const PLACEHOLDER = /\uE001(\d+)\uE002/g
const placeholder = (id: number) => `\uE001${String(id)}\uE002`
const generic = (line: string) => line.replace(TOKEN_LINK, (link) => (link.startsWith('!') ? `!${GENERIC}` : GENERIC))

function countOf(lines: string[]): Map<string, number> {
  const count = new Map<string, number>()
  for (const line of lines) if (line.includes(GENERIC)) count.set(line, (count.get(line) ?? 0) + 1)
  return count
}

type Identities = {
  /** Writes a text with placeholders; `latest` tokens without a base partner get their own identity. */
  encode: (text: string, side: 'base' | 'latest') => string
  /** The latest's token for an identity, if it has one. */
  carry: Map<number, string>
}

function identities(base: string, latest: string): Identities {
  const ids = new Map<string, number>()
  const carry = new Map<number, string>()
  const latestIds = new Map<string, number>()
  const idOf = (link: string) => {
    let id = ids.get(link)
    if (id === undefined) {
      id = ids.size + latestIds.size
      ids.set(link, id)
    }
    return id
  }
  const baseLines = base.split('\n')
  const latestLines = latest.split('\n')
  const baseForms = baseLines.map(generic)
  const latestForms = latestLines.map(generic)
  const baseCount = countOf(baseForms)
  const latestCount = countOf(latestForms)
  const match = lineMatch(baseForms, latestForms)
  match.forEach((j, i) => {
    const form = baseForms[i]!
    if (j < 0 || !form.includes(GENERIC) || baseCount.get(form) !== latestCount.get(form)) return
    const mine = baseLines[i]!.match(TOKEN_LINK) ?? []
    const theirs = latestLines[j]!.match(TOKEN_LINK) ?? []
    mine.forEach((link, k) => {
      const partner = theirs[k]
      const id = idOf(link)
      if (partner === undefined || carry.has(id) || latestIds.has(partner)) return
      carry.set(id, partner)
      latestIds.set(partner, id)
    })
  })
  const encode = (text: string, side: 'base' | 'latest') => text.replace(TOKEN_LINK, (link) => {
    if (side === 'base') return placeholder(idOf(link))
    let id = latestIds.get(link)
    if (id === undefined) {
      id = ids.size + latestIds.size
      latestIds.set(link, id)
      carry.set(id, link)
    }
    return placeholder(id)
  })
  return { encode, carry }
}

/** Writes placeholders back as tokens of the latest; one without a partner is taken out and counted. A reference is kept once. */
function decode(text: string, carry: Map<number, string>, once: boolean): { text: string; dropped: number } {
  let dropped = 0
  const used = new Set<number>()
  const out = text.replace(PLACEHOLDER, (_, raw: string) => {
    const id = Number(raw)
    const link = carry.get(id)
    if (link === undefined || (once && used.has(id))) {
      dropped++
      return ''
    }
    used.add(id)
    return link
  })
  return { text: out, dropped }
}

/** My changes since `base`, put on top of `latest`, with hidden references kept where they can be (see above). */
export function reapplyKeepingRestricted(base: string, mine: string, latest: string, labels: MergeLabels): Reapplied {
  if (!HAS_TOKEN.test(base) && !HAS_TOKEN.test(mine) && !HAS_TOKEN.test(latest)) return { ...mergeText(base, mine, latest, labels), dropped: 0 }
  const { encode, carry } = identities(base, latest)
  const merged = mergeText(encode(base, 'base'), encode(mine, 'base'), encode(latest, 'latest'), labels)
  // While both sides of a disagreement are on screen one reference may stand in both; settling it leaves one.
  const { text, dropped } = decode(merged.text, carry, merged.conflicts === 0)
  return { ...merged, text, dropped }
}

/** My whole text to be saved over `latest` (an overwrite, asked): its references written as tokens of the latest. */
export function carryRestricted(base: string, mine: string, latest: string): { text: string; dropped: number } {
  if (!HAS_TOKEN.test(mine)) return { text: mine, dropped: 0 }
  const { encode, carry } = identities(base, latest)
  encode(latest, 'latest')
  return decode(encode(mine, 'base'), carry, true)
}
