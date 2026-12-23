/**
 * Example values for the preview of an action's text (PFI-106, PFI-118): what a run would write for each variable, never
 * read from a real ticket, so showing the preview cannot reveal anything, run anything or send anything.
 *
 * - The words (a title, people's names, the search lines) are made up and in the screen's language.
 * - The keys are made up too; they take the Ticket prefix of the rule's Project when the rule has exactly one Project the
 *   person may see, and a neutral prefix otherwise (several Projects, none, or one they may not see all look the same).
 * - Each value has the shape a run writes (`views::variables`, `actions::display`): a status, an assignee and the actor are
 *   ids, the address is a path, a count is a number and `search.truncated` is true or false.
 *
 * A name that is not a variable stays as written, unless it has a `|default:"…"`, which a run would write.
 */

/** The prefix of the made-up keys when no single Project can be named. */
export const NEUTRAL_PREFIX = 'ABC'

export type ExampleWords = {
  title: string
  person: string
  actor: string
  list: readonly [string, string, string]
  status: string
  statusBefore: string
}

export type ExampleContext = {
  /** The Ticket prefix of the one Project the examples follow, as its owner wrote it; null for the neutral examples. */
  prefix: string | null
  words: ExampleWords
}

/** Made-up ids in the shape a run writes; plainly not any real record's. */
const exampleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

/**
 * Variables a run fills with an id, and the variable that gives the name where one exists.
 */
export const ID_VARIABLES: Readonly<Record<string, string | null>> = {
  'ticket.status': 'ticket.statusName',
  'ticket.assignee': 'ticket.assigneeName',
  'actor.id': 'actor.name',
  'event.before.status': 'event.before.statusName',
  'event.after.status': 'event.after.statusName',
  'event.before.assignee': null,
  'event.after.assignee': null,
}

export function exampleValues({ prefix, words }: ExampleContext): Record<string, string> {
  const key = (n: number) => `${prefix ?? NEUTRAL_PREFIX}-${String(n)}`
  return {
    'ticket.key': key(123),
    'ticket.title': words.title,
    'ticket.url': `/t/${key(123)}`,
    'ticket.status': exampleId(1),
    'ticket.statusName': words.status,
    'ticket.priority': 'HIGH',
    'ticket.assignee': exampleId(2),
    'ticket.assigneeName': words.person,
    'ticket.dueOn': '2026-12-31',
    'actor.id': exampleId(3),
    'actor.name': words.actor,
    today: '2026-12-14',
    'search.count': '3',
    'search.list': words.list.map((title, index) => `- ${key(101 + index)} ${title}`).join('\n'),
    'search.more': '0',
    'search.truncated': 'false',
    // The ticket before and after the change that started the run, field by field as the ticket's own.
    'event.before.status': exampleId(4),
    'event.after.status': exampleId(1),
    'event.before.statusName': words.statusBefore,
    'event.after.statusName': words.status,
    'event.before.priority': 'LOW',
    'event.after.priority': 'HIGH',
    'event.before.assignee': exampleId(5),
    'event.after.assignee': exampleId(2),
    'event.before.dueOn': '2026-12-24',
    'event.after.dueOn': '2026-12-31',
    'event.before.title': words.title,
    'event.after.title': words.title,
  }
}

const REFERENCE = /\{\{\s*([\w.]+)\s*(?:\|\s*default\s*:\s*"?([^"}]*)"?\s*)?\}\}/g

/** The text with every known `{{variable}}` replaced by its example value. */
export function fillExamples(text: string, context: ExampleContext): string {
  const values = exampleValues(context)
  return text.replace(REFERENCE, (whole, name: string, fallback: string | undefined) => {
    if (name in values) return values[name] ?? whole
    if (name.startsWith('input.')) return 'example'
    return fallback ?? whole
  })
}

/** The id variables the text uses, each once in the order written, with the variable that gives its name. */
export function idVariablesIn(text: string): Array<{ variable: string; name: string | null }> {
  const found: Array<{ variable: string; name: string | null }> = []
  for (const match of text.matchAll(REFERENCE)) {
    const variable = match[1] ?? ''
    if (variable in ID_VARIABLES && !found.some((item) => item.variable === variable)) found.push({ variable, name: ID_VARIABLES[variable] ?? null })
  }
  return found
}
