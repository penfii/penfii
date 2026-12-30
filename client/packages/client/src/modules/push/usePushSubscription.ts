import { useCallback, useEffect, useState } from 'react'
import { queryKeys } from '../../data/queryKeys'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { PushSubscriptionInfo } from '@penfii/contracts'
import { api } from '../../api'
import { subscribeThisDevice, withPushLock } from './pushDevice'
import { currentEnvironment, pushSupport, type PushSupport } from './pushSupport'
import { noAnswer } from '../../ui/lostAnswer'

export type PushState =
  | { kind: 'loading' }
  /** The server answered that it has no VAPID key: an administrator has to set push up. */
  | { kind: 'unconfigured' }
  /** The server's push settings could not be read (network, server error); not the same as "not set up". */
  | { kind: 'error' }
  | { kind: 'unsupported' }
  | { kind: 'ios-needs-install' }
  | { kind: 'denied' }
  | { kind: 'off' }
  | { kind: 'on' }

const KEY = queryKeys.pushSubscriptions

export type PushFacts = {
  /** The server's public key lookup: still running, failed, or its answer. */
  key: { pending: boolean; failed: boolean; configured: boolean }
  support: PushSupport
  permission: NotificationPermission
  /** The server lists this browser's subscription. */
  subscribed: boolean
  /** The person's devices are still being read. */
  devicesPending: boolean
  /** The person's devices could not be read, so whether this device is subscribed is not known. */
  devicesFailed: boolean
}

/**
 * The one state this device's push is in, from what is known about the server, the browser and the person. A key
 * lookup that failed is an error with a retry, never "not set up": only the server's own answer says that.
 */
export function pushStateOf(facts: PushFacts): PushState {
  if (facts.key.pending) return { kind: 'loading' }
  if (facts.key.failed) return { kind: 'error' }
  if (!facts.key.configured) return { kind: 'unconfigured' }
  if (facts.support === 'unsupported') return { kind: 'unsupported' }
  if (facts.support === 'ios-needs-install') return { kind: 'ios-needs-install' }
  if (facts.permission === 'denied') return { kind: 'denied' }
  if (facts.devicesPending) return { kind: 'loading' }
  // Without the device list "off" would be a guess: a failed read is an error with a retry, like the key's.
  if (facts.devicesFailed) return { kind: 'error' }
  if (facts.permission === 'granted' && facts.subscribed) return { kind: 'on' }
  return { kind: 'off' }
}

/**
 * Whether this device receives Web Push, and the switch for it. The switch is per device: turning
 * it on asks the browser for permission (from the click that calls `turnOn`), subscribes with the
 * server's public key and registers the subscription; turning it off removes both.
 */
export function usePushSubscription() {
  const queryClient = useQueryClient()
  const support: PushSupport = pushSupport(currentEnvironment())
  const key = useQuery({ queryKey: queryKeys.pushPublicKey, queryFn: () => api.getPushPublicKey(), staleTime: 5 * 60_000, retry: false })
  const devices = useQuery({ queryKey: KEY, queryFn: () => api.listPushSubscriptions(), enabled: key.data?.configured === true })
  const [endpoint, setEndpoint] = useState<string | null>(null)
  const [permission, setPermission] = useState<NotificationPermission>(() => (typeof Notification === 'undefined' ? 'default' : Notification.permission))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<false | 'lost.done' | 'push.error'>(false)

  // This browser's own subscription, if it has one. A subscription cannot exist before the person gave the permission, so the
  // browser is not asked before: WebKit freezes the whole page inside pushManager.getSubscription() while the permission is
  // still 'default' (Settings -> Notifications hung in WebKit). Asking is the only thing that ever hangs there, so it waits.
  const refreshEndpoint = useCallback(async () => {
    if (support !== 'supported') return
    if (permission !== 'granted') {
      setEndpoint(null)
      return
    }
    try {
      const registration = await navigator.serviceWorker.ready
      const current = await registration.pushManager.getSubscription()
      setEndpoint(current?.endpoint ?? null)
    } catch {
      setEndpoint(null)
    }
  }, [support, permission])
  // Also after the list was read again: a restore or an owner check may have changed the subscription.
  useEffect(() => {
    void refreshEndpoint()
  }, [refreshEndpoint, devices.dataUpdatedAt])

  const mine: PushSubscriptionInfo | undefined = devices.data?.find((device) => device.endpoint === endpoint)
  // A read counts as failed only while there is no answer at all: a background refetch that fails (focus, back
  // online) keeps the last answer, and React Query keeps its data, so the card keeps showing what it knew.
  const keyFailed = key.isError && key.data === undefined
  const devicesFailed = devices.isError && devices.data === undefined
  const state = pushStateOf({
    // A retry after a failed read shows "checking" again until it answers.
    key: { pending: key.isPending || (keyFailed && key.isFetching), failed: keyFailed, configured: key.data?.configured === true },
    support,
    permission,
    subscribed: mine !== undefined,
    devicesPending: (devices.isPending && !devicesFailed) || (devicesFailed && devices.isFetching),
    devicesFailed,
  })
  const { refetch: refetchKey } = key
  const { refetch: refetchDevices } = devices
  const retry = useCallback(() => {
    if (keyFailed) void refetchKey()
    else if (devicesFailed) void refetchDevices()
  }, [keyFailed, devicesFailed, refetchKey, refetchDevices])

  const turnOn = useCallback(async () => {
    const publicKey = key.data?.publicKey
    if (!publicKey || support !== 'supported') return
    setBusy(true)
    setFailed(false)
    try {
      // Called straight from the click: browsers only ask for permission from a user gesture.
      const result = await Notification.requestPermission()
      setPermission(result)
      if (result !== 'granted') return
      // Waited for outside the lock: it may never settle.
      const registration = await navigator.serviceWorker.ready
      const subscription = await withPushLock(() => subscribeThisDevice(registration, publicKey))
      if (!subscription) return
      setEndpoint(subscription.endpoint)
      await queryClient.invalidateQueries({ queryKey: KEY })
    } catch (error) {
      setFailed(noAnswer(error) ? 'lost.done' : 'push.error')
    } finally {
      setBusy(false)
    }
  }, [key.data?.publicKey, queryClient, support])

  const removeDevice = useCallback(
    async (device: PushSubscriptionInfo) => {
      setBusy(true)
      setFailed(false)
      try {
        if (device.endpoint === endpoint) {
          const registration = await navigator.serviceWorker.ready
          const current = await registration.pushManager.getSubscription()
          await current?.unsubscribe()
          setEndpoint(null)
        }
        await api.unsubscribePush(device.id)
        await queryClient.invalidateQueries({ queryKey: KEY })
      } catch (error) {
        setFailed(noAnswer(error) ? 'lost.done' : 'push.error')
      } finally {
        setBusy(false)
      }
    },
    [endpoint, queryClient],
  )

  const turnOff = useCallback(async () => {
    if (mine) await removeDevice(mine)
  }, [mine, removeDevice])

  return { state, retry, busy, failed, devices: devices.data ?? [], thisEndpoint: endpoint, turnOn, turnOff, removeDevice }
}
