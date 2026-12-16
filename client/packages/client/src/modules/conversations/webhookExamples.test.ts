import { describe, expect, it } from 'vitest'
import { webhookExamples } from './webhookExamples'

describe('webhookExamples', () => {
  it('shows a URL-secret webhook with a placeholder secret and only text for plain', () => {
    const example = webhookExamples('URL_SECRET', 'plain', 'https://penfii.example.com/')
    expect(example.url).toBe('https://penfii.example.com/v1/hooks/<WEBHOOK_SECRET>')
    expect(JSON.parse(example.body)).toEqual({ text: 'Deploy finished: api 1.4 is live' })
    expect(example.curl).toContain("X-Penfii-Delivery: <UNIQUE_DELIVERY_ID>")
    expect(example.curl).not.toContain('X-Penfii-Signature')
  })

  it('adds format markdown, and only that, for Markdown', () => {
    const plain = JSON.parse(webhookExamples('URL_SECRET', 'plain', 'https://h').body) as Record<string, string>
    const markdown = JSON.parse(webhookExamples('URL_SECRET', 'markdown', 'https://h').body) as Record<string, string>
    expect(Object.keys(plain)).toEqual(['text'])
    expect(Object.keys(markdown).sort()).toEqual(['format', 'text'])
    expect(markdown.format).toBe('markdown')
    expect(markdown.text).toContain('**api**')
  })

  it('shows a signed webhook with the id in the path and timestamp, signature and delivery placeholders', () => {
    const example = webhookExamples('SIGNATURE', 'markdown', 'https://h')
    expect(example.url).toBe('https://h/v1/hooks/<WEBHOOK_ID>')
    for (const part of ['X-Penfii-Timestamp: $TS', 'X-Penfii-Signature: v1=$SIG', 'X-Penfii-Delivery: <UNIQUE_DELIVERY_ID>', '<WEBHOOK_SECRET>', 'openssl dgst -sha256 -hmac']) {
      expect(example.curl).toContain(part)
    }
  })

  it('holds only placeholders where a secret or id would stand', () => {
    for (const mode of ['URL_SECRET', 'SIGNATURE'] as const) {
      for (const format of ['plain', 'markdown'] as const) {
        const example = webhookExamples(mode, format, 'https://h')
        expect(example.curl).not.toMatch(/[A-Za-z0-9_-]{32,}/)
      }
    }
  })
})
