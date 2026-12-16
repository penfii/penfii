import { useEffect, useState } from 'react'
import type { Plugin } from 'unified'

/** Only a body that has something shaped like `:word:` needs the emoji table (about 60 KB gzip); it is fetched then, once. */
const SHORTCODE = /:[a-z0-9_+-]{2,}:/i
let loaded: Plugin | undefined
let pending: Promise<Plugin> | undefined

export function mayHaveShortcode(source: string): boolean {
  return SHORTCODE.test(source)
}

/** The remark-gemoji plugin once it is loaded, else undefined (the text shows as typed until then). */
export function useGemoji(source: string): Plugin | undefined {
  const needed = mayHaveShortcode(source)
  // Held in a box: a function put in state directly would be called as an initializer or updater.
  const [box, setBox] = useState<{ plugin: Plugin } | undefined>(loaded ? { plugin: loaded } : undefined)
  const plugin = box?.plugin
  useEffect(() => {
    if (!needed || plugin) return
    let live = true
    pending ??= import('remark-gemoji').then((module) => (loaded = module.default as unknown as Plugin))
    void pending.then((next) => { if (live) setBox({ plugin: next }) }, () => { pending = undefined })
    return () => { live = false }
  }, [needed, plugin])
  return needed ? plugin : undefined
}
