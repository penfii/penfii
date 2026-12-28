// Fails when the JavaScript a visitor must download before the first screen grows past its budget, or when a
// library that belongs to one screen is pulled into every page again. Run it after `npm run build`.
//
// "Initial" is what index.html asks for at once: the entry script and every modulepreload. The texts of
// the language the app opens in are fetched by the entry right away, so the larger of the two catalogs is
// counted on top as the worst case. Everything else (editors, highlighter, other languages, pages) loads when used.
//
// Budgets sit about 15% above the measured size (2026-11-13: initial 689,795 B raw / 200,854 B gzip; the larger
// catalog 38,090 B gzip). Raise them on purpose, with the reason in the commit; do not let them creep.
// 2026-12-18 (PFI-193, Doc trash): 45 new Korean texts (+635 B gzip in the catalog) and the trash calls of the API client
// took the first load with a catalog to 275,215 B; the last limit rose from 275,000 B to 276,000 B for that and nothing else.
import { readFileSync, readdirSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The argument is for the check's own test.
const dist = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'web', 'dist')
// 2026-12-24 (PFI-277): the texts only later screens draw moved out of the first load into the "pages" catalog part, which took
// the first load with a catalog from 275,546 B to 230.2 kB. The last limit came down to 262,000 B: the room is for the screens of
// v0.8.0. A new text goes into the part of the screen that draws it, a new screen or dialog loads lazily.
const BUDGET = { initialRaw: 800_000, initialGzip: 235_000, withCatalogGzip: 262_000 }
// Code that must not be in the first load. `sign` is a text that code carries in the built file, and `chunk` the built file
// that must carry it: a sign that is not found there any more (a minified name, a library that was replaced) could never
// fail again, so it fails the check too.
const KEEP_OUT = [
  { name: 'shiki (code highlighter)', sign: /you may need to load it first/, chunk: /^MarkdownView-/ },
  // The renderer's own error text: its class names also stand in the small view that shows the text while it loads.
  { name: 'Markdown renderer (loads with the first Markdown body)', sign: /Markdown renderer used outside MarkdownView/, chunk: /^MarkdownView-/ },
  { name: 'Mermaid (loads with the first diagram)', sign: /No diagram type detected/, chunk: /^mermaid\.core-/ },
  { name: 'Docs tree and its dialogs (load where a side list shows Docs)', sign: /doc-tree-wrap/, chunk: /^DocTree-/ },
  { name: 'PDF.js (loads when a PDF preview is opened)', sign: /GlobalWorkerOptions/, chunk: /^pdf-/ },
]

const html = readFileSync(join(dist, 'index.html'), 'utf8')
const initial = [...new Set([...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map((match) => match[1]))]
if (initial.length === 0) {
  console.error('bundle budget: index.html names no script; was the web app built (npm run build)?')
  process.exit(2)
}

const size = (file) => {
  const bytes = readFileSync(join(dist, file))
  return { raw: bytes.length, gzip: gzipSync(bytes).length }
}
let raw = 0
let gzip = 0
const problems = []
for (const file of initial) {
  const own = size(file)
  raw += own.raw
  gzip += own.gzip
  const text = readFileSync(join(dist, file), 'utf8')
  for (const { name, sign } of KEEP_OUT) {
    if (sign.test(text)) problems.push(`${name} is in the first load (${file})`)
  }
}
const built = readdirSync(join(dist, 'assets')).filter((file) => file.endsWith('.js'))
for (const { name, sign, chunk } of KEEP_OUT) {
  if (!built.some((file) => chunk.test(file) && sign.test(readFileSync(join(dist, 'assets', file), 'utf8')))) {
    problems.push(`${name}: ${sign} is in no chunk named ${chunk}, so this check cannot fail; give it a text the built code carries`)
  }
}
const catalogs = built.filter((file) => /^messages\.(ko|en)-.*\.js$/.test(file)).map((file) => size(`assets/${file}`).gzip)
if (catalogs.length !== 2) problems.push(`expected two language catalogs as their own chunks, found ${catalogs.length}`)
const catalog = Math.max(0, ...catalogs)

const kb = (bytes) => `${(bytes / 1000).toFixed(1)} kB`
console.log(`initial JS: ${initial.length} files, ${raw.toLocaleString('en-US')} B raw, ${gzip.toLocaleString('en-US')} B gzip (+ largest catalog ${catalog.toLocaleString('en-US')} B gzip = ${kb(gzip + catalog)})`)
if (raw > BUDGET.initialRaw) problems.push(`initial raw ${raw} B is over the budget of ${BUDGET.initialRaw} B`)
if (gzip > BUDGET.initialGzip) problems.push(`initial gzip ${gzip} B is over the budget of ${BUDGET.initialGzip} B`)
if (gzip + catalog > BUDGET.withCatalogGzip) problems.push(`initial gzip with a catalog ${gzip + catalog} B is over the budget of ${BUDGET.withCatalogGzip} B`)
if (problems.length > 0) {
  console.error(`bundle budget FAILED:\n- ${problems.join('\n- ')}`)
  process.exit(1)
}
console.log('bundle budget: OK')
