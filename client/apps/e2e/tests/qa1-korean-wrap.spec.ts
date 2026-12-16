import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// Korean lines break between words, not inside one: on a 390px phone the chat subtitle ended a line with "…멤버 9" and
// began the next with "명". Checked as the rule that decides it (keep-all) in the headers that wrap on a phone, and as the
// real line breaks of a subtitle that has to wrap.

test('Korean text keeps its words whole in the chat header, the Project header and the ticket panel head', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const channel = await owner.createChannel(workspace, `e2e-ko-wrap-${randomUUID().slice(0, 5)}`)
  const project = await owner.createProject(workspace, `e2e 한국어 줄바꿈 ${randomUUID().slice(0, 4)}`)
  const ticket = await owner.createTicket(project.id, '아주 긴 한국어 제목이 좁은 화면에서 줄을 바꾸어도 낱말은 끊기지 않아야 합니다')
  await logIn(page, accountA.email)
  await page.evaluate(() => localStorage.setItem('penfii.locale', 'ko-KR'))

  const wordBreak = (selector: string) => page.locator(selector).first().evaluate((element) => getComputedStyle(element).wordBreak)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  await expect(page.locator('.context-bar p').first()).toBeVisible()
  expect(await wordBreak('.context-bar p')).toBe('keep-all')

  await page.goto(`/w/${workspace}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()
  expect(await wordBreak('.project-title-name, .page-intro h1')).toBe('keep-all')
  const panel = page.getByRole('complementary', { name: '티켓 상세' })
  await expect(panel).toBeVisible()
  expect(await panel.evaluate((element) => getComputedStyle(element).wordBreak)).toBe('keep-all')

  // The real lines: no line of the wrapped ticket title begins in the middle of a word (the text has no break between
  // two syllables of one word, so every line start is the start of a word).
  const heading = panel.getByRole('heading').first()
  const lines = await heading.evaluate((element) => {
    const text = element.firstChild?.nodeType === Node.TEXT_NODE ? element.firstChild : element.querySelector('*')?.firstChild
    if (!text || text.nodeType !== Node.TEXT_NODE) return null
    const content = text.textContent ?? ''
    const range = document.createRange()
    const starts: number[] = []
    let lastTop = -1
    for (let index = 0; index < content.length; index += 1) {
      range.setStart(text, index)
      range.setEnd(text, index + 1)
      const top = Math.round(range.getBoundingClientRect().top)
      if (top !== lastTop) { starts.push(index); lastTop = top }
    }
    return { content, starts }
  })
  if (lines) for (const start of lines.starts) if (start > 0) expect(lines.content[start - 1], `a line starts mid-word at ${String(start)}: ${lines.content}`).toBe(' ')
})
