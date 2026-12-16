import { describe, expect, it } from 'vitest'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { pastedMarkdown } from './paste'

const sheet = '<meta charset="utf-8"><google-sheets-html-origin><table><tbody><tr><td>이름</td><td>역할</td><td>상태</td></tr><tr><td>유나</td><td>작성</td><td>완료</td></tr><tr><td>소라</td><td>검토</td><td>진행</td></tr></tbody></table>'

describe('pasting cells and rich text (CC-18, CC-19a)', () => {
  it('makes a table of cells copied from a spreadsheet, from its HTML or from tab-separated text', () => {
    const table = '| 이름 | 역할 | 상태 |\n| --- | --- | --- |\n| 유나 | 작성 | 완료 |\n| 소라 | 검토 | 진행 |'
    expect(pastedMarkdown({ html: sheet, text: '이름\t역할\t상태\n유나\t작성\t완료\n소라\t검토\t진행' })).toBe(table)
    expect(pastedMarkdown({ html: '', text: '이름\t역할\t상태\r\n유나\t작성\t완료\r\n소라\t검토\t진행\r\n' })).toBe(table)
  })

  it('keeps a cell from breaking the table: a bar is escaped, a line break becomes a space, an empty cell stays a cell', () => {
    const html = '<table><tr><th>a|b</th><th>c</th></tr><tr><td>x\ny</td><td></td></tr></table>'
    expect(pastedMarkdown({ html, text: '' })).toBe('| a\\|b | c |\n| --- | --- |\n| x y |  |')
  })

  it('leaves text alone that is not a table: one column, one row, or rows of different widths', () => {
    expect(pastedMarkdown({ html: '', text: 'a\nb\nc' })).toBeNull()
    expect(pastedMarkdown({ html: '', text: 'a\tb\tc' })).toBeNull()
    expect(pastedMarkdown({ html: '', text: 'a\tb\nc' })).toBeNull()
    expect(pastedMarkdown({ html: '<p>plain words</p>', text: 'plain words' })).toBeNull()
  })

  it('keeps the address of a pasted link, and headings, lists and bold of a copied page', () => {
    const html = '<h2>회의 정리</h2><p>자세한 내용은 <a href="https://wiki.example.com/team?a=1&amp;b=2">담당 위키</a>를 보세요.</p><ul><li><b>결정</b>: 배포</li><li>다음 회의</li></ul><ol><li>하나</li><li>둘</li></ol>'
    expect(pastedMarkdown({ html, text: 'ignored' })).toBe(
      '## 회의 정리\n\n자세한 내용은 [담당 위키](https://wiki.example.com/team?a=1&b=2)를 보세요.\n\n- **결정**: 배포\n- 다음 회의\n\n1. 하나\n2. 둘',
    )
  })

  it('does not make a whole Google Docs selection bold, and keeps its spans of real bold', () => {
    const html = '<b style="font-weight:normal;" id="docs-internal-guid-1"><p><span style="font-weight:400">보통 </span><span style="font-weight:700">굵게</span><a href="https://example.com"><span>링크</span></a></p></b>'
    expect(pastedMarkdown({ html, text: '보통 굵게링크' })).toBe('보통 **굵게**[링크](https://example.com)')
  })

  it('never writes an address that is not a web address, nor HTML, and escapes the words of a link', () => {
    const html = '<p><a href="javascript:alert(1)">x</a> <a href="/w/a/docs">in app</a> <a href="https://e.com/a b">[note]</a><img src="https://e.com/i.png" onerror="alert(1)"><script>alert(1)</script></p>'
    expect(pastedMarkdown({ html, text: 'x in app [note]' })).toBe('x in app [\\[note\\]](https://e.com/a%20b)')
  })

  it('nests lists by the width of the marker above', () => {
    const html = '<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>'
    expect(pastedMarkdown({ html, text: '' })).toBe('1. a\n   - b\n2. c')
  })

  it('converts a table in place among the other blocks, keeping the text around it (review R2)', () => {
    const html = '<h2>현황</h2><p>표 앞 <a href="https://a.example">글</a></p><table><tr><th>이름</th><th>상태</th></tr><tr><td><b>유나</b></td><td><a href="https://b.example">완료</a></td></tr></table><p>표 뒤</p>'
    expect(pastedMarkdown({ html, text: '' })).toBe('## 현황\n\n표 앞 [글](https://a.example)\n\n| 이름 | 상태 |\n| --- | --- |\n| **유나** | [완료](https://b.example) |\n\n표 뒤')
  })

  it('keeps every table, not only the first', () => {
    const html = '<table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table><p>사이</p><table><tr><td>C</td><td>D</td></tr><tr><td>3</td><td>4</td></tr></table>'
    expect(pastedMarkdown({ html, text: '' })).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |\n\n사이\n\n| C | D |\n| --- | --- |\n| 3 | 4 |')
  })

  it('gives the text of a layout table (one column, or a table inside a table), not a broken grid', () => {
    expect(pastedMarkdown({ html: '<p>Intro</p><table><tr><td>only <a href="https://a.example">x</a></td></tr><tr><td>second</td></tr></table><p>End</p>', text: '' }))
      .toBe('Intro\n\nonly [x](https://a.example)\n\nsecond\n\nEnd')
    const nested = '<table><tr><td><p>Outer</p><table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table></td><td>side <b>note</b></td></tr></table>'
    expect(pastedMarkdown({ html: nested, text: '' })).toBe('Outer\n\n| a | b |\n| --- | --- |\n| c | d |\n\nside **note**')
  })

  it('keeps a table inside a list item under its item', () => {
    const html = '<ul><li>Steps<table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table></li><li>next</li></ul>'
    expect(pastedMarkdown({ html, text: '' })).toBe('- Steps\n\n  | A | B |\n  | --- | --- |\n  | 1 | 2 |\n- next')
  })

  it('writes PRE as a fence with its lines exactly, inline code as a code span, and a quote with > ', () => {
    const html = '<h2>Run</h2><pre class="language-sh">line one\n  line two\n\nline three\n</pre><p>use <code>a*b*c</code> or <code>x ` y</code></p><blockquote><h3>Q</h3><p>said</p></blockquote>'
    expect(pastedMarkdown({ html, text: '' })).toBe('## Run\n\n```sh\nline one\n  line two\n\nline three\n```\n\nuse `a*b*c` or ``x ` y``\n\n> ### Q\n>\n> said')
    expect(pastedMarkdown({ html: '<pre>a\n```\nb</pre>', text: '' })).toBe('````\na\n```\nb\n````')
    expect(pastedMarkdown({ html: '<pre><code>x<br>y</code></pre>', text: '' })).toBe('```\nx\ny\n```')
  })

  it('makes Google Docs paragraphs inside its outer <b> separate paragraphs', () => {
    const html = '<b style="font-weight:normal;" id="docs-internal-guid-1"><p><span>첫 문단</span></p><p><a href="https://e.com">둘째</a> 문단</p></b>'
    expect(pastedMarkdown({ html, text: '' })).toBe('첫 문단\n\n[둘째](https://e.com) 문단')
  })

  it('writes a table caption as a line above the table (step 6)', () => {
    const html = '<table><caption>분기 <b>실적</b></caption><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table>'
    expect(pastedMarkdown({ html, text: '' })).toBe('분기 **실적**\n\n| A | B |\n| --- | --- |\n| 1 | 2 |')
  })

  it('starts a block that opens a list item on the marker line, so the item is not read as empty (step 6)', () => {
    const table = '<ul><li><table><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></table></li><li>next</li></ul>'
    expect(pastedMarkdown({ html: table, text: '' })).toBe('- | A | B |\n  | --- | --- |\n  | 1 | 2 |\n- next')
    expect(pastedMarkdown({ html: '<ol><li><pre>x\ny</pre>after</li></ol>', text: '' })).toBe('1. ```\n   x\n   y\n   ```\n\n   after')
    expect(pastedMarkdown({ html: '<ul><li><blockquote><p>q</p></blockquote></li></ul>', text: '' })).toBe('- > q')
    // As CommonMark reads it: each first item holds its block, not nothing.
    type Node = { type: string; children?: Node[] }
    for (const [html, kind] of [[table, 'table'], ['<ol><li><pre>x\ny</pre>after</li></ol>', 'code'], ['<ul><li><blockquote><p>q</p></blockquote></li></ul>', 'blockquote']] as const) {
      const tree = unified().use(remarkParse).use(remarkGfm).parse(pastedMarkdown({ html, text: '' })!) as Node
      expect(tree.children?.[0]?.children?.[0]?.children?.[0]?.type).toBe(kind)
    }
  })

  it('loses no visible word of the copied HTML', () => {
    const samples = [
      sheet,
      '<h2>현황</h2><p>표 앞 <a href="https://a.example">글</a></p><table><tr><th>이름</th><th>상태</th></tr><tr><td><b>유나</b></td><td>완료</td></tr></table><p>표 뒤</p><table><tr><td>C</td><td>D</td></tr><tr><td>3</td><td>4</td></tr></table>',
      '<div><span>머리</span><table><tr><td><table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table></td><td>side</td></tr></table><ol><li>하나<table><tr><td>e</td><td>f</td></tr><tr><td>g</td><td>h</td></tr></table></li><li>둘<ul><li>셋</li></ul></li></ol></div>',
      '<p>use <code>a*b*c</code></p><pre>line one\nline two</pre><blockquote><p>인용 <b>굵게</b></p><ul><li>목록</li></ul></blockquote><p>a<br>b</p><hr><p><a href="https://e.com"><code>코드</code> 링크</a></p>',
    ]
    const plain = (value: string) => value.replace(/\]\([^)]*\)/g, ' ').replace(/[[\]*`\\#>|]/g, ' ')
    for (const html of samples) {
      const out = plain(pastedMarkdown({ html, text: '' }) ?? '')
      const body = new DOMParser().parseFromString(html, 'text/html').body
      body.querySelectorAll('br, p, td, th, li, pre, h2, code, table, ul, ol').forEach((el) => { el.before(' '); el.append(' ') })
      for (const word of plain(body.textContent ?? '').split(/\s+/).filter(Boolean)) expect(out, html).toContain(word)
    }
  })
})
