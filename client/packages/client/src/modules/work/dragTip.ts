/** About how wide the drag hint is: 11 px text at the default size, a little over half its size per character. */
export function tipWidth(text: string, scale: number): number {
  return [...text].length * 11 * 0.62 * scale
}

/**
 * Where the Gantt drag hint goes (PFI-146). It sits on the right of the bar; where the chart would end before the hint does
 * (the bar was dragged to the end of the chart), it goes on the left of the bar instead, its text ending at the bar.
 * `shift` is how far the drag has moved the bar's end; a moved bar carries its hint with it, so only a resize adds it here.
 */
export function tipPlace(a: { start: number; end: number; shift: number; resize: boolean; chartWidth: number; text: string; scale: number }): { x: number; anchor: 'start' | 'end' } {
  const gap = 12 * a.scale
  const right = a.end + a.shift
  if (right + gap + tipWidth(a.text, a.scale) > a.chartWidth) return { x: a.start - gap, anchor: 'end' }
  return { x: a.end + gap + (a.resize ? a.shift : 0), anchor: 'start' }
}
