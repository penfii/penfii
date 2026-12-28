import type { teamDirectoryKo } from './teamDirectoryMessages'

export const teamDirectoryEn: Record<keyof typeof teamDirectoryKo, string> = {
  'teamPage.search': 'Search name or email',
  'teamPage.noMatch': 'No member matches.',
  'teamPage.col.other': 'Other teams',
  'teamPage.col.workspaceRole': 'Workspace role',
  'teamPage.col.teamRole': 'Team role',
  'teamPage.none': '-',
  'teamPage.addMembers': 'Add members (people on no team first)',
  'picker.unaffiliated': 'No team',
  'members.col.state': 'State',
  'team.descriptionPlaceholder': 'One line on what this team does',
  'team.addMe': 'Add me',
  'team.addMe.hint': 'The person creating the team is not added automatically.',
}
