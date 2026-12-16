/**
 * The local draft a host keeps for a writing place (CONTRACT.md 10.2). The host owns the storage and its key; the shape is
 * v2: the Markdown and when it was saved. A v1 draft (the old rich-text JSON) is never read as text: it goes through the
 * convert endpoint (7.6), so `decodeDraft` reports it instead of guessing.
 */
export type MarkdownDraft = { v: 2; markdown: string; savedAt: string }

export function encodeDraft(markdown: string, now: Date = new Date()): string {
  const draft: MarkdownDraft = { v: 2, markdown, savedAt: now.toISOString() }
  return JSON.stringify(draft)
}

export type DecodedDraft = { kind: 'v2'; draft: MarkdownDraft } | { kind: 'v1'; raw: unknown } | { kind: 'none' }

export function decodeDraft(raw: string | null): DecodedDraft {
  if (raw === null || raw === '') return { kind: 'none' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { kind: 'none' }
  }
  if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>
    if (record.v === 2 && typeof record.markdown === 'string' && typeof record.savedAt === 'string') {
      return { kind: 'v2', draft: { v: 2, markdown: record.markdown, savedAt: record.savedAt } }
    }
    return { kind: 'v1', raw: parsed }
  }
  return { kind: 'none' }
}
