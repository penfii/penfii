import type { ReferenceKind } from '@penfii/contracts'
import { referencePath } from '../../richtext/reference'
import type { DocEditorContext } from './docContext'

export const DOC_REFERENCE_SELECTOR = '[data-inline-content-type="reference"]'
const LINE_BREAK = /^(P|H[1-6]|LI|TR|PRE|BLOCKQUOTE|BR)$/

function toText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
  const children = Array.from(node.childNodes).map(toText).join('')
  return node instanceof HTMLElement && LINE_BREAK.test(node.tagName) ? children + '\n' : children
}

/** BlockNote keeps current ids in its internal clipboard format. Resolve them with the reader's
 * permissions before exporting and keep the reference node only in the rich copy of a readable target. */
export function docReferenceClipboard(
  internal: string,
  external: string,
  context: DocEditorContext,
  neutral: { checking: string; unavailable: string },
): { internal: string; external: string; plain: string } {
  const clean = (html: string, preserveReference: boolean) => {
    const body = new DOMParser().parseFromString(html, 'text/html').body
    for (const ref of body.querySelectorAll<HTMLElement>(DOC_REFERENCE_SELECTOR)) {
      const kind = (ref.dataset.kind ?? 'TICKET') as ReferenceKind
      const id = ref.dataset.id ?? ''
      const result = context.resolver?.peek(kind, id)
      if (result?.available && preserveReference) continue
      if (result?.available && (kind === 'TICKET' || kind === 'DOC')) {
        const path = referencePath(context.workspaceId, kind, id, result.projectId)
        if (path) {
          ref.replaceWith(new URL(path, window.location.origin).href)
          continue
        }
      }
      ref.replaceWith(result ? neutral.unavailable : neutral.checking)
    }
    return body
  }
  return {
    internal: clean(internal, true).innerHTML,
    external: clean(external, false).innerHTML,
    plain: toText(clean(internal, false)).trimEnd(),
  }
}
