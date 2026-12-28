import type { markdownEditorKo } from './messages'

export const markdownEditorEn: Record<keyof typeof markdownEditorKo, string> = {
  'mdEditor.shortLeaveTitle': 'Leave without saving?',
  'mdEditor.shortLeaveBody': 'Your changes are not saved. Discarding them cannot be undone.',
  'mdEditor.shortLeaveKeep': 'Keep editing',
  'mdEditor.shortLeaveDiscard': 'Discard',
  'mdEditor.shortCount': '{count} of {max} characters',
  'mdEditor.shortNear': '{count} of {max} characters · {left} left',
  'mdEditor.shortOver': '{count} of {max} characters · {over} over the limit, so it cannot be saved. Shorten it by {over}.',
  'mdEditor.shortSayNear': 'Near the character limit: {left} left.',
  'mdEditor.shortSayOver': 'Over the character limit by {over}. Shorten the text to save it.',
  'mdEditor.shortSayBack': 'Back within the character limit.',
  'mdEditor.upload.retry': 'Try again',
}
