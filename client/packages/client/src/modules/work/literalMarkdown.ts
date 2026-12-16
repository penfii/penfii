/** Insert an existing plain-text value without turning punctuation into Markdown syntax. */
export function literalMarkdown(text: string): string {
  return text
    .replace(/[\\`*_\[\]<>~|]/g, '\\$&')
    .replace(/&(?=#?[a-z\d]+;)/gi, '\\&')
    .replace(/:([\w+-]+):/g, '\\:$1:')
    .replace(/^( {0,3})([#=+\-]|\d{1,9}[.)])/gm, (_, indent: string, marker: string) =>
      indent + marker.slice(0, -1) + '\\' + marker.at(-1))
}
