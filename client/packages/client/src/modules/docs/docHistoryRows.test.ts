import { describe, expect, it } from 'vitest'
import type { DocRecordSummary, DocVersionSummary } from '@penfii/contracts'
import { mergeRows, recordOf, versionOf } from './docHistoryRows'

const version = (versionNo: number, sourceRevisionNo: number) => ({ versionNo, sourceRevisionNo }) as DocVersionSummary
const record = (id: string, sourceRevisionNo: number) => ({ id, sourceRevisionNo }) as DocRecordSummary
const ids = (merged: ReturnType<typeof mergeRows>) => merged.rows.map((row) => row.id)

describe('the Versions and records of a Doc as one list (PFI-357)', () => {
  it('puts what holds the later text first', () => {
    const merged = mergeRows({ items: [version(2, 8), version(1, 3)], more: false }, { items: [record('c', 9), record('b', 5), record('a', 1)], more: false })
    expect(ids(merged)).toEqual(['rc', '2', 'rb', '1', 'ra'])
    expect(merged.older).toEqual([])
  })

  it('shows no line below the point one list has been read to', () => {
    const merged = mergeRows({ items: [version(2, 8), version(1, 3)], more: false }, { items: [record('c', 9), record('b', 5)], more: true })
    expect(ids(merged)).toEqual(['rc', '2', 'rb'])
    expect(merged.older).toEqual(['records'])
    const other = mergeRows({ items: [version(5, 8)], more: true }, { items: [record('c', 9), record('b', 5)], more: false })
    expect(ids(other)).toEqual(['rc', '5'])
    expect(other.older).toEqual(['versions'])
  })

  it('leaves the Versions as they are when there are no records', () => {
    const merged = mergeRows({ items: [version(3, 9), version(2, 5)], more: true }, { items: [], more: false })
    expect(ids(merged)).toEqual(['3', '2'])
    expect(merged.older).toEqual(['versions'])
  })

  it('tells a Version from a record in the address', () => {
    expect([versionOf('12'), versionOf('0'), versionOf('r12'), versionOf(null)]).toEqual([12, null, null, null])
    expect(recordOf('r0b9f6a52-5f0e-4c59-9f0e-1f2d3c4b5a69')).toBe('0b9f6a52-5f0e-4c59-9f0e-1f2d3c4b5a69')
    expect([recordOf('rabc'), recordOf('4'), recordOf(null)]).toEqual([null, null, null])
  })
})
