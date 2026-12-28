import { planValuesKo } from './planValuesMessages'
import { planningKo } from './planningMessages'
import { layoutKo } from './layoutMessages'
import { workflowKo } from './workflowMessages'
import { transitionKo } from './transitionMessages'
import { workflowEditorKo } from './workflowEditorMessages'
import { transferKo } from './transferMessages'

export const workKo = {
  ...planningKo,
  ...planValuesKo,
  ...layoutKo,
  ...workflowKo,
  ...transitionKo,
  ...workflowEditorKo,
  ...transferKo,
  'work.board.hideSubtasks': '하위 작업 숨기기',
  'work.board.moveHint': '카드를 선택하고 Alt+←/→ 로 상태를 옮길 수 있습니다.',

  'work.create.title': '티켓 만들기',
  'work.create.pickProject': '티켓을 만들 프로젝트를 고르세요',
  'work.create.pickProjectNone': '티켓을 만들 수 있는 프로젝트가 없습니다.',
  'work.create.pickProjectNext': '계속',
  'work.create.pickProjectViewOnly': '볼 수만 있는 프로젝트입니다: 티켓을 만들려면 프로젝트에서 편집자 역할이 필요합니다.',
  'work.create.viewOnlyProject': '{name} (보기 전용)',
  'work.create.announced': '이 대화에서 티켓이 생성되었습니다.',
  'work.create.announcementFailed': '티켓을 만들었습니다. 스레드에 안내를 보내지 못했습니다.',
  'work.create.retryAnnouncement': '안내 다시 보내기',
  'work.create.announcementSent': '스레드에 안내를 보냈습니다.',
  'work.create.announceFailed': '티켓은 만들어졌지만 대화에 알리지 못했습니다.',
  'work.create.resize': '티켓 만들기 패널 너비 조절',
  'work.create.created': '{key} 티켓을 만들었습니다',
  'work.create.noThreadNotice': '{key} 티켓을 만들었습니다. 이 채널의 멤버가 아니어서 스레드에는 알리지 않았습니다. 채널에 참여하면 알릴 수 있습니다.',
  'work.create.open': '열기',
  'work.create.openWork': '티켓 열기',
  'work.prefix.label': '티켓 키 접두사',
  'work.prefix.help': '프로젝트 이름에서 제안합니다. 만든 뒤에는 바꿀 수 없습니다.',
  'work.prefix.ok': '사용할 수 있습니다.',
  'work.prefix.taken': '이미 다른 프로젝트에서 사용 중입니다. 대소문자는 구분하지 않습니다.',
  'work.prefix.invalid': '2~10자의 영문·숫자만, 영문으로 시작해야 합니다.',
  'work.prefix.manual': '이름에서 제안할 수 없습니다. 영문으로 시작하는 2~10자의 영문·숫자를 입력해 주세요(예: MSG).',
  'work.prefix.preview': '첫 티켓 키: {key}',
  'work.panel.close': '닫기',
  'work.panel.loading': '티켓을 불러오는 중',
  'work.panel.saving': '저장 중',
  'work.due.none': '기한 없음',
  'work.labels.none': '라벨 없음',
  'work.labels.edit': '라벨 선택',
  'work.description.placeholder': '설명을 추가하세요',
  'work.children.placeholder.EPIC': '이 에픽에 속한 작업',
  'work.children.placeholder.TASK': '이 작업의 하위 작업',
  'work.children.createError': '만들지 못했습니다. 입력한 제목은 그대로 남아 있습니다.',
  'work.wip.settings': '{name} 열 설정',
} as const
