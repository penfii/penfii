import { pagesOwnEn } from './pagesOwn.en'
import { historyPageEn } from '../modules/history/historyMessages.en'
import { planningPageEn } from '../modules/work/planningPageMessages.en'
import { planValuesPageEn } from '../modules/work/planValuesPageMessages.en'
import { layoutPageEn } from '../modules/work/layoutPageMessages.en'
import { archiveEn } from '../modules/work/archiveMessages.en'
import { workflowPageEn } from '../modules/work/workflowPageMessages.en'
import { transitionPageEn } from '../modules/work/transitionPageMessages.en'
import { workflowEditorPageEn } from '../modules/work/workflowEditorPageMessages.en'
import { transferPageEn } from '../modules/work/transferPageMessages.en'
import { templateEn } from '../modules/work/templateMessages.en'
import { workPageEn } from '../modules/work/pageMessages.en'
import { adminPageEn } from '../modules/admin/pageMessages.en'
import { automationPageEn } from '../modules/automation/pageMessages.en'
import { attentionPageEn } from '../modules/attention/pageMessages.en'
import { docsPageEn } from '../modules/docs/pageMessages.en'
import { markdownEditorPageEn } from '../modules/markdown-editor/pageMessages.en'
import { teamLifecyclePageEn } from '../modules/spaces/teamLifecyclePageMessages.en'
import { lifecyclePageEn } from '../modules/spaces/lifecyclePageMessages.en'
import { teamDirectoryPageEn } from '../modules/spaces/teamDirectoryPageMessages.en'
import { webhookGuideEn } from '../modules/conversations/webhookGuideMessages.en'
import { chatPageEn } from '../modules/conversations/chatPageMessages.en'
import type { pagesKo } from './pages.ko'

export const pagesEn: Record<keyof typeof pagesKo, string> = {
  ...pagesOwnEn,
  ...historyPageEn,
  ...planningPageEn,
  ...planValuesPageEn,
  ...layoutPageEn,
  ...archiveEn,
  ...workflowPageEn,
  ...transitionPageEn,
  ...workflowEditorPageEn,
  ...transferPageEn,
  ...templateEn,
  ...workPageEn,
  ...adminPageEn,
  ...automationPageEn,
  ...attentionPageEn,
  ...docsPageEn,
  ...markdownEditorPageEn,
  ...teamLifecyclePageEn,
  ...lifecyclePageEn,
  ...teamDirectoryPageEn,
  ...webhookGuideEn,
  ...chatPageEn,
}
