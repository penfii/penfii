/*
 * Penfii service worker: Web Push and notification clicks, nothing else.
 *
 * It has no `fetch` handler and no cache: it never sits between the app and the network. Offline
 * reading and writing is a separate feature and is not done here.
 *
 * A push message is JSON made by the server: { v, to, id, kind, title, body, path }. It holds no message
 * text and no workspace name; `path` is where the Inbox would open the same item.
 *
 * A subscription belongs to the browser, so it can outlive the person it was made for. The app keeps who uses this
 * browser in Cache Storage (modules/push/pushOwner.ts), and every push is compared with that before anything of it
 * is shown: this check needs no network and holds when unsubscribing failed.
 */

const NAVIGATE_MESSAGE = 'penfii.navigate'
const OWNER_CACHE = 'penfii-push'
const OWNER_ENTRY = '/penfii-push-owner'
const HIDDEN_TAG = 'penfii.hidden'

/** The message of a push event, or a generic one when it cannot be read. */
function readPush(event) {
  try {
    const data = event.data ? event.data.json() : null
    if (data && typeof data === 'object') return data
  } catch {
    // Fall through to the generic message.
  }
  return { v: 1, id: null, kind: 'unknown', title: 'Penfii', body: '', path: '/' }
}

/** Only a path inside this app is ever opened. */
function safePath(path) {
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') ? path : '/'
}

function splitPath(path) {
  const url = new URL(path, 'https://penfii.invalid')
  return { pathname: url.pathname.replace(/\/+$/, ''), search: url.searchParams }
}

/**
 * Whether a window is showing what the notification is about. A channel is also shown by the same
 * channel inside its Project; a Task is shown by its panel; a Doc by its page. Being in the app on
 * some other screen does not count.
 */
function isViewing(windowUrl, targetPath) {
  const here = splitPath(windowUrl)
  const target = splitPath(safePath(targetPath))
  const ticket = target.search.get('panel')
  if (ticket && ticket.startsWith('ticket:')) return here.search.get('panel') === ticket
  const doc = target.search.get('doc')
  if (doc) return here.pathname === target.pathname && here.search.get('doc') === doc
  if (here.pathname === target.pathname) return true
  // /w/{ws}/c/{conversation}[/t/{root}] is also /w/{ws}/projects/{p}/chat/{conversation}[/t/{root}]
  const channel = /^\/w\/([^/]+)\/c\/([^/]+)(\/t\/[^/]+)?$/.exec(target.pathname)
  if (channel) {
    const inProject = new RegExp(`^/w/${channel[1]}/projects/[^/]+/chat/${channel[2]}${channel[3] ?? ''}$`)
    return inProject.test(here.pathname)
  }
  return false
}

/**
 * WebKit (Safari, and every Home Screen app on iPhone and iPad) gives a subscription a small quota
 * of pushes that end without a visible notification and then removes the subscription, silently.
 * Chromium browsers (Chrome, Edge) have no such quota: they only need a visible window.
 */
function countsSilentPushes(userAgent) {
  const ua = String(userAgent || '')
  return /AppleWebKit/.test(ua) && !/(Chrome|Chromium|CriOS|Edg|EdgA|EdgiOS|OPR)\//.test(ua)
}

/** Who uses this browser: an id, null after a sign-out, undefined when there is no record to read. */
async function readOwner() {
  try {
    const cache = await self.caches.open(OWNER_CACHE)
    const record = await cache.match(OWNER_ENTRY)
    const user = record ? (await record.json()).user : undefined
    return typeof user === 'string' || user === null ? user : undefined
  } catch {
    return undefined
  }
}

/** `own`: for the person using the browser. `other`: known to be for someone else. `unknown`: it cannot be told. */
function audienceOf(owner, to) {
  if (owner === null) return 'other'
  if (owner === undefined || typeof to !== 'string') return 'unknown'
  return owner === to ? 'own' : 'other'
}

/**
 * A push for someone who is not here. Browsers require a notification for every push, so an empty silent one is shown
 * and taken down at once; the subscription ends so it does not come again. Each step fails on its own.
 */
