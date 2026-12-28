import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../../test/renderWithProviders'
import { AuditSection } from './AuditSection'

const api = vi.hoisted(() => ({ listAudit: vi.fn() }))
vi.mock('../../api', () => ({ api }))

const entry = (id: string, action: string, targetKind: string, more: object = {}) => ({
  id, action, targetKind, targetId: id, occurredAt: '2026-12-01T00:00:00Z', actorName: 'Al', data: {}, outcome: 'OK', ...more,
})

describe('the audit list (UI-1 C-8)', () => {
  it('says of every row what it is about, by its name or else by its kind', async () => {
    api.listAudit.mockResolvedValue({
      items: [
        entry('1', 'department.created', 'DEPARTMENT', { targetLabel: '개발' }),
        entry('2', 'channel.member_added', 'CHANNEL', { subjectLabel: 'Bo' }),
        entry('3', 'doc.restored', 'DOC'),
        entry('4', 'records.scrubbed', 'workspace'),
        entry('5', 'some.new_action', 'SOMETHING_NEW'),
      ],
    })
    renderWithProviders(<AuditSection workspaceId="w" />)
    await screen.findByText('개발')
    const targets = screen.getAllByRole('row').slice(1).map((row) => row.lastElementChild?.textContent)
    expect(targets).toEqual(['개발', '채널 · Bo', '문서', 'Workspace', '항목'])
  })
})
