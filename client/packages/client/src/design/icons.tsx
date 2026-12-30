import type { ReactNode } from 'react'

/** Stroke icons for controls that must not depend on an emoji font; decorative, so the control carries the name. */
function Icon({ children, size = 16 }: { children: ReactNode; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  )
}

export const InfoIcon = () => <Icon><circle cx="12" cy="12" r="8.5" /><path d="M12 11v5M12 8h.01" /></Icon>
export const PersonIcon = () => <Icon><circle cx="12" cy="8" r="3.5" /><path d="M5 20a7 7 0 0 1 14 0" /></Icon>
export const HashIcon = () => <Icon><path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16" /></Icon>
export const TaskIcon = () => <Icon><path d="M5 4h14v16H5zM9 12l2 2 4-5" /></Icon>
export const PaperclipIcon = () => <Icon><path d="m20 11-8.5 8.5a5 5 0 0 1-7-7L13 4a3.5 3.5 0 0 1 5 5l-8.6 8.6a2 2 0 0 1-3-3L14 7" /></Icon>
export const DownloadIcon = () => <Icon><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14" /></Icon>
export const PlugIcon = () => <Icon><path d="M9 3v5m6-5v5M6 8h12v3a6 6 0 0 1-12 0zm6 9v4" /></Icon>
export const CloseIcon = () => <Icon><path d="m6 6 12 12M18 6 6 18" /></Icon>
export const TrashIcon = () => <Icon><path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3" /></Icon>
export const MoreIcon = () => <Icon><circle cx="5" cy="12" r="1.2" fill="currentColor" /><circle cx="12" cy="12" r="1.2" fill="currentColor" /><circle cx="19" cy="12" r="1.2" fill="currentColor" /></Icon>
export const ChevronLeftIcon = () => <Icon><path d="m15 5-7 7 7 7" /></Icon>
export const ChevronRightIcon = () => <Icon><path d="m9 5 7 7-7 7" /></Icon>
/** The settings cog: the outline of the rail's Settings icon (`shell/icons.tsx`), never the sun-like rays of a theme switch. */
export const GearIcon = () => <Icon><path d="m20.2 12-2.1-.6a6.8 6.8 0 0 0-.8-1.9l1.2-1.8-1.6-1.6-1.8 1.2a6.8 6.8 0 0 0-1.9-.8L12.6 4h-1.2l-.6 2.1a6.8 6.8 0 0 0-1.9.8L7.1 5.7 5.5 7.3l1.2 1.8c-.3.6-.6 1.2-.8 1.9L3.8 11.6v1.6l2.1.6c.2.7.5 1.3.8 1.9l-1.2 1.8 1.6 1.6 1.8-1.2c.6.3 1.2.6 1.9.8l.6 2.1h1.2l.6-2.1c.7-.2 1.3-.5 1.9-.8l1.8 1.2 1.6-1.6-1.2-1.8c.3-.6.6-1.2.8-1.9l2.1-.6z" /><circle cx="12" cy="12" r="3" /></Icon>
export const FileIcon = () => <Icon size={22}><path d="M7 3h7l5 5v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zM14 3v5h5" /></Icon>
export const EyeIcon = () => <Icon><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z" /><circle cx="12" cy="12" r="2.5" /></Icon>
export const PinIcon = () => <Icon><path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7" /></Icon>
export const BookmarkIcon = () => <Icon><path d="M6 4h12v16l-6-4-6 4z" /></Icon>
/** The thread: a bubble with a second one behind it, so it is not taken for the single bubble of a chat (PFI-159). */
export const ThreadIcon = () => <Icon><path d="M8 4h11a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1h-2" /><path d="M4 8h9a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H9l-4 3v-3H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" /></Icon>
/** The reaction control: a face and a plus. */
export const ReactionAddIcon = () => <Icon><path d="M20 12.5A8.5 8.5 0 1 1 11.5 4" /><path d="M8.5 14a4 4 0 0 0 6 0M9 10h.01M14 10h.01M18 3v5m-2.5-2.5h5" /></Icon>
export const LinkIcon = () => <Icon><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></Icon>
export const CopyIcon = () => <Icon><path d="M9 9h10v11H9zM5 15V4h10" /></Icon>
export const PlusIcon = () => <Icon><path d="M12 5v14M5 12h14" /></Icon>
export const UnreadIcon = () => <Icon><path d="M4 6h16v12H4zM4 7l8 6 8-6" /></Icon>
export const PencilIcon = () => <Icon><path d="m4 20 1-4L16 5l3 3L8 19zM14 7l3 3" /></Icon>
export const HistoryIcon = () => <Icon><path d="M4 12a8 8 0 1 0 2.5-5.8M4 5v4h4M12 8v4l3 2" /></Icon>
/** A star; `filled` when the thing is in Favorites, outlined when it is not. */
export const StarIcon = ({ filled = false }: { filled?: boolean }) => <Icon><path d="m12 4 2.4 5 5.6.7-4.1 3.8 1.1 5.5-5-2.8-5 2.8 1.1-5.5L4 9.7 9.6 9z" fill={filled ? 'currentColor' : 'none'} /></Icon>

export const PlayIcon = () => <Icon><path d="M8 5.5v13l11-6.5z" /></Icon>
export const ExpandIcon = () => <Icon><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" /></Icon>

export const CheckIcon = () => <Icon size={18}><path d="m5 12.5 4.5 4.5L19 7.5" /></Icon>
export const AlertIcon = () => <Icon size={18}><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V13M12 16.2v.01" /></Icon>
export const DotIcon = () => <Icon size={18}><circle cx="12" cy="12" r="4.5" fill="currentColor" /></Icon>
export const ClockIcon = () => <Icon size={18}><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></Icon>
export const SunriseIcon = () => <Icon size={18}><path d="M4 18h16M7 18a5 5 0 0 1 10 0M12 6v3M5.6 9.6l1.7 1.7M18.4 9.6l-1.7 1.7" /></Icon>
export const ArchiveIcon = () => <Icon size={18}><path d="M4 5h16v4H4zM5.5 9v9.5a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V9M10 13h4" /></Icon>
export const UndoIcon = () => <Icon size={18}><path d="M9 7 4.5 11.5 9 16M5 11.5h9a5 5 0 0 1 5 5V18" /></Icon>
