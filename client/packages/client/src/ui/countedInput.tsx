import { forwardRef, useId, type InputHTMLAttributes } from 'react'
import { ShortCount } from '../modules/markdown-editor/ShortCountLine'
import { shortLength, shortState } from '../modules/markdown-editor/shortCount'

/**
 * A one-line text input that has a limit on the server (PFI-139), for the inputs that are not inside a `Field`. It counts
 * as the server does (trimmed, one per Unicode scalar), never cuts what is typed, pasted or composed, and from the last
 * tenth of the limit says in a line under the input how many are left, or over it how many to take out. Over the limit the
 * input is `aria-invalid` and marked `data-limit-over` for `focusFirstOver`. It has no `maxLength`.
 */
export const CountedInput = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, 'maxLength' | 'value'> & { value: string; limit: number }>(function CountedInput({ value, limit, ...rest }, ref) {
  const id = useId()
  const length = shortLength(value)
  const state = shortState(length, limit)
  const over = state === 'over'
  return (
    <>
      <input
        {...rest}
        ref={ref}
        value={value}
        aria-invalid={over ? true : rest['aria-invalid']}
        aria-describedby={[rest['aria-describedby'], state === 'normal' ? null : id].filter(Boolean).join(' ') || undefined}
        data-limit-over={over ? 'true' : undefined}
      />
      <ShortCount id={id} length={length} max={limit} state={state} shown={state !== 'normal'} quiet={null} onDemand />
    </>
  )
})

/**
 * The first control inside `scope` that is over its limit, focused and brought into view. A form's save or create button
 * calls it first and stops when it returns true: the text stays as it is and the person is taken to what to shorten.
 */
export function focusFirstOver(scope: ParentNode | null | undefined): boolean {
  const over = scope?.querySelector<HTMLElement>('[data-limit-over="true"]')
  if (!over) return false
  over.focus()
  over.scrollIntoView?.({ block: 'center' })
  return true
}
