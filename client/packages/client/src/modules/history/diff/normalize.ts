/**
 * A hidden reference's token differs between two versions of one unchanged text (it is issued per viewer, revision and
 * position), so every one is written as the same sign before anything is compared (PFI-347). A change of only what is
 * hidden is then neither made nor told.
 */
const TOKEN = /(!?)\[restricted\]\(penfii:restricted\/[A-Za-z0-9_-]{8,64}\)/g
const SIGN = 'penfii:restricted/hidden00'

export const comparable = (source: string) => source.replace(/\r\n?/g, '\n').replace(TOKEN, `$1[restricted](${SIGN})`)

/** A passage to be copied: a token, or the sign above, would make the pasted text impossible to save. */
export const copyable = (source: string, hiddenLabel: string) => source.replace(TOKEN, hiddenLabel)
