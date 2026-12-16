/**
 * Keeping the writer's place between the read view, the Write box and Preview of one Doc (CC-12, CC-13). The renderer
 * marks each top-level block it draws with where its source starts and ends (`data-source-start`/`-end`); a place is a
 * block and how far into it, so the same place can be found in the text (an offset) and on the screen (a height). What
 * is drawn as no block of its own (a link definition, a footnote's text) is not marked, and never shifts the others
 * (CC-12b).
 */
type Block = { start: number; end: number }
type Drawn = Block & { element: HTMLElement }

/** The marked blocks of a rendered body, in order. Empty when the renderer did not mark it. */
function drawnBlocks(body: Element | null): Drawn[] {
  if (!body) return []
  return [...body.children].flatMap((child) => {
    if (!(child instanceof HTMLElement)) return []
    const start = Number(child.dataset.sourceStart)
    const end = Number(child.dataset.sourceEnd)
    return child.dataset.sourceStart !== undefined && Number.isInteger(start) && Number.isInteger(end) && end >= start ? [{ start, end, element: child }] : []
  })
}

/** The start of the line `fraction` of the way through `block`'s lines. */
function lineAt(source: string, block: Block, fraction: number): number {
  const starts = [block.start]
  for (let at = source.indexOf('\n', block.start); at !== -1 && at + 1 < block.end; at = source.indexOf('\n', at + 1)) starts.push(at + 1)
  return starts[Math.min(starts.length - 1, Math.max(0, Math.floor(fraction * starts.length)))] ?? block.start
}

/** How far through its block an offset is, by lines (0 at the block's first line). */
function fractionOf(source: string, block: Block, offset: number): number {
  let lines = 1
  let before = 0
  for (let at = source.indexOf('\n', block.start); at !== -1 && at + 1 < block.end; at = source.indexOf('\n', at + 1)) {
    lines += 1
    if (at < offset) before += 1
  }
  return before / lines
}

/**
 * The place being read: the first block that reaches below `line` (a height in the window) and how far into it `line` is.
 * Returns the offset in the source where writing should start and where on the screen that text is drawn. Null when there is
 * no place to keep: nothing drawn, or the whole text is in view (writing goes on at its end, which is on the screen).
 */
export function placeInView(body: Element | null, source: string, line: number): { offset: number; y: number } | null {
  const drawn = drawnBlocks(body)
  if (drawn.length === 0) return null
  const index = drawn.findIndex((block) => block.element.getBoundingClientRect().bottom > line)
  const top = drawn[0]!.element.getBoundingClientRect().top
  if (index <= 0 && top >= line) {
    // Not scrolled: the top is what is being read. Opening at the end would leave it, unless the end is in view as well.
    const end = drawn[drawn.length - 1]!.element.getBoundingClientRect().bottom
    return end <= window.innerHeight ? null : { offset: drawn[0]!.start, y: top }
  }
  const at = drawn[index === -1 ? drawn.length - 1 : index]!
  const rect = at.element.getBoundingClientRect()
  const fraction = rect.height > 0 ? Math.min(1, Math.max(0, (line - rect.top) / rect.height)) : 0
  const offset = lineAt(source, at, fraction)
  return { offset, y: Math.max(rect.top, line) }
}

/** Scrolls `scroller` so that the drawn text of `offset` is `y` pixels from the top of the window. False when it cannot. */
export function showPlace(body: Element | null, source: string, offset: number, y: number, scroller: Element): boolean {
  const drawn = drawnBlocks(body)
  if (drawn.length === 0) return false
  // The block that holds the offset; in something drawn as nothing, the next drawn block; past the last, the last.
  const at = drawn.find((block) => offset <= block.end) ?? drawn[drawn.length - 1]!
  const rect = at.element.getBoundingClientRect()
  const inside = offset >= at.start ? fractionOf(source, at, offset) : 0
  scroller.scrollTop += rect.top + inside * rect.height - y
  return true
}
