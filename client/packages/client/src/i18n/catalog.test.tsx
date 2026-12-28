/// <reference types="vite/client" />
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

/*
 * Every catalog is spread into one object, so a key written in two places silently loses one of
 * them (the Timeline once showed the chat's "No messages" because both used `timeline.empty`).
 * Each key must appear exactly twice across all catalog files: once in Korean and once in English.
 */
const sources = import.meta.glob('../**/*essages*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

/**
 * Both languages with every catalog part in. A test asks for them itself: the tests run shuffled, and after one that resets
 * the modules the catalog holds only the parts somebody has asked this instance for.
 */
async function wholeCatalogs() {
  const [{ loadCatalog, loadCatalogPart }, { PART_NAMES }] = await Promise.all([import('./catalog'), import('../test/catalogParts')])
  await Promise.all(PART_NAMES.flatMap((name) => [loadCatalogPart('ko-KR', name), loadCatalogPart('en-US', name)]))
  return Promise.all([loadCatalog('ko-KR'), loadCatalog('en-US')])
}

describe('message catalogs', () => {
  it('write every key once per language', () => {
    const counts = new Map<string, number>()
    for (const text of Object.values(sources)) {
      for (const match of text.matchAll(/^\s*'([A-Za-z0-9_.]+)'\s*:/gm)) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1)
    }
    const doubled = [...counts].filter(([, count]) => count > 2).map(([key]) => key)
    expect(Object.keys(sources).length).toBeGreaterThan(5)
    expect(doubled).toEqual([])
  })

  it('write the product words in Korean in the Korean text (작업공간, 프로젝트, 티켓, 문서, 받은편지함, 채널)', async () => {
    const [ko] = await wholeCatalogs()
    // A name in "{braces}" or a code such as "ticket.key" is not text the person reads as a word of the product.
    const english = Object.entries(ko).filter(([, text]) => /[가-힣]/.test(text) && /\b(Workspaces?|Projects?|Tickets?|Docs?|Inbox|Later|Channels?)\b/.test(text.replace(/\{[^}]*\}|[a-z]+\.[a-z.]+/g, '')))
    expect(english.map(([key, text]) => `${key}: ${text}`)).toEqual([])
  })

  it('give both languages exactly the same keys', async () => {
    const [ko, en] = await wholeCatalogs()
    expect(Object.keys(en).sort()).toEqual(Object.keys(ko).sort())
    // More than the main catalog holds alone: the parts are in.
    expect(Object.keys(ko).length).toBeGreaterThan(5000)
  })
})

describe('catalog loading', () => {
  it('fetches a language once, only when asked, and keeps it for the synchronous reads', async () => {
    vi.resetModules()
    const fresh = await import('./catalog')
    expect(fresh.loadedCatalog('en-US')).toBeUndefined()
    const first = fresh.loadCatalog('en-US')
    expect(fresh.loadCatalog('en-US')).toBe(first)
    const catalog = await first
    expect(fresh.loadedCatalog('en-US')).toBe(catalog)
    // Nothing asked for Korean, so it was not fetched into this module instance.
    expect(fresh.loadedCatalog('ko-KR')).toBeUndefined()
  })
})

// The texts of screens that are not the first screen are catalog parts (catalog.ts): their own chunks, merged into a language's catalog.
describe('catalog parts', () => {
  it('have the same keys in both languages, and no key the main catalog has', async () => {
    const { loadCatalog, loadCatalogPart, partLoaded } = await import('./catalog')
    const { PART_NAMES } = await import('../test/catalogParts')
    const { ko } = await import('./messages.ko')
    const base = new Set(Object.keys(ko))
    for (const name of PART_NAMES) {
      await Promise.all([loadCatalogPart('ko-KR', name), loadCatalogPart('en-US', name)])
      expect(partLoaded('ko-KR', name) && partLoaded('en-US', name)).toBe(true)
    }
    const [koAll, enAll] = await Promise.all([loadCatalog('ko-KR'), loadCatalog('en-US')])
    // Every key of the union is in both languages (the parts are merged in), and the main catalog stays without them.
    expect(Object.keys(enAll).sort()).toEqual(Object.keys(koAll).sort())
    const partKeys = Object.keys(koAll).filter((key) => !base.has(key))
    expect(partKeys.length).toBeGreaterThan(500)
    for (const key of partKeys) expect(typeof koAll[key as keyof typeof koAll], key).toBe('string')
  })

  it('are fetched when a screen asks, merged into the language, and a screen draws once they are in', async () => {
    vi.resetModules()
    const [{ I18nProvider, CatalogPart, useI18n }, catalog] = await Promise.all([import('./I18nProvider'), import('./catalog')])
    await catalog.loadCatalog('ko-KR')
    expect(catalog.partLoaded('ko-KR', 'webhookGuide')).toBe(false)
    function Screen() {
      const { t } = useI18n()
      return <p>{t('channel.webhooks.guide.title')}</p>
    }
    render(<I18nProvider><p>around</p><CatalogPart name="webhookGuide"><Screen /></CatalogPart></I18nProvider>)
    // Nothing of the screen is drawn until its texts are in.
    expect(screen.getByText('around').nextSibling).toBeNull()
    await waitFor(() => expect(screen.getByText('수신 웹훅 연동 가이드')).toBeTruthy())
    expect(catalog.partLoaded('ko-KR', 'webhookGuide')).toBe(true)
    expect(catalog.partLoaded('en-US', 'webhookGuide')).toBe(false)
    // A language loaded after a screen asked for a part has it with its catalog.
    const english = await catalog.loadCatalog('en-US')
    expect(english['channel.webhooks.guide.title']).toBeTruthy()
    cleanup()
  })

  it('show a key that is not in yet as the key, not as a crash', async () => {
    vi.resetModules()
    const [{ I18nProvider, useI18n }, catalog] = await Promise.all([import('./I18nProvider'), import('./catalog')])
    await catalog.loadCatalog('ko-KR')
    function Plain() {
      const { t } = useI18n()
      return <p>{t('channel.webhooks.guide.title')}</p>
    }
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(<I18nProvider><Plain /></I18nProvider>)
    expect(screen.getByText('channel.webhooks.guide.title')).toBeTruthy()
    expect(reported).toHaveBeenCalledWith('i18n: no text for "channel.webhooks.guide.title" (is its catalog part loaded?)')
    reported.mockRestore()
    cleanup()
  })
})
