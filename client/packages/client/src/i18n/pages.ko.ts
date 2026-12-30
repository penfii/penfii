import { pagesOwnKo } from './pagesOwn.ko'
import { historyPageKo } from '../modules/history/historyMessages.ko'
import { planningPageKo } from '../modules/work/planningPageMessages'
import { planValuesPageKo } from '../modules/work/planValuesPageMessages'
import { layoutPageKo } from '../modules/work/layoutPageMessages'
import { archiveKo } from '../modules/work/archiveMessages'
import { workflowPageKo } from '../modules/work/workflowPageMessages'
import { transitionPageKo } from '../modules/work/transitionPageMessages'
import { workflowEditorPageKo } from '../modules/work/workflowEditorPageMessages'
import { transferPageKo } from '../modules/work/transferPageMessages'
import { templateKo } from '../modules/work/templateMessages'
import { workPageKo } from '../modules/work/pageMessages'
import { adminPageKo } from '../modules/admin/pageMessages'
import { automationPageKo } from '../modules/automation/pageMessages'
import { attentionPageKo } from '../modules/attention/pageMessages'
import { docsPageKo } from '../modules/docs/pageMessages'
import { markdownEditorPageKo } from '../modules/markdown-editor/pageMessages'
import { teamLifecyclePageKo } from '../modules/spaces/teamLifecyclePageMessages'
import { lifecyclePageKo } from '../modules/spaces/lifecyclePageMessages'
import { teamDirectoryPageKo } from '../modules/spaces/teamDirectoryPageMessages'
import { webhookGuideKo } from '../modules/conversations/webhookGuideMessages'
import { chatPageKo } from '../modules/conversations/chatPageMessages'

/** The "pages" catalog part (catalog.ts): every text that only screens after the first one draw. */
export const pagesKo = {
  ...pagesOwnKo,
  ...historyPageKo,
  ...planningPageKo,
  ...planValuesPageKo,
  ...layoutPageKo,
  ...archiveKo,
  ...workflowPageKo,
  ...transitionPageKo,
  ...workflowEditorPageKo,
  ...transferPageKo,
  ...templateKo,
  ...workPageKo,
  ...adminPageKo,
  ...automationPageKo,
  ...attentionPageKo,
  ...docsPageKo,
  ...markdownEditorPageKo,
  ...teamLifecyclePageKo,
  ...lifecyclePageKo,
  ...teamDirectoryPageKo,
  ...webhookGuideKo,
  ...chatPageKo,
}
