import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

test('Table bulk selection survives desktop to narrow to desktop layout changes', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const project = await api.createProject(workspace, `e2e-pfi091-bulk-${randomUUID().slice(0, 6)}`)
  const ticket = await api.createTicket(project.id, 'Bulk selection survives resize')

  await page.setViewportSize({ width: 1440, height: 900 })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/projects/${project.id}/work?layout=table`)
  const checkbox = page.getByRole('checkbox', { name: `Select ${ticket.key}` })
  await expect(checkbox).toBeVisible()
  await checkbox.check()
  const bar = page.getByRole('region', { name: 'Bulk change' })
  await expect(bar).toContainText('1 selected')
  await expect(checkbox).toBeChecked()

  await page.setViewportSize({ width: 600, height: 900 })
  await expect(page.getByRole('table')).toHaveCount(0)
  await page.setViewportSize({ width: 1440, height: 900 })

  await expect(page.getByRole('table')).toBeVisible()
  await expect(page.getByRole('checkbox', { name: `Select ${ticket.key}` })).toBeChecked()
  await expect(bar).toContainText('1 selected')
  await expect(bar).toBeVisible()
})
