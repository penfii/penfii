/**
 * The server's limits on the short text inputs (PFI-139), each as the server checks it: the text is trimmed, then every
 * Unicode scalar counts as one (`markdown-editor/shortCount.ts`). One place, so a limit is changed with the rule it follows.
 */
/** A Ticket's title (`work/tickets.rs`). */
export const TICKET_TITLE_MAX = 300
/** A Project's Ticket prefix (`ticket_key.rs`): 2 to 10 letters or digits. */
export const TICKET_PREFIX_MAX = 10
/** Job title, status text and status emoji of the profile (`optional_text` in `identity`). */
export const JOB_TITLE_MAX = 80
export const STATUS_TEXT_MAX = 80
export const STATUS_EMOJI_MAX = 16
/** A Doc template's name (`docs`). */
export const TEMPLATE_NAME_MAX = 100
/** A Sprint, Milestone or workflow state name (`planning::short_name`), a Project holiday and a workflow transition. */
export const SHORT_NAME_MAX = 80
/** The reason of a waived or restored dependency (`planning/dependencies.rs`). */
export const DEPENDENCY_REASON_MAX = 300
/** An automation rule's name and description (`automation/rules.rs`). */
export const RULE_NAME_MAX = 120
export const RULE_DESCRIPTION_MAX = 2000
/** A saved view's name and a Saved folder's name. */
export const VIEW_NAME_MAX = 60
export const FOLDER_NAME_MAX = 60
/** The title of a pinned link (`personal.rs`). */
export const PIN_TITLE_MAX = 120
/** A label's name (`work/board.rs`). */
export const LABEL_NAME_MAX = 50
/** A Doc's title (`docs`). */
export const DOC_TITLE_MAX = 200
