// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ listPushSubscriptions: vi.fn(), subscribePush: vi.fn(), getPushPublicKey: vi.fn(), logout: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { purgeUserStorage } from '../../app/userBoundary'
import { fakeLocks } from '../../test/fakeLocks'
import { fakePush, removeFakePush } from '../../test/fakePush'
import { checkPushOwner, PUSH_RESTORE_PREFIX, signOutOfServer, subscribeThisDevice, withPushLock } from './pushDevice'
import { mirrorOwner, ownerOf, ownerStamp, setOwner } from '../../data/pushOwner'

beforeEach(() => {
  localStorage.clear()
  Object.values(api).forEach((fn) => fn.mockReset())
  api.listPushSubscriptions.mockResolvedValue([])
  api.subscribePush.mockResolvedValue({ id: 'd1' })
  Object.defineProperty(navigator, 'locks', { value: fakeLocks(), configurable: true })
})
afterEach(() => {
  removeFakePush()
  Reflect.deleteProperty(navigator, 'locks')
})

const registration = async () => (await navigator.serviceWorker.getRegistration())!

describe('one change to the subscription at a time', () => {
  it('a check that runs while a subscription is being registered waits, and then finds it listed', async () => {
    const browser = fakePush({ endpoint: null })
    setOwner('a')
    let registered: () => void = () => undefined
    api.subscribePush.mockReturnValue(new Promise<void>((resolve) => { registered = resolve }))
    const turningOn = registration().then((found) => withPushLock(() => subscribeThisDevice(found, 'AQID')))
    await vi.waitFor(() => expect(api.subscribePush).toHaveBeenCalled())
    const checking = checkPushOwner('a', 'b')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(api.listPushSubscriptions).not.toHaveBeenCalled()
    api.listPushSubscriptions.mockResolvedValue([{ id: 'd1', endpoint: 'https://push.test/new' }])
    registered()
    await turningOn
    await checking
    expect(browser.log).toEqual(['subscribe'])
    expect(browser.subscription).not.toBeNull()
  })

  it('leaves no subscription when the person signs out while it is being made', async () => {
    const browser = fakePush({ endpoint: null })
    setOwner('a')
    const found = await registration()
    const subscribe = found.pushManager.subscribe.bind(found.pushManager)
    vi.spyOn(found.pushManager, 'subscribe').mockImplementation(async (options) => {
      setOwner(null)
      return subscribe(options)
    })
    expect(await subscribeThisDevice(found, 'AQID')).toBeNull()
    expect(browser.subscription).toBeNull()
    expect(api.subscribePush).not.toHaveBeenCalled()
  })

  it('replaces a subscription left by someone else instead of registering its address', async () => {
    const browser = fakePush({ endpoint: 'https://push.test/theirs' })
    setOwner('b')
    await subscribeThisDevice(await registration(), 'AQID')
    expect(browser.log).toEqual(['unsubscribe', 'subscribe'])
    expect(api.subscribePush.mock.calls[0]![0]).toMatchObject({ endpoint: 'https://push.test/new' })
  })

  it('leaves the subscription when the person changes while the list is read', async () => {
    const browser = fakePush()
    setOwner('b')
    let answer: (devices: unknown[]) => void = () => undefined
    api.listPushSubscriptions.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const checking = checkPushOwner('b', null)
    await vi.waitFor(() => expect(api.listPushSubscriptions).toHaveBeenCalled())
    setOwner('a')
    answer([])
    await checking
    expect(browser.subscription).not.toBeNull()
  })

  it('a sign-out clean-up that gets the lock only after someone signed in again leaves theirs', async () => {
    const browser = fakePush()
    setOwner(null)
    api.logout.mockResolvedValue(undefined)
    let free: () => void = () => undefined
    const holding = withPushLock(() => new Promise<void>((resolve) => { free = resolve }))
    const signingOut = signOutOfServer('a')
    await new Promise((resolve) => setTimeout(resolve, 0))
    setOwner('b')
    free()
    await holding
    await signingOut
    expect(browser.subscription).not.toBeNull()
  })

  it('removes the subscription when the list cannot be read and someone else used this browser', async () => {
    const browser = fakePush()
    setOwner('b')
    api.listPushSubscriptions.mockRejectedValue(new Error('offline'))
    await checkPushOwner('b', null)
    expect(browser.subscription).toBeNull()
  })
})

describe('the record the service worker reads', () => {
  it('says nobody once the server has signed out, though a tab opened meanwhile recorded the person again', async () => {
    fakePush({ endpoint: null })
    setOwner(null)
    let answer: () => void = () => undefined
    api.logout.mockReturnValue(new Promise<void>((resolve) => { answer = resolve }))
    const signingOut = signOutOfServer('a')
    await vi.waitFor(() => expect(api.logout).toHaveBeenCalled())
    setOwner('a')
    answer()
    await signingOut
    expect(ownerOf(ownerStamp())).toBeNull()
  })

  it('ends with the newest value however the writes finish', async () => {
    const browser = fakePush()
    setOwner('a')
    let finish: () => void = () => undefined
    browser.holdPut = new Promise((resolve) => { finish = resolve })
    const first = mirrorOwner()
    await vi.waitFor(() => expect(browser.holdPut).toBeUndefined())
    setOwner(null)
    await mirrorOwner()
    // The older write lands last.
    finish()
    await first
    expect(browser.owner()).toBeNull()
  })

  it('is removed, not left naming an earlier person, when it cannot be written', async () => {
    const browser = fakePush()
    setOwner('a')
    await mirrorOwner()
    browser.cacheFails = true
    setOwner(null)
    await mirrorOwner()
    expect(browser.owner()).toBeUndefined()
  })

  it('survives what a sign-out removes from storage, as does the mark for restoring push', () => {
    setOwner(null)
    localStorage.setItem(`${PUSH_RESTORE_PREFIX}a`, '1')
    purgeUserStorage()
    expect(ownerOf(ownerStamp())).toBeNull()
    expect(localStorage.getItem(`${PUSH_RESTORE_PREFIX}a`)).toBe('1')
  })
})
