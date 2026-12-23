import { expect, type BrowserContext, type Page } from '@playwright/test'

/**
 * What a spec about pushes needs, for `test.use`: service workers (the suite blocks them) and the full Chromium. The
 * default headless shell has no notifications: it answers 'denied' also when the permission was granted.
 */
export const PUSH_BROWSER = {
  serviceWorkers: 'allow' as const,
  // A channel of Chromium's only: the specs skip the other engines, which must still be able to start.
  channel: async ({ browserName }: { browserName: string }, provide: (channel: string | undefined) => Promise<void>) => {
    await provide(browserName === 'chromium' ? 'chromium' : undefined)
  },
}

/** Push on the real service worker without a push service: Chromium's protocol hands a message to the worker. */
export async function pushDelivery(context: BrowserContext, page: Page, baseURL: string | undefined) {
  const origin = new URL(baseURL ?? '').origin
  await context.grantPermissions(['notifications'], { origin })
  const session = await context.newCDPSession(page)
  let registrationId = ''
  session.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
    registrationId = registrations.find((item) => item.scopeURL === `${origin}/` && !item.isDeleted)?.registrationId ?? registrationId
  })
  await session.send('ServiceWorker.enable')
  /**
   * How many pushes the worker has finished with: a notification shown, or the hidden one looked up to be closed.
   * Listing notifications while one is being shown can make Chromium drop it, so nothing else looks before that.
   */
  const handled = () => {
    const worker = context.serviceWorkers().find((item) => item.url() === `${origin}/sw.js`)
    if (!worker) throw new Error('the service worker is not running')
    return worker.evaluate(() => {
      type Shown = { tag?: string }
      const scope = self as unknown as { e2eHandled?: number; registration: { showNotification: (title: string, options?: Shown) => Promise<void>; getNotifications: (filter?: Shown) => Promise<unknown[]> } }
      if (scope.e2eHandled === undefined) {
        scope.e2eHandled = 0
        const registration = scope.registration
        const show = registration.showNotification.bind(registration)
        const list = registration.getNotifications.bind(registration)
        registration.showNotification = async (title, options) => {
          await show(title, options)
          if (options?.tag !== 'penfii.hidden') scope.e2eHandled! += 1
        }
        registration.getNotifications = async (filter) => {
          const found = await list(filter)
          if (filter?.tag === 'penfii.hidden') scope.e2eHandled! += 1
          return found
        }
      }
      return scope.e2eHandled
    })
  }
  return {
    origin,
    registered: () => registrationId !== '',
    /** `body` also serves as the item id, so two bodies are two notifications. */
    push: async (to: string, body: string, path = '/') => {
      const before = await handled()
      await session.send('ServiceWorker.deliverPushMessage', {
        origin, registrationId, data: JSON.stringify({ v: 1, to, id: body, kind: 'mention.user', title: 'Penfii', body, path }),
      })
      await expect.poll(handled, { message: `the worker finishes the push "${body}"` }).toBeGreaterThan(before)
    },
  }
}

/** The bodies of the notifications on screen. */
export const shownPushes = (page: Page) => page.evaluate(async () => {
  const registration = await navigator.serviceWorker.ready
  return (await registration.getNotifications()).map((notification) => notification.body)
})

/** What the app has written for the worker about who uses this browser. */
export const pushOwner = (page: Page) => page.evaluate(async () => {
  const record = await (await caches.open('penfii-push')).match('/penfii-push-owner')
  return record ? ((await record.json()) as { user: string | null }).user : undefined
})
