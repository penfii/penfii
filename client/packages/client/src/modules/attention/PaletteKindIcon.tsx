import { BookmarkIcon, FileIcon, PaperclipIcon, PersonIcon, TaskIcon, ThreadIcon, HashIcon } from '../../design/icons'

const ICONS: Record<string, () => ReturnType<typeof FileIcon>> = {
  doc: FileIcon, ticket: TaskIcon, message: ThreadIcon, person: PersonIcon, file: PaperclipIcon, space: HashIcon, view: BookmarkIcon,
}

/** The mark before a search hit; the words beside it name the kind. */
export function PaletteKindIcon({ kind }: { kind: string }) {
  const Icon = ICONS[kind] ?? FileIcon
  return <Icon />
}
