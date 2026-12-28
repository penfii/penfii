// The renderer (Markdown parser, highlighter) is a chunk of its own: the first screen does not carry it (the bundle budget).
export const importMarkdownView = () => import('./MarkdownView')
