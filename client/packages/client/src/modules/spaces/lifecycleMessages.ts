/** Messages for archiving, trashing and restoring Projects and channels (PFI-156) and the access guide of a Project the person cannot enter (PFI-124). */
export const lifecycleKo = {
  // Confirmation and settings of a channel
  'life.channel.title': '보관·삭제',
  'life.cancel': '취소',
  // After the command
  'life.done.projectUnarchived': "'{name}' 프로젝트의 보관을 해제했습니다.",
  'life.done.channelUnarchived': '#{name} 채널의 보관을 해제했습니다.',
  // Failures
  'life.failed.unarchive': '보관을 해제하지 못했습니다. 바뀐 것은 없습니다.',
  'life.failed.permission': '관리자 권한이 바뀌어 실행하지 못했습니다.',
  'life.same.archived': '이미 같은 상태입니다. 현재 상태를 보여 드립니다.',
  'life.changed.state': '확인창을 연 뒤 상태가 달라져 실행하지 않았습니다. 바뀐 현재 상태를 보여 드립니다.',
  // Archived screens
  'life.badge.archived': '보관됨',
  'life.banner.project': '보관된 프로젝트입니다. 읽을 수만 있습니다.',
  'life.banner.projectBy': '{date} {name} 님이 보관 · 자동화와 예약이 멈춰 있습니다.',
  'life.banner.projectOn': '{date}에 보관 · 자동화와 예약이 멈춰 있습니다.',
  'life.banner.projectAsk': '다시 쓰려면 프로젝트 관리자에게 보관 해제를 요청하세요.',
  'life.banner.channel': '보관된 채널입니다. 메시지를 쓸 수 없습니다.',
  'life.banner.channelBy': '{date} {name} 님이 보관',
  'life.banner.channelOn': '{date}에 보관',
  'life.banner.channelAsk': '다시 쓰려면 채널 관리자에게 보관 해제를 요청하세요.',
  'life.banner.channelOfProject': '프로젝트가 보관되어 읽을 수만 있습니다.',
  'life.banner.unarchive': '보관 해제',
  'life.refused.project': '프로젝트가 보관되어 저장하지 못했습니다. 보관을 해제하면 다시 저장할 수 있습니다.',
  'life.refused.projectTrashed': '프로젝트가 휴지통에 있어 저장하지 못했습니다. 휴지통에서 복원한 뒤 바꿀 수 있습니다.',
  'life.refused.channel': '채널이 보관되어 저장하지 못했습니다. 보관을 해제하면 다시 저장할 수 있습니다.',
  'life.refused.channelTrashed': '채널이 휴지통에 있어 저장하지 못했습니다. 휴지통에서 복원한 뒤 사용할 수 있습니다.',
  'life.refused.readOnly': '채널이 읽기 전용이라 저장하지 못했습니다.',
  // Settings of an archived Project
  'life.settings.can': '할 수 있음',
  'life.settings.canList': '보관 해제 · 휴지통으로 이동 · 멤버 제외와 역할 낮추기',
  'life.settings.cannot': '할 수 없음',
  'life.settings.cannotList': '멤버 추가와 역할 올리기 · 워크플로 · 자동화 · 티켓 템플릿 · 라벨 · 캘린더 편집',
  'life.settings.archivedNote': '보관된 프로젝트입니다. 바꾸려면 보관을 해제하세요.',
  // Sidebar group
  'life.sidebar.archivedChannels': '보관된 채널',
  // Trash screen
  'life.trash.title': '프로젝트·채널 휴지통',
  // Lists and search
  'life.list.showArchived': '보관된 프로젝트 보기',
  'life.list.trashLink': '휴지통',
  'life.search.includeArchived': '보관된 프로젝트·채널 포함',
  'life.search.archivedProject': '보관된 프로젝트',
  'life.search.archivedChannel': '보관된 채널',
  // Access guide (PFI-124)
  'guide.admins': '작업공간 관리자',
  'guide.role.OWNER': '작업공간 소유자',
  'guide.role.ADMIN': '작업공간 관리자',
  'guide.message': '메시지 보내기',
  'guide.messageTo': '{name}에게 메시지 보내기',
  'guide.opening': '여는 중…',
  'guide.howTo': '참여 요청 방법',
  'guide.loading': '안내를 불러오는 중…',
  'guide.loadError': '안내를 불러오지 못했습니다.',
  'guide.retry': '다시 시도',
  'guide.noContact': '연락할 수 있는 작업공간 관리자가 없습니다. 모든 프로젝트로 돌아가 주세요.',
  'guide.dmFailed': '메시지 창을 열지 못했습니다.',
  'guide.unavailable': '지금은 이 사람에게 메시지를 보낼 수 없습니다.',
  'guide.prefill': "'{project}' 프로젝트 참여 방법을 문의드립니다. ",
  'guide.popoverTitle': '{project} 프로젝트 참여',
  'guide.popoverClose': '닫기',
} as const
