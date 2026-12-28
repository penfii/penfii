/**
 * The text shown before the renderer's chunk has arrived: link syntax is reduced to its label and nothing with `penfii:` (an id or a
 * token) is shown. Not a parser: the chunk replaces it within moments, so it only has to be calm and safe.
 */
export function plainFallback(source: string): string {
  return source
    .replace(/^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*\S.*$/gm, '') // link reference definitions
    .replace(/!?\[([^\]]*)\]\([^)\n]*\)/g, '$1') // [label](dest) and ![alt](dest)
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, '$1') // [label][ref]
    .replace(/<(https?:[^>\s]*)>/gi, '$1') // a web address stays readable (a plain webhook post stores it as <…>)
    .replace(/<[a-z][a-z0-9+.-]*:[^>\s]*>/gi, '') // other autolinks
    .replace(/penfii:[^\s)>\]]+/g, '') // anything left that names an object
}
