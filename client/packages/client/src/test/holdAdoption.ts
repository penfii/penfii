import { vi } from 'vitest'

/**
 * Holds the lock under which a draft changes hands, before its work runs or after it (the storage is then written and
 * the caller has not heard yet).
 */
export function holdAdoption(when: 'before' | 'after') {
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  const locks = navigator.locks as unknown as { request: (name: string, ...rest: unknown[]) => Promise<unknown> }
  const request = locks.request.bind(locks)
  let ran = false
  const spy = vi.spyOn(locks, 'request').mockImplementation((name, ...rest) => {
    if (!name.startsWith('penfii.adopt:')) return request(name, ...rest)
    const work = rest[rest.length - 1] as () => unknown
    return request(name, async () => {
      if (when === 'before') await gate
      const value = await work()
      ran = true
      if (when === 'after') await gate
      return value
    })
  })
  return {
    /** Lets it go, and puts the lock manager back. */
    release: () => {
      release()
      spy.mockRestore()
    },
    asked: () => spy.mock.calls.some(([name]) => name.startsWith('penfii.adopt:')),
    ran: () => ran,
  }
}
