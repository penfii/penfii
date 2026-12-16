import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { splitLinks } from './autolink'
import { MarkdownView } from './MarkdownView'

const links = (text: string) => splitLinks(text).filter((piece) => piece.href !== undefined).map((piece) => piece.href)
const joined = (text: string) => splitLinks(text).map((piece) => piece.text).join('')

describe('splitLinks', () => {
  it('links the address of a notice with a query string, as written', () => {
    const url = 'https://www.kisa.or.kr/403/form?lang_type=KO&postSeq=10969'
    expect(links(`공고: ${url}`)).toEqual([url])
    expect(splitLinks(`공고: ${url}`)).toEqual([{ text: '공고: ' }, { text: url, href: url }])
  })

  it('keeps percent escapes, fragments, ports and credentials-free paths intact', () => {
    expect(links('see http://example.com:8080/a%20b/c?x=1&y=%EA%B0%80#frag now')).toEqual(['http://example.com:8080/a%20b/c?x=1&y=%EA%B0%80#frag'])
  })

  it('leaves the punctuation of the sentence out of the address', () => {
    expect(links('Open https://example.com/a.')).toEqual(['https://example.com/a'])
    expect(links('Really? https://example.com/a?!')).toEqual(['https://example.com/a'])
    expect(links('a, https://example.com/a, b; https://example.org/x:')).toEqual(['https://example.com/a', 'https://example.org/x'])
    expect(links('"https://example.com/a"')).toEqual(['https://example.com/a'])
    expect(links("'https://example.com/a'")).toEqual(['https://example.com/a'])
  })

  it('keeps a bracket the address opened and drops one the sentence opened', () => {
    expect(links('(see https://example.com/a)')).toEqual(['https://example.com/a'])
    expect(links('https://en.wikipedia.org/wiki/Foo_(bar)')).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)'])
    expect(links('(https://en.wikipedia.org/wiki/Foo_(bar))')).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)'])
    expect(links('[https://example.com/a]')).toEqual(['https://example.com/a'])
  })

  it('ends an address at a space, a line break, an angle bracket or Korean text', () => {
    expect(links('https://example.com/a\nhttps://example.com/b')).toEqual(['https://example.com/a', 'https://example.com/b'])
    expect(links('<https://example.com/a>')).toEqual(['https://example.com/a'])
    expect(links('https://example.com/a를 확인하세요')).toEqual(['https://example.com/a'])
    expect(links('주소(https://example.com/a)입니다.')).toEqual(['https://example.com/a'])
  })

  it('links only http and https', () => {
    for (const text of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'ftp://example.com/a', 'file:///etc/passwd', 'mailto:a@example.com', 'vbscript:x', 'www.example.com', 'example.com/a']) {
      expect(links(text), text).toEqual([])
    }
    expect(links('JAVASCRIPT:alert(1) HTTPS://Example.com/A')).toEqual(['HTTPS://Example.com/A'])
  })

  it('does not start an address in the middle of a word', () => {
    expect(links('xhttps://example.com')).toEqual([])
    expect(links('a.https://example.com')).toEqual([])
    expect(links('foo-https://example.com')).toEqual([])
  })

  it('does not link an address with credentials, which hides the real host', () => {
    expect(links('https://example.com@evil.example/path')).toEqual([])
    expect(links('https://user:pass@example.com/')).toEqual([])
  })

  it('does not link a host that the browser would read differently from the text', () => {
    for (const text of ['https://exa%6dple.com/', 'http://0x7f.1/', 'http://2130706433/', 'http://127.1/', 'http://example..com/', 'http://-a.example.com/', 'https://ex ample.com']) {
      expect(links(text), text).toEqual([])
    }
    expect(links('http://localhost:3000/w and https://penfii.lan/x')).toEqual(['http://localhost:3000/w', 'https://penfii.lan/x'])
    expect(links('https://intranet/x')).toEqual([])
    expect(links('http://127.0.0.1:8080/x')).toEqual(['http://127.0.0.1:8080/x'])
    expect(links('http://[::1]:8080/x')).toEqual(['http://[::1]:8080/x'])
  })

  it('does not link a look-alike host written with other letters; those are not part of an address at all', () => {
    // Cyrillic "а" and fullwidth characters end the candidate, so what is linked is plainly visible in the text.
    expect(links('https://exаmple.com/a')).toEqual([])
    expect(links('https://example。com/a')).toEqual([])
    // The punycode form is shown as it is written.
    expect(links('https://xn--80ak6aa92e.com/')).toEqual(['https://xn--80ak6aa92e.com/'])
  })

  it('does not link an address longer than 2048 characters', () => {
    expect(links(`https://example.com/${'a'.repeat(2100)}`)).toEqual([])
    expect(links(`https://example.com/${'a'.repeat(2000)}`)).toHaveLength(1)
  })

  it('returns the text unchanged when it holds no address, and always joins back to the input', () => {
    for (const text of ['', 'plain text', 'https://', 'http:// x', 'a https://example.com/a b https://example.org/ c', '<script>alert(1)</script> https://example.com/<b>']) {
      expect(joined(text)).toBe(text)
    }
    expect(splitLinks('plain text')).toEqual([{ text: 'plain text' }])
  })

  it('stays fast on a long run of address characters', () => {
    const started = performance.now()
    splitLinks(`https://example.com/${'(a'.repeat(20000)}`)
    splitLinks('https://'.repeat(20000))
    splitLinks(`https://example.com/${')'.repeat(50000)}`)
    expect(performance.now() - started).toBeLessThan(2000)
  })
})

