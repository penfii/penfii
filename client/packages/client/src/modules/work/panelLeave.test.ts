import { describe, expect, it } from 'vitest'
import { leavesTicketPanel } from './panelParam'

describe('leavesTicketPanel (PFI-049)', () => {
  const at = (pathname: string, search = '') => ({ pathname, search })
  const open = at('/w/w/projects/p/work', '?panel=ticket%3At1&tab=activity')

  it('is a leave when the panel closes, shows another ticket or the page changes', () => {
    expect(leavesTicketPanel(open, at('/w/w/projects/p/work'))).toBe(true)
    expect(leavesTicketPanel(open, at('/w/w/projects/p/work', '?panel=ticket%3At2'))).toBe(true)
    expect(leavesTicketPanel(open, at('/w/w/inbox', '?panel=ticket%3At1'))).toBe(true)
  })

  it('is no leave when only another part of the query changes', () => {
    expect(leavesTicketPanel(open, at('/w/w/projects/p/work', '?panel=ticket%3At1&tab=comments'))).toBe(false)
    expect(leavesTicketPanel(open, at('/w/w/projects/p/work', '?layout=table&panel=ticket%3At1'))).toBe(false)
  })
})
