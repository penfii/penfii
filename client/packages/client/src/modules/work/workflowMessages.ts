/** Messages for the Project's Workflow (its States, the Board's columns) and a column's own menu. */
export const workflowKo = {
  'workflow.readOnly': '상태는 프로젝트 관리자가 추가하고 바꿉니다. 여기서는 목록만 볼 수 있습니다.',
  'workflow.delete.transitions': '이 상태에 연결된 전환 {count}개도 함께 삭제됩니다.',
  'workflow.error.forbidden': '프로젝트 관리자만 바꿀 수 있습니다.',
  'workflow.error.inUse': '이 상태에 티켓이 {count}개 있습니다. 먼저 다른 상태로 옮긴 뒤 삭제해 주세요.',
} as const
