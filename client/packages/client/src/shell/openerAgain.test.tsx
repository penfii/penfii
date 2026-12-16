import { afterEach, describe, expect, it } from 'vitest'
import { findOpenerAgain, markOpener } from './openerAgain'

afterEach(() => { document.body.innerHTML = '' })

const row = (id: string, chip: string) => `<div data-message-id="${id}"><a class="link-chip link-chip-ticket" href="/t/1" data-ref-id="1">${chip}</a></div>`

describe('finding the control that opened a panel after a live update replaced it', () => {
  it('finds the replacement in the same message, not the same chip in another one', () => {
    document.body.innerHTML = row('m1', 'Ticket A') + row('m2', 'Ticket A')
    const original = document.querySelector<HTMLElement>('[data-message-id="m2"] a')!
    const mark = markOpener(original)
    document.body.innerHTML = row('m1', 'Ticket A') + row('m2', 'Ticket A')
    const again = findOpenerAgain(mark)
    expect(again).not.toBe(original)
    expect(again?.closest('[data-message-id]')?.getAttribute('data-message-id')).toBe('m2')
  })

  it('finds nothing when the control is gone or now says something else', () => {
    document.body.innerHTML = row('m1', 'Ticket A')
    const mark = markOpener(document.querySelector<HTMLElement>('a')!)
    document.body.innerHTML = row('m1', 'Ticket B').replace('data-ref-id="1"', 'data-ref-id="2"')
    expect(findOpenerAgain(mark)).toBeNull()
    document.body.innerHTML = ''
    expect(findOpenerAgain(mark)).toBeNull()
  })

  it('keeps finding a reference whose words changed, and a plain control only by its words', () => {
    document.body.innerHTML = row('m1', 'KEY-1')
    const mark = markOpener(document.querySelector<HTMLElement>('a')!)
    document.body.innerHTML = row('m1', 'KEY-1 Fix the login')
    expect(findOpenerAgain(mark)).not.toBeNull()
    document.body.innerHTML = '<div id="x"><button class="b">Open</button></div>'
    const plain = markOpener(document.querySelector<HTMLElement>('button')!)
    document.body.innerHTML = '<div id="x"><button class="b">Other</button></div>'
    expect(findOpenerAgain(plain)).toBeNull()
  })

  it('never returns a control inside the panel', () => {
    document.body.innerHTML = row('m1', 'Ticket A')
    const mark = markOpener(document.querySelector<HTMLElement>('a')!)
    document.body.innerHTML = '<aside class="detail-panel"><a class="link-chip link-chip-ticket" href="/t/1" data-ref-id="1">Ticket A</a></aside>'
    expect(findOpenerAgain(mark)).toBeNull()
  })
})
