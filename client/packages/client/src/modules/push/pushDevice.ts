/**
 * This browser's one push subscription and the changes to it: it is removed at a sign-out, checked against its owner
 * at a sign-in, restored for the person who had it, and made by the switch in settings. All of them run one at a time,
 * also across tabs, so that no tab removes what another is just registering.
 */
import { api } from '../../api'
import { mirrorOwner, ownerOf, ownerStamp, PUSH_RESTORE_PREFIX, setOwner } from '../../data/pushOwner'
import { clearPendingLogout, markPendingLogout } from '../../data/pendingLogout'
import { deviceLabel, urlBase64ToBytes } from './pushSupport'

export { PUSH_RESTORE_PREFIX }
/** The longest a sign-out waits for the push clean-up before it asks the server anyway. */
export const PUSH_SIGN_OUT_WAIT_MS = 3000
const LOCK = 'penfii.push'

export async function withPushLock<T>(work: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return work()
  return await navigator.locks.request(LOCK, work) as T
}

/**
 * Whether the push manager may be asked at all. WebKit freezes the page inside `getSubscription` while the permission
 * is still 'default', and there is no subscription without the permission.
 */
function allowed(): boolean {
  return typeof Notification !== 'undefined' && Notification.permission === 'granted' && typeof navigator !== 'undefined' && 'serviceWorker' in navigator
}

/** Not `serviceWorker.ready`, which may never settle. */
async function currentRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  const registration = await navigator.serviceWorker.getRegistration()
  return registration?.pushManager ? registration : undefined
}

const attempt = async (work: () => unknown): Promise<void> => {
  try {
    await work()
  } catch {
    // Each step of a clean-up runs whatever the others did.
  }
}

async function closeShown(registration: ServiceWorkerRegistration): Promise<void> {
  await attempt(async () => {
    for (const shown of await registration.getNotifications()) shown.close()
  })
}

/** Creates (or keeps) the subscription and registers it; false, and no subscription left, if the person changed meanwhile. */
export async function subscribeThisDevice(registration: ServiceWorkerRegistration, publicKey: string): Promise<PushSubscription | null> {
  const since = ownerStamp()
  const gone = () => ownerStamp() !== since || ownerOf(since) === null
  if (gone()) return null
  let subscription = await registration.pushManager.getSubscription()
  if (subscription) {
    // One that is not this person's would deliver an earlier person's pushes to them: it is replaced, not reused.
    const endpoint = subscription.endpoint
    if (!(await api.listPushSubscriptions()).some((device) => device.endpoint === endpoint)) {
      await subscription.unsubscribe()
      subscription = null
    }
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToBytes(publicKey) })
  if (gone()) {
    await subscription.unsubscribe()
    return null
  }
  await register(subscription)
  return subscription
}

/** Records the subscription for the signed-in person, as part of their session. */
async function register(subscription: PushSubscription): Promise<void> {
  const json = subscription.toJSON()
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) throw new Error('incomplete subscription')
  await api.subscribePush(
    { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } },
    { userAgent: navigator.userAgent.slice(0, 400), label: deviceLabel(navigator.userAgent) },
  )
}

/**
 * After a sign-in was recorded: a subscription that is not the signed-in person's is removed, then the one they had
 * before their sign-out is made again. `before` is the record as it was: with the list unreadable, only a browser
 * that someone else used (or nobody) loses its subscription.
 */
export async function checkPushOwner(userId: string, before: string | null | undefined): Promise<void> {
  if (!allowed()) return
  const here = () => ownerOf(ownerStamp()) === userId
  await attempt(() => withPushLock(async () => {
    const registration = await currentRegistration()
    if (!registration || !here()) return
    const subscription = await registration.pushManager.getSubscription()
    if (subscription) {
      const mine = await api.listPushSubscriptions().then(
        (devices) => devices.some((device) => device.endpoint === subscription.endpoint),
        () => null,
      )
      if (!here()) return
      if (mine === false || (mine === null && before !== undefined && before !== userId)) {
        await attempt(() => subscription.unsubscribe())
        await closeShown(registration)
      } else if (mine === true) {
        // Again, so that the server knows which session it belongs to now (a new sign-in, a row of an earlier release).
        await attempt(() => register(subscription))
      }
    }
    const marker = `${PUSH_RESTORE_PREFIX}${userId}`
    if (localStorage.getItem(marker) === null) return
    // One try: if it fails the settings show push as off, and the person turns it on there.
    try {
      const key = await api.getPushPublicKey()
      if (key.publicKey && here()) await subscribeThisDevice(registration, key.publicKey)
    } finally {
      // A sign-out that came in between keeps it for the next sign-in.
      if (here()) localStorage.removeItem(marker)
    }
  }))
}

/** Unsubscribes the browser, takes down what is shown, then removes the server's row. `found`: there was one. */
async function removeForSignOut(found: () => void): Promise<void> {
  if (!allowed()) return
  await withPushLock(async () => {
    const registration = await currentRegistration()
    // Also when the lock came so late that someone has signed in again: the subscription is then theirs to check.
    if (!registration || typeof ownerOf(ownerStamp()) === 'string') return
    let endpoint: string | undefined
    await attempt(async () => {
      const subscription = await registration.pushManager.getSubscription()
      if (!subscription) return
      endpoint = subscription.endpoint
      found()
      await subscription.unsubscribe()
    })
    // After the unsubscribe: a push that arrives in between would otherwise stay on screen.
    await closeShown(registration)
    if (!endpoint) return
    await attempt(async () => {
      const row = (await api.listPushSubscriptions()).find((device) => device.endpoint === endpoint)
      if (row) await api.unsubscribePush(row.id)
    })
  })
}

/**
 * The sign-out of an explicit "log out" or account switch: the push clean-up first (it needs the session), at most
 * `PUSH_SIGN_OUT_WAIT_MS`, then the server's sign-out. If the page goes while the clean-up runs, the sign-out is sent
 * at once, and only once. Never rejects.
 */
export async function signOutOfServer(userId: string | undefined): Promise<void> {
  let sent: Promise<boolean> | null = null
  const send = (keepalive: boolean) => (sent ??= api.logout({ keepalive }).then(() => true, () => false))
  // Before anything is sent: a tab closed or a network lost on the way leaves the mark.
  markPendingLogout(null)
  let subscribed = false
  if (allowed()) {
    const leaving = () => void send(true)
    window.addEventListener('pagehide', leaving)
    let timer: number | undefined
    await Promise.race([
      attempt(() => removeForSignOut(() => {
        subscribed = true
        markPendingLogout(userId ?? null)
      })),
      new Promise<void>((resolve) => { timer = window.setTimeout(resolve, PUSH_SIGN_OUT_WAIT_MS) }),
    ])
    window.clearTimeout(timer)
    window.removeEventListener('pagehide', leaving)
  }
  // Only after the server has ended the session: with the cookie still alive a reload signs the person in again, and
  // push must not come back by itself then.
  const reached = await send(false)
  if (reached) clearPendingLogout()
  if (!reached || !userId) return
  // A tab opened while the session was still alive may have recorded the person again.
  if (ownerOf(ownerStamp()) === userId) {
    setOwner(null)
    void mirrorOwner()
  }
  if (subscribed) await attempt(() => localStorage.setItem(`${PUSH_RESTORE_PREFIX}${userId}`, '1'))
}
