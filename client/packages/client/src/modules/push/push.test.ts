import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { deviceLabel, isIos, pushSupport, urlBase64ToBytes, type PushEnvironment } from './pushSupport'
import { pushStateOf, type PushFacts } from './usePushSubscription'

// The worker is a plain script (it is served as /sw.js); it exports its logic only for this test.
const source = readFileSync(fileURLToPath(new URL('../../../../../apps/web/public/sw.js', import.meta.url)), 'utf8')
const sandbox = { module: { exports: {} as Record<string, unknown> }, URL }
runInNewContext(source, sandbox)
const sw = sandbox.module.exports as unknown as {
  readPush: (event: { data: { json: () => unknown } | null }) => Record<string, unknown>
  safePath: (path: unknown) => string
  isViewing: (windowUrl: string, targetPath: string) => boolean
  countsSilentPushes: (userAgent: unknown) => boolean
}

type Shown = { title: string; options: { tag?: string; silent?: boolean; body?: string; data?: { path: string; id?: string | null; to?: string } } }
const ME = 'u-me'
/** The record the app keeps of who uses the browser; `undefined`: none, `'broken'`: it cannot be read. */
type Owner = string | null | undefined

/** The worker's push handler run against a stand-in for its global scope. */
async function pushed(
  userAgent: string,
  windows: { url: string; focused: boolean; visibilityState: string }[],
  options: { data?: unknown; closeFails?: boolean; owner?: Owner; unsubscribeFails?: boolean; language?: string; later?: Owner } = {},
) {
  const { data = { v: 1, to: ME, id: 'i1', title: 'Penfii', body: 'x', path: '/w/w1/c/c1' }, closeFails = false, unsubscribeFails = false, language = 'en-US' } = options
  // `owner: undefined` is a case of its own (no record), so it is not filled in.
  const owner = 'owner' in options ? options.owner : ME
  // What the record says from its second reading on.
  let reads = 0
  const record = () => ('later' in options && reads++ > 0 ? options.later : owner)
  const shown: Shown[] = []
  const closed: string[] = []
  const unsubscribe = vi.fn(async () => { if (unsubscribeFails) throw new Error('refused'); return true })
  const scope = {
    navigator: { userAgent, language },
    clients: { matchAll: async () => windows },
    caches: {
      open: async () => ({ match: async () => {
        const user = record()
        return user === undefined ? undefined : { json: async () => ({ user }) }
      } }),
    },
    registration: {
      pushManager: { getSubscription: async () => ({ unsubscribe }) },
      showNotification: async (title: string, options: Shown['options']) => void shown.push({ title, options }),
      getNotifications: async ({ tag }: { tag: string }) => {
        if (closeFails) throw new Error('no notifications')
        return [{ close: () => void closed.push(tag) }]
      },
    },
  }
  const context = { module: { exports: {} as Record<string, unknown> }, URL, self: scope }
  runInNewContext(source, context)
  const show = context.module.exports.showUnlessViewing as (event: unknown) => Promise<void>
  await show({ data: { json: () => data } })
  const click = context.module.exports.clickedPath as (data: unknown) => Promise<string>
  return { shown, closed, unsubscribe, click }
}

const env = (over: Partial<PushEnvironment> = {}): PushEnvironment => ({
  hasServiceWorker: true, hasPushManager: true, hasNotification: true,
  userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120', platform: 'Win32', maxTouchPoints: 0, standalone: false, ...over,
})

