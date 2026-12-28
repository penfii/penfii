import { Component, createRef, type ReactNode } from 'react'

type Place = { area: HTMLElement; seen: Array<{ tag: string; text: string; at: number; top: number }> }

/**
 * Keeps the words being read where they are when the body is replaced under the reader (somebody else saved the page).
 * The Markdown renderer reuses elements by their position, so the browser's own scroll anchoring follows the wrong one,
 * and not every browser has it: the first blocks in view are remembered by their words and found again.
 */
export class HoldReadingPlace extends Component<{ source: string; children: ReactNode }> {
  private readonly box = createRef<HTMLDivElement>()

  private blocks(): HTMLElement[] {
    return [...(this.box.current?.querySelector('.md-body')?.children ?? [])] as HTMLElement[]
  }

  override getSnapshotBeforeUpdate(previous: { source: string }): Place | null {
    const area = this.box.current?.closest<HTMLElement>('.page-scroll')
    // At the very top there is no place to keep: what was added there should be seen.
    if (previous.source === this.props.source || !area || area.scrollTop === 0) return null
    const from = area.getBoundingClientRect().top
    const seen: Place['seen'] = []
    for (const [at, block] of this.blocks().entries()) {
      const box = block.getBoundingClientRect()
      if (box.bottom > from && seen.push({ tag: block.tagName, text: block.textContent ?? '', at, top: box.top }) === 5) break
    }
    return { area, seen }
  }

  override componentDidUpdate(_props: unknown, _state: unknown, place: Place | null) {
    if (!place) return
    const blocks = this.blocks()
    for (const was of place.seen) {
      // The same words more than once: the one nearest to where it was.
      const found = blocks.map((block, at) => ({ block, at })).filter(({ block }) => block.tagName === was.tag && block.textContent === was.text)
        .sort((a, b) => Math.abs(a.at - was.at) - Math.abs(b.at - was.at))[0]
      if (!found) continue
      const { area } = place
      // The browser must not move the page a second time on its own.
      area.style.overflowAnchor = 'none'
      area.scrollTop += found.block.getBoundingClientRect().top - was.top
      requestAnimationFrame(() => { area.style.overflowAnchor = '' })
      return
    }
  }

  override render() {
    return <div ref={this.box}>{this.props.children}</div>
  }
}
