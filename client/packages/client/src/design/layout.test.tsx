import { cleanup, render } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { MOBILE_MAX_WIDTH, OVERLAY_MAX_WIDTH, STACKED_MAX_WIDTH } from './layout'
import { Dialog } from './ui'

HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', '') }
HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open') }

const css = (file: string) => readFileSync(resolve(__dirname, file), 'utf8')

afterEach(cleanup)

describe('layout breakpoints', () => {
  it('are the widths the shell stylesheets switch at', () => {
    expect(css('../shell/shell.css')).toContain(`@media (max-width: ${String(STACKED_MAX_WIDTH)}px)`)
    expect(css('../modules/work/work.css')).toContain(`@media (max-width: ${String(OVERLAY_MAX_WIDTH)}px)`)
    expect(css('sheet.css')).toContain(`@media (max-width: ${String(MOBILE_MAX_WIDTH)}px)`)
  })

  it('keep the desktop dialog rules just above the phone width', () => {
    expect(css('system.css')).toContain(`@media (min-width: ${String(MOBILE_MAX_WIDTH + 1)}px)`)
  })
})

describe('Dialog size', () => {
  const dialog = () => document.querySelector('dialog') as HTMLDialogElement
  const view = (size?: 'sm' | 'md' | 'lg' | 'full') =>
    render(<I18nProvider><Dialog open title="T" size={size} onClose={() => undefined}><p>body</p></Dialog></I18nProvider>)

  it('is sm unless a caller asks for more', () => {
    view()
    expect(dialog().dataset.size).toBe('sm')
  })

  it.each(['md', 'lg', 'full'] as const)('passes %s to the stylesheet', (size) => {
    view(size)
    expect(dialog().dataset.size).toBe(size)
  })

  it('has a width rule for every size above sm', () => {
    const system = css('system.css')
    for (const size of ['md', 'lg', 'full']) expect(system).toContain(`.dialog[data-size="${size}"]`)
  })

  it('locks the page behind it on a desktop window too, and unlocks on close', () => {
    const open = view()
    expect(document.documentElement.classList.contains('m-scroll-locked')).toBe(true)
    open.unmount()
    expect(document.documentElement.classList.contains('m-scroll-locked')).toBe(false)
  })
})

describe('the select arrow (PR-13)', () => {
  const block = (source: string, selector: string) => {
    const start = source.indexOf(`${selector} {`)
    return start === -1 ? '' : source.slice(start, source.indexOf('}', start))
  }

  it('is drawn once: the browser arrow is off where the stylesheet draws its own', () => {
    const rule = block(css('system.css'), 'select:where(:not([multiple]):not([size]))')
    expect(rule).toContain('appearance: none')
    expect(rule).toContain('background-image')
  })

  it('comes back from the browser in forced colors, where a drawn background is dropped', () => {
    const system = css('system.css')
    const forced = system.slice(system.indexOf('@media (forced-colors: active)'))
    expect(system).toContain('@media (forced-colors: active)')
    expect(block(forced, '  select:where(:not([multiple]):not([size]))')).toContain('appearance: auto')
  })

  it('keeps the arrow on a read-only field, which changes only the colour', () => {
    expect(css('system.css')).not.toMatch(/is-readonly[^{]*select\)?\s*\{[^}]*background:/)
  })
})
