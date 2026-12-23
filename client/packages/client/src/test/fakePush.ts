/** A browser with push allowed: one subscription, the shown notifications and Cache Storage, as far as the app uses them. */
export function fakePush({ permission = 'granted' as NotificationPermission, endpoint = 'https://push.test/mine' as string | null } = {}) {
  const log: string[] = []
  const made = (address: string) => ({
    endpoint: address,
    toJSON: () => ({ endpoint: address, keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => {
      await browser.beforeUnsubscribe
      if (browser.unsubscribeFails) throw new Error('refused')
      browser.subscription = null
      log.push('unsubscribe')
      return true
    },
  })
  const records = new Map<string, string>()
  const browser = {
    log,
    subscription: endpoint === null ? null : made(endpoint),
    beforeUnsubscribe: undefined as Promise<void> | undefined,
    unsubscribeFails: false,
    cacheFails: false,
    /** Holds the next write of the record, so that a later one can finish first. */
    holdPut: undefined as Promise<void> | undefined,
    calls: 0,
    requestPermission: async () => permission,
    /** Who the service worker would read: an id, null for nobody, undefined for no record. */
    owner: (): string | null | undefined => {
      const record = records.get('/penfii-push-owner')
      return record === undefined ? undefined : (JSON.parse(record) as { user: string | null }).user
    },
  }
  const pushManager = {
    getSubscription: async () => { browser.calls += 1; return browser.subscription },
    subscribe: async () => { browser.calls += 1; log.push('subscribe'); return (browser.subscription = made('https://push.test/new')) },
  }
  const registration = { pushManager, getNotifications: async () => [{ close: () => log.push('close') }] }
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { getRegistration: async () => registration, ready: Promise.resolve(registration) } })
  Object.defineProperty(window, 'Notification', { configurable: true, value: { permission, requestPermission: () => browser.requestPermission() } })
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
    open: async () => ({
      put: async (key: string, response: Response) => {
        if (browser.cacheFails) throw new Error('quota')
        const held = browser.holdPut
        browser.holdPut = undefined
        await held
        records.set(key, await response.text())
      },
      delete: async (key: string) => records.delete(key),
    }),
  } })
  return browser
}

export function removeFakePush(): void {
  Reflect.deleteProperty(navigator, 'serviceWorker')
  Reflect.deleteProperty(window, 'Notification')
  Reflect.deleteProperty(globalThis, 'caches')
}
