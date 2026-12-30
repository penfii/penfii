/** What `t` was asked for since the last check, and the texts of both languages to hold it against. */
const asked = new Map<string, Set<string>>()
const files = import.meta.glob<Record<string, unknown>>(['../**/*{Messages,messages}{,.ko,.en}.ts', '../i18n/pages{,Own}.{ko,en}.ts'])
let placeholders: Promise<Map<string, Set<string>>> | undefined

async function load() {
  const found = new Map<string, Set<string>>()
  for (const module of await Promise.all(Object.values(files).map((read) => read()))) {
    for (const texts of Object.values(module)) {
      if (typeof texts !== 'object' || texts === null) continue
      for (const [key, text] of Object.entries(texts)) {
        if (typeof text !== 'string') continue
        const names = found.get(key) ?? new Set<string>()
        for (const match of text.matchAll(/\{(\w+)\}/g)) names.add(match[1]!)
        found.set(key, names)
      }
    }
  }
  return found
}

export function noteText(key: string, vars: Record<string, unknown> | undefined) {
  const given = Object.keys(vars ?? {}).filter((name) => vars![name] !== undefined)
  asked.set(`${key}\u0000${given.join(',')}`, new Set(given))
}

/** Texts that were asked for without a value one of their languages needs: the person would read `{name}`. */
export async function textsWithoutValues(): Promise<string[]> {
  if (asked.size === 0) return []
  const calls = [...asked]
  asked.clear()
  const texts = await (placeholders ??= load())
  return calls.flatMap(([call, given]) => {
    const key = call.split('\u0000')[0]!
    const missing = [...(texts.get(key) ?? [])].filter((name) => !given.has(name))
    return missing.map((name) => `${key} {${name}}`)
  })
}
