// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { useReadFields } from './useReadFields'

it('text typed while the save is on its way is still unsaved after it', () => {
  const { result, rerender } = renderHook(({ name }) => useReadFields({ name }, (_k, v) => v.trim()), { initialProps: { name: 'Old' } })
  act(() => result.current.set('name', 'A'))
  act(() => result.current.set('name', 'AB'))
  rerender({ name: 'A' })
  act(() => result.current.settle({ name: 'A' }))
  expect(result.current.changed).toEqual(['name'])
  expect(result.current.read.name).toBe('A')
})
