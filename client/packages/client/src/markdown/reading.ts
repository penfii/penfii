import remarkGfm from 'remark-gfm'
import remarkCjkFriendly from 'remark-cjk-friendly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough'
import type { PluggableList } from 'unified'

/**
 * How a body is read for drawing it and for its heading ids (M54): GFM, with emphasis and strikethrough that work next
 * to Korean, Japanese and Chinese (`**중요(필수)**입니다`, `**「引用」**を`, `~~취소(선)~~된`). Text in ASCII is read
 * exactly as by CommonMark and GFM (none of their 1,297 ASCII spec examples reads differently). The stored text never
 * changes. Excerpts and references are not read this way: they follow the server (`mdderive.rs`, pulldown-cmark),
 * which finds the same links either way.
 */
export const readingPlugins: PluggableList = [remarkGfm, remarkCjkFriendly, remarkCjkFriendlyGfmStrikethrough]
