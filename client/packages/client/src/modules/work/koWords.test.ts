import { describe, expect, it } from 'vitest'
import { layoutKo } from './layoutMessages'
import { workKo } from './messages'
import { planningKo } from './planningMessages'
import { reportKo } from './reportMessages'
import { timelineKo } from './timelineMessages'

/** M44: one Korean word per concept. 티켓 is the general word; 에픽/작업/하위 작업 are levels; 스프린트, 마일스톤, 속도. */
describe('Korean words for work (PR-11, M44)', () => {
  const texts = Object.values({ ...workKo, ...planningKo, ...layoutKo, ...reportKo, ...timelineKo })

  it('uses no English planning names in Korean strings', () => {
    expect(texts.filter((text) => /Sprint|Milestone|Velocity|\bTask\b|Subtask/.test(text))).toEqual([])
  })

  it('names the general thing 티켓 and keeps 작업 for the level', () => {
    expect(workKo['work.createTicket']).toBe('티켓 만들기')
    expect(workKo['work.addTicket']).toBe('티켓 추가')
    expect(workKo['work.prefix.label']).toBe('티켓 키 접두사')
    expect(workKo['work.kind.TASK']).toBe('작업')
    expect(workKo['work.children.add.EPIC']).toBe('작업 추가')
    expect(planningKo['planning.tab.sprints']).toBe('스프린트')
  })
})