describe('the renderer links what these rules link (PFI-050 on the Markdown path)', () => {
  const anchors = (source: string, context: 'document' | 'conversation' = 'conversation') => {
    const { container } = render(<I18nProvider><MarkdownView source={source} context={context} /></I18nProvider>)
    const found = [...container.querySelectorAll('a')].map((a) => ({ href: a.getAttribute('href'), text: a.textContent }))
    return { found, text: container.textContent }
  }
  afterEach(cleanup)

  it('links the notice address with its query string, the text unchanged', () => {
    const url = 'https://www.kisa.or.kr/403/form?lang_type=KO&postSeq=10969'
    const { found, text } = anchors(`공고: ${url}`)
    expect(found).toEqual([{ href: url, text: url }])
    expect(text).toBe(`공고: ${url}`)
  })

  it('ends the address before Korean text and the sentence\'s brackets and punctuation', () => {
    expect(anchors('https://example.com/a를 확인하세요').found).toEqual([{ href: 'https://example.com/a', text: 'https://example.com/a' }])
    expect(anchors('https://example.com/a를 확인하세요').text).toBe('https://example.com/a를 확인하세요')
    expect(anchors('주소(https://example.com/a)입니다.').found.map((a) => a.href)).toEqual(['https://example.com/a'])
    expect(anchors('주소(https://example.com/a)입니다.').text).toBe('주소(https://example.com/a)입니다.')
    expect(anchors('Open https://example.com/a.').found.map((a) => a.href)).toEqual(['https://example.com/a'])
  })

  it('leaves www. and e-mail words, credentials, spoofed hosts and over-long addresses as text', () => {
    for (const source of ['www.example.com', 'mail a@example.com', 'https://user:pass@example.com/', 'http://0x7f.1/', 'https://exa%6dple.com/', `https://example.com/${'a'.repeat(2100)}`]) {
      const { found, text } = anchors(source)
      expect(found, source).toEqual([])
      expect(text, source).toBe(source.replace(/^mail /, 'mail '))
    }
  })

  it('checks a <https://…> autolink the same way, and keeps a link the writer wrote as [words](address)', () => {
    expect(anchors('<http://0x7f.1/>').found).toEqual([])
    expect(anchors('<http://0x7f.1/>').text).toBe('http://0x7f.1/')
    expect(anchors('<https://example.com/a>').found.map((a) => a.href)).toEqual(['https://example.com/a'])
    expect(anchors('[the notice](https://example.com/a?x=1)').found).toEqual([{ href: 'https://example.com/a?x=1', text: 'the notice' }])
  })

  it('does not link inside code, and is the same in a document', () => {
    expect(anchors('`https://example.com/a`').found).toEqual([])
    expect(anchors('https://example.com/a를', 'document').found.map((a) => a.href)).toEqual(['https://example.com/a'])
  })
})