describe('what this browser can do about Web Push', () => {
  it('supports a complete desktop browser and refuses one without Push', () => {
    expect(pushSupport(env())).toBe('supported')
    expect(pushSupport(env({ hasPushManager: false }))).toBe('unsupported')
    expect(pushSupport(env({ hasServiceWorker: false }))).toBe('unsupported')
  })

  it('asks iPhone and iPad (also an iPad that says it is a Mac) to add the app to the Home Screen first', () => {
    const iphone = { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari', platform: 'iPhone' }
    const ipad = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari', platform: 'MacIntel', maxTouchPoints: 5 }
    expect(isIos(env(iphone))).toBe(true)
    expect(isIos(env(ipad))).toBe(true)
    expect(isIos(env({ platform: 'MacIntel', maxTouchPoints: 0, userAgent: 'Macintosh' }))).toBe(false)
    expect(pushSupport(env({ ...iphone, hasPushManager: false }))).toBe('ios-needs-install')
    expect(pushSupport(env({ ...ipad, hasPushManager: false }))).toBe('ios-needs-install')
    // Installed: it can be switched on.
    expect(pushSupport(env({ ...iphone, standalone: true }))).toBe('supported')
  })

  it('turns the server key into bytes and names a device', () => {
    expect([...urlBase64ToBytes('AQID')]).toEqual([1, 2, 3])
    expect([...urlBase64ToBytes('-_8')]).toEqual([251, 255])
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Edg/120')).toBe('Edge · Windows')
    expect(deviceLabel('Mozilla/5.0 (iPhone) Safari/604')).toBe('Safari · iPhone')
  })
})

describe('the state of push on this device', () => {
  const facts = (patch: Partial<PushFacts> = {}, key: Partial<PushFacts['key']> = {}): PushFacts => ({
    key: { pending: false, failed: false, configured: true, ...key },
    support: 'supported', permission: 'default', subscribed: false, devicesPending: false, devicesFailed: false, ...patch,
  })

  it('tells a failed key lookup apart from a server that is not set up', () => {
    expect(pushStateOf(facts({}, { failed: true, configured: false })).kind).toBe('error')
    expect(pushStateOf(facts({}, { configured: false })).kind).toBe('unconfigured')
    // A failed lookup is an error whatever the browser could do.
    expect(pushStateOf(facts({ support: 'unsupported', permission: 'denied' }, { failed: true, configured: false })).kind).toBe('error')
  })

  it('is loading while the key or the devices are still being read, including a retry', () => {
    expect(pushStateOf(facts({}, { pending: true, configured: false })).kind).toBe('loading')
    expect(pushStateOf(facts({}, { pending: true, failed: true, configured: false })).kind).toBe('loading')
    expect(pushStateOf(facts({ devicesPending: true })).kind).toBe('loading')
  })

  it('does not guess "off" when the person\'s devices could not be read', () => {
    expect(pushStateOf(facts({ devicesFailed: true })).kind).toBe('error')
    expect(pushStateOf(facts({ devicesFailed: true, permission: 'granted' })).kind).toBe('error')
    // What the browser alone decides is still said.
    expect(pushStateOf(facts({ devicesFailed: true, permission: 'denied' })).kind).toBe('denied')
    expect(pushStateOf(facts({ devicesFailed: true, devicesPending: true })).kind).toBe('loading')
  })

  it('then follows the browser, the permission and this device\'s subscription', () => {
    expect(pushStateOf(facts({ support: 'unsupported' })).kind).toBe('unsupported')
    expect(pushStateOf(facts({ support: 'ios-needs-install' })).kind).toBe('ios-needs-install')
    expect(pushStateOf(facts({ permission: 'denied' })).kind).toBe('denied')
    expect(pushStateOf(facts({ permission: 'granted', subscribed: true })).kind).toBe('on')
    expect(pushStateOf(facts({ permission: 'granted' })).kind).toBe('off')
    expect(pushStateOf(facts()).kind).toBe('off')
    // The server not being set up comes first: nothing on this device can help then.
    expect(pushStateOf(facts({ support: 'unsupported' }, { configured: false })).kind).toBe('unconfigured')
  })
})

describe('the service worker', () => {
  it('handles push and notificationclick only: no fetch handler, and no cache of the app', () => {
    expect(source).toMatch(/addEventListener\('push'/)
    expect(source).toMatch(/addEventListener\('notificationclick'/)
    expect(source).not.toMatch(/addEventListener\(\s*['"]fetch['"]/)
    // Cache Storage holds one record only: who uses the browser.
    expect(source.match(/caches\.open\(\w+\)/g)).toEqual(['caches.open(OWNER_CACHE)'])
    expect(source).not.toMatch(/clients\.claim/)
    // A new worker takes over at once: the old one shows everything to anyone.
    expect(source).toMatch(/addEventListener\('install'[\s\S]*?skipWaiting\(\)/)
  })

  it('reads a push message and falls back to a generic one', () => {
    expect(sw.readPush({ data: { json: () => ({ v: 1, id: 'i1', title: 'Penfii', body: 'x', path: '/w/a/inbox' }) } }).id).toBe('i1')
    const bad = sw.readPush({ data: { json: () => { throw new Error('not json') } } })
    expect(bad.title).toBe('Penfii')
    expect(sw.readPush({ data: null }).path).toBe('/')
  })

  it('opens only paths inside the app', () => {
    expect(sw.safePath('/w/a/inbox')).toBe('/w/a/inbox')
    expect(sw.safePath('https://evil.test/')).toBe('/')
    expect(sw.safePath('//evil.test/')).toBe('/')
    expect(sw.safePath(undefined)).toBe('/')
  })

  it('suppresses a notification only for the screen that handles it', () => {
    const O = 'https://app.test'
    // A thread: only that thread.
    expect(sw.isViewing(`${O}/w/w1/c/c1/t/m1`, '/w/w1/c/c1/t/m1')).toBe(true)
    expect(sw.isViewing(`${O}/w/w1/c/c1`, '/w/w1/c/c1/t/m1')).toBe(false)
    // A channel, also inside its Project, and with a thread open beside it? (the channel itself only)
    expect(sw.isViewing(`${O}/w/w1/c/c1`, '/w/w1/c/c1')).toBe(true)
    expect(sw.isViewing(`${O}/w/w1/projects/p1/chat/c1`, '/w/w1/c/c1')).toBe(true)
    expect(sw.isViewing(`${O}/w/w1/c/c2`, '/w/w1/c/c1')).toBe(false)
    // A Task: its panel.
    expect(sw.isViewing(`${O}/w/w1/projects/p1/work?panel=ticket:t1`, '/w/w1/projects/p1/work?panel=ticket:t1')).toBe(true)
    expect(sw.isViewing(`${O}/w/w1/projects/p1/work`, '/w/w1/projects/p1/work?panel=ticket:t1')).toBe(false)
    expect(sw.isViewing(`${O}/w/w1/projects/p1/work?panel=ticket:t2`, '/w/w1/projects/p1/work?panel=ticket:t1')).toBe(false)
    // A Doc; and the Inbox (the fallback) is not a screen that handles a Task.
    expect(sw.isViewing(`${O}/w/w1/docs?doc=d1`, '/w/w1/docs?doc=d1')).toBe(true)
    expect(sw.isViewing(`${O}/w/w1/docs?doc=d2`, '/w/w1/docs?doc=d1')).toBe(false)
    expect(sw.isViewing(`${O}/w/w1/inbox`, '/w/w1/projects/p1/work?panel=ticket:t1')).toBe(false)
  })

  const CHROMIUM = 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36 Edg/120'
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
  const here = [{ url: 'https://app.test/w/w1/c/c1', focused: true, visibilityState: 'visible' }]
  const elsewhere = [{ url: 'https://app.test/w/w1/inbox', focused: true, visibilityState: 'visible' }]

  it('knows which browsers end a subscription for pushes that show nothing', () => {
    expect(sw.countsSilentPushes(IPHONE)).toBe(true)
    expect(sw.countsSilentPushes('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15')).toBe(true)
    expect(sw.countsSilentPushes(CHROMIUM)).toBe(false)
    expect(sw.countsSilentPushes('Mozilla/5.0 (iPhone) AppleWebKit/605 Version/17 EdgiOS/120 Mobile Safari/604')).toBe(false)
    expect(sw.countsSilentPushes(undefined)).toBe(false)
  })

  it('shows a push unless the open window already shows what it is about', async () => {
    expect((await pushed(CHROMIUM, elsewhere)).shown).toHaveLength(1)
    expect((await pushed(IPHONE, elsewhere)).shown[0].options.silent).toBe(false)
    // Chrome and Edge: nothing to show for the screen being looked at.
    expect((await pushed(CHROMIUM, here)).shown).toHaveLength(0)
  })

  it('on WebKit still shows the push for the screen being looked at, silently, and takes it down at once', async () => {
    const { shown, closed } = await pushed(IPHONE, here)
    expect(shown).toHaveLength(1)
    expect(shown[0].options.silent).toBe(true)
    expect(closed).toEqual(['inbox:i1'])
    // A push that is shown for real is not taken down.
    expect((await pushed(IPHONE, elsewhere)).closed).toEqual([])
  })

  it('does not fail the push event when the silent notification cannot be taken down, and keeps the tags', async () => {
    const failed = await pushed(IPHONE, here, { closeFails: true })
    expect(failed.shown).toHaveLength(1)
    // One notification per Inbox item; a push with no item gets none (but a tag when it must be found again).
    expect((await pushed(CHROMIUM, elsewhere)).shown[0].options.tag).toBe('inbox:i1')
    const unreadable = await pushed(CHROMIUM, elsewhere, { data: null })
    expect(unreadable.shown[0].options.tag).toBeUndefined()
  })

  // A push that reaches a browser someone else uses now, or nobody, tells nothing (PFI-237).
  const secret = { v: 1, to: 'u-a', id: 'i9', kind: 'mention.user', title: 'Penfii', body: 'You were mentioned', path: '/w/wa/c/secret' }
  const nothingOfIt = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(/mentioned|secret|i9|mention\.user|u-a/)

  it.each([['another person', 'u-b'], ['nobody (signed out)', null]] as const)('with %s recorded, shows nothing of the push, takes it down and unsubscribes', async (_name, owner) => {
    for (const data of [secret, { ...secret, to: owner === null ? undefined : 'u-a' }]) {
      const { shown, closed, unsubscribe } = await pushed(CHROMIUM, elsewhere, { data, owner })
      expect(shown).toEqual([{ title: 'Penfii', options: { tag: 'penfii.hidden', silent: true } }])
      expect(closed).toEqual(['penfii.hidden'])
      expect(unsubscribe).toHaveBeenCalledTimes(1)
      nothingOfIt(shown)
    }
  })

  it('leaves the subscription when the person came back before it was ended', async () => {
    const { shown, unsubscribe } = await pushed(CHROMIUM, elsewhere, { data: secret, owner: null, later: 'u-a' })
    nothingOfIt(shown)
    expect(unsubscribe).not.toHaveBeenCalled()
  })

  it('hides again on the next push when unsubscribing failed', async () => {
    for (let push = 0; push < 2; push += 1) {
      const { shown, unsubscribe } = await pushed(IPHONE, elsewhere, { data: secret, owner: 'u-b', unsubscribeFails: true })
      expect(unsubscribe).toHaveBeenCalledTimes(1)
      nothingOfIt(shown)
    }
  })

  it.each([
    ['no record', undefined, 'u-a'],
    ['a record that cannot be read', 7 as unknown as string, 'u-a'],
    ['no record and no recipient', undefined, undefined],
    ['a person recorded but no recipient in the push', 'u-b', undefined],
  ] as const)('with %s, says only that there is something new and keeps the subscription', async (_name, owner, to) => {
    for (const [language, body] of [['ko-KR', '새 알림이 있습니다'], ['en-US', 'You have a new notification']] as const) {
      const { shown, unsubscribe } = await pushed(CHROMIUM, elsewhere, { data: { ...secret, to }, owner, language })
      expect(shown).toHaveLength(1)
      expect(shown[0]).toMatchObject({ title: 'Penfii', options: { body, data: { path: '/' } } })
      expect(shown[0].options.tag).toBeUndefined()
      expect(shown[0].options.data).toEqual({ path: '/' })
      expect(unsubscribe).not.toHaveBeenCalled()
      nothingOfIt(shown)
    }
  })

  it('opens the item only for the person the notification was for', async () => {
    const data = { path: '/w/wa/c/secret', id: 'i9', to: 'u-a' }
    for (const [owner, path] of [['u-a', '/w/wa/c/secret'], ['u-b', '/'], [null, '/'], [undefined, '/']] as const) {
      const { click } = await pushed(CHROMIUM, elsewhere, { owner })
      expect(await click(data), String(owner)).toBe(path)
    }
    const { click } = await pushed(CHROMIUM, elsewhere)
    expect(await click({ path: '/w/wa/c/secret' })).toBe('/')
  })
})
