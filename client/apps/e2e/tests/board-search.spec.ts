import { randomUUID } from 'node:crypto'
import { request as newRequest } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/**
 * X2-02: letters typed fast in the Board search were lost in Firefox and WebKit ("Information architecture" became
 * "Informton archiecue"): the box read its text from the address, and a render with the address of an earlier key came
 * after the next key. The keys here go in with no pause between them, so every key reaches the box before the address
 * of the previous one is written: the order of the defect, in every engine, with no wait.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:8080'
let board = ''

test.beforeAll(async () => {
  const request = await newRequest.newContext({ baseURL: BASE })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-board-search ${randomUUID().slice(0, 6)}`)
  await api.createTicket(project.id, 'Information architecture of the settings')
  await api.createTicket(project.id, '로그인 버튼 정렬')
  await api.createTicket(project.id, 'Unrelated ticket')
  board = `/w/${workspaceId}/projects/${project.id}/work?layout=board`
  await request.dispose()
})

test('the Board search keeps every letter typed fast, and the address follows it', async ({ page }) => {
  await logIn(page, accountA.email)
  await page.goto(board)
  const search = page.getByRole('searchbox', { name: 'Search title or key' })
  await expect(page.getByText('Unrelated ticket')).toBeVisible()

  await search.pressSequentially('Information architecture')
  await expect(search).toHaveValue('Information architecture')
  await expect(page.getByText('Information architecture of the settings')).toBeVisible()
  await expect(page.getByText('Unrelated ticket')).toBeHidden()

  // Korean syllables as an input method gives them, one after another without a pause.
  await search.fill('')
  for (const syllable of '로그인 버튼') await page.keyboard.insertText(syllable)
  await expect(search).toHaveValue('로그인 버튼')
  await expect(page.getByText('로그인 버튼 정렬')).toBeVisible()
  await expect(page.getByText('Information architecture of the settings')).toBeHidden()

  // The address holds the text once typing rests: a reload shows the same search.
  await search.blur()
  await page.reload()
  await expect(page.getByRole('searchbox', { name: 'Search title or key' })).toHaveValue('로그인 버튼')
})
