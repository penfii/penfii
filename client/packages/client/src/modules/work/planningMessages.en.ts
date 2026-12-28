import type { planningKo } from './planningMessages'

export const planningEn: Record<keyof typeof planningKo, string> = {
  'work.move.sprintClosed': 'A finished or canceled Sprint cannot take work.',
  'work.move.after': 'Moved {key}.',
  'work.sprint.error': 'Could not change the Sprint. Try again.',
  'work.milestone.error': 'Could not change Milestones. Try again.',

  'planning.open': 'Planning',
  'planning.title': 'Sprints and Milestones',
  'planning.loadError': 'Could not load planning.',
}
