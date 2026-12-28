import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { IconQuickOpen, IconSearch } from './icons'

const paths = (icon: React.ReactElement) => [...render(icon).container.querySelectorAll('path')]

describe('the rail icons for Search and Quick open (UI-1 C-10)', () => {
  it('draws the magnifier as a ring, not a disc, and Quick open with a sign of its own', () => {
    const [glass] = paths(<IconSearch />)
    // Two circles in one path, the inner one cut out.
    expect(glass!.getAttribute('fill-rule')).toBe('evenodd')
    expect(glass!.getAttribute('d')!.match(/a[\d.]+ [\d.]+ 0 1 1 0 /g)).toHaveLength(2)
    expect(paths(<IconQuickOpen />)[0]!.getAttribute('d')).not.toBe(glass!.getAttribute('d'))
  })
})
