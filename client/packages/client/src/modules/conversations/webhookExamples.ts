export type GuideMode = 'URL_SECRET' | 'SIGNATURE'
export type GuideFormat = 'plain' | 'markdown'

/** The words of the sample message. A sample, not a limit or a template. */
const PLAIN_TEXT = 'Deploy finished: api 1.4 is live'
const MARKDOWN_TEXT = '## Deploy finished\n\n- **api** 1.4 is live\n- [Release notes](https://example.com/releases/1.4)'

export type WebhookExamples = {
  /** The address to post to. The credential in it is a placeholder: the real secret is shown once, when it is made. */
  url: string
  /** The JSON request body, as it is sent (and, for a signed webhook, as it is signed). */
  body: string
  /** A `curl` command that sends it. */
  curl: string
}

const DELIVERY = '<UNIQUE_DELIVERY_ID>'

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * The examples the integration guide shows for a mode and a message format. Only placeholders stand where a secret or an id
 * would be: nothing here is read from a webhook, and picking a mode or a format changes these texts and nothing else.
 */
export function webhookExamples(mode: GuideMode, format: GuideFormat, origin: string): WebhookExamples {
  const payload = format === 'markdown' ? { text: MARKDOWN_TEXT, format: 'markdown' } : { text: PLAIN_TEXT }
  const body = JSON.stringify(payload)
  const credential = mode === 'SIGNATURE' ? '<WEBHOOK_ID>' : '<WEBHOOK_SECRET>'
  const url = `${origin.replace(/\/+$/, '')}/v1/hooks/${credential}`
  if (mode === 'URL_SECRET') {
    const curl = [
      `curl -X POST ${shellQuote(url)} \\`,
      `  -H 'Content-Type: application/json' \\`,
      `  -H 'X-Penfii-Delivery: ${DELIVERY}' \\`,
      `  --data-binary ${shellQuote(body)}`,
    ].join('\n')
    return { url, body, curl }
  }
  const curl = [
    `BODY=${shellQuote(body)}`,
    'TS=$(date +%s)',
    `SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac '<WEBHOOK_SECRET>' -hex | sed 's/^.* //')`,
    `curl -X POST ${shellQuote(url)} \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -H "X-Penfii-Timestamp: $TS" \\`,
    `  -H "X-Penfii-Signature: v1=$SIG" \\`,
    `  -H 'X-Penfii-Delivery: ${DELIVERY}' \\`,
    '  --data-binary "$BODY"',
  ].join('\n')
  return { url, body, curl }
}
