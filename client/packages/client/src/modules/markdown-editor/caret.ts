const COPIED = [
  'direction', 'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'fontFamily', 'lineHeight', 'letterSpacing',
  'wordSpacing', 'textTransform', 'textIndent', 'textAlign', 'tabSize', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
] as const

export type CaretBox = { left: number; top: number; height: number }

/**
 * Where the character at `index` of a textarea is drawn, relative to the textarea's padding box (scroll taken off).
 * A hidden mirror `div` with the same font, padding and width wraps the text up to `index`; the span after it is the caret.
 */
export function caretBox(el: HTMLTextAreaElement, index: number): CaretBox {
  const style = getComputedStyle(el)
  const mirror = document.createElement('div')
  const css = mirror.style
  css.position = 'absolute'
  css.visibility = 'hidden'
  css.top = '0'
  css.left = '-9999px'
  css.overflow = 'hidden'
  css.boxSizing = 'border-box'
  css.border = '0'
  css.whiteSpace = 'pre-wrap'
  css.overflowWrap = 'break-word'
  css.width = `${el.clientWidth}px`
  for (const name of COPIED) css[name] = style[name]
  mirror.textContent = el.value.slice(0, index)
  const marker = document.createElement('span')
  marker.textContent = el.value.slice(index, index + 1) || '.'
  mirror.appendChild(marker)
  document.body.appendChild(mirror)
  const lineHeight = parseFloat(style.lineHeight)
  const box = {
    left: marker.offsetLeft - el.scrollLeft,
    top: marker.offsetTop - el.scrollTop,
    height: Number.isFinite(lineHeight) ? lineHeight : marker.offsetHeight,
  }
  document.body.removeChild(mirror)
  return box
}
