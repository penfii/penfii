/**
 * A live update can replace the control that opened a panel (a chip in a message list, a card on a board) while the panel is open. The
 * replacement looks the same and sits in the same place, so focus goes back to it instead of to the page's work region. The control is
 * described when the panel opens: what it is (tag, classes, text, address, reference) and the nearest element around it that has an
 * identity of its own (an id, or a data-*-id such as a message's).
 */
export type OpenerMark = { scope: string | null; tag: string; classes: string; text: string; href: string | null; ref: string | null; label: string | null }

const esc = (value: string) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value.replace(/[^\w-]/g, '\\$&'))

const identity = (element: Element): string | null => {
  if (element.id) return `#${esc(element.id)}`
  for (const attribute of element.attributes) {
    if (/^data-.*id$/.test(attribute.name) && attribute.value) return `[${attribute.name}="${esc(attribute.value)}"]`
  }
  return null
}

export function markOpener(element: HTMLElement): OpenerMark {
  let scope: string | null = null
  for (let up = element.parentElement; up && up !== document.body && !scope; up = up.parentElement) scope = identity(up)
  return {
    scope,
    tag: element.tagName.toLowerCase(),
    classes: [...element.classList].join('.'),
    text: (element.textContent ?? '').trim().slice(0, 80),
    href: element.getAttribute('href'),
    ref: element.getAttribute('data-ref-id'),
    label: element.getAttribute('aria-label'),
  }
}

/** The control that looks like the marked one, in the same surrounding, or null when there is none. */
export function findOpenerAgain(mark: OpenerMark): HTMLElement | null {
  const around = mark.scope ? document.querySelector(mark.scope) : document
  if (!around) return null
  const selector = `${mark.tag}${mark.classes ? `.${mark.classes.split('.').map((name) => esc(name)).join('.')}` : ''}`
  for (const candidate of around.querySelectorAll<HTMLElement>(selector)) {
    if (candidate.closest('.detail-panel')) continue
    // A reference keeps its id while its words change (a chip shows the key, then the title); anything else is told by its words.
    if (!mark.ref && (candidate.textContent ?? '').trim().slice(0, 80) !== mark.text) continue
    if (candidate.getAttribute('href') !== mark.href || candidate.getAttribute('data-ref-id') !== mark.ref || candidate.getAttribute('aria-label') !== mark.label) continue
    return candidate
  }
  return null
}