async function hide(to) {
  try {
    await self.registration.showNotification('Penfii', { tag: HIDDEN_TAG, silent: true })
    for (const shown of await self.registration.getNotifications({ tag: HIDDEN_TAG })) shown.close()
  } catch {
    // Nothing of the message is in it.
  }
  try {
    const subscription = await self.registration.pushManager.getSubscription()
    // Read again: the person may have come back meanwhile and had it restored.
    if (subscription && audienceOf(await readOwner(), to) !== 'own') await subscription.unsubscribe()
  } catch {
    // The next push is compared again.
  }
}

/** It cannot be told whose push this is: say only that there is something, and name nothing. */
async function showGeneric() {
  const korean = String((self.navigator && self.navigator.language) || '').toLowerCase().startsWith('ko')
  await self.registration.showNotification('Penfii', {
    body: korean ? '새 알림이 있습니다' : 'You have a new notification',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { path: '/' },
  })
}

async function showUnlessViewing(event) {
  const message = readPush(event)
  const audience = audienceOf(await readOwner(), message.to)
  if (audience === 'other') return hide(message.to)
  if (audience === 'unknown') return showGeneric()
  const path = safePath(message.path)
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const viewing = windows.some((client) => client.visibilityState === 'visible' && client.focused && isViewing(client.url, path))
  // The Inbox and the open screen refresh themselves through the app's socket; nothing to show.
  const mustShow = viewing && countsSilentPushes(self.navigator && self.navigator.userAgent)
  if (viewing && !mustShow) return
  // One notification per Inbox item: a repeated push replaces it instead of stacking. (A push that
  // cannot be read has no item; the one shown only to satisfy WebKit still needs a tag to be found.)
  const tag = message.id ? `inbox:${message.id}` : viewing ? 'inbox:viewing' : undefined
  await self.registration.showNotification(String(message.title || 'Penfii'), {
    body: String(message.body || ''),
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag,
    data: { path, id: message.id ?? null, to: message.to },
    // Shown only to satisfy WebKit's quota: no sound, and it is taken down again at once.
    silent: viewing,
  })
  if (viewing) {
    // It is already shown, so a failure to take it down must not fail the push event.
    try {
      for (const shown of await self.registration.getNotifications({ tag })) shown.close()
    } catch {
      // Left on screen; the person is looking at the same screen anyway.
    }
  }
}

/** The item of a clicked notification is opened only for the person it was for. */
async function clickedPath(data) {
  return data && audienceOf(await readOwner(), data.to) === 'own' ? safePath(data.path) : '/'
}

async function openTarget(path) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const target = safePath(path)
  const client = windows.find((c) => c.focused) ?? windows.find((c) => c.visibilityState === 'visible') ?? windows[0]
  if (client) {
    await client.focus()
    // The app moves within itself (no reload); a window that cannot hear it is navigated.
    client.postMessage({ type: NAVIGATE_MESSAGE, path: target })
    return
  }
  await self.clients.openWindow(target)
}

// Only inside a service worker (the unit tests load this file in Node).
if (typeof ServiceWorkerGlobalScope !== 'undefined' && self instanceof ServiceWorkerGlobalScope) {
  // A new version takes over at once, so that pushes are not left to a worker without the check above. There is no
  // fetch handler and no cache of the app, so no open page depends on the old one.
  self.addEventListener('install', () => {
    self.skipWaiting()
  })

  self.addEventListener('push', (event) => {
    event.waitUntil(showUnlessViewing(event))
  })

  self.addEventListener('notificationclick', (event) => {
    event.notification.close()
    const data = event.notification.data
    event.waitUntil(clickedPath(data).then(openTarget))
  })

}

// Lets the unit tests load this file.
if (typeof module !== 'undefined') module.exports = { readPush, safePath, isViewing, countsSilentPushes, showUnlessViewing, clickedPath, NAVIGATE_MESSAGE, OWNER_CACHE, OWNER_ENTRY }
