import { useQuery } from '@tanstack/react-query'
import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { Avatar } from '../../design/ui'
import { queries } from '../../data/queries'

/*
 * Who has a profile photo, and which version of it (PFI-272). Messages, tickets and comments name a person by id only;
 * the Workspace's people list says the rest. It is read once, by `FacesProvider`, for every face of the page: a row
 * subscribes to no query of its own.
 */
type Face = { revision: number | undefined }

const Faces = createContext<ReadonlyMap<string, Face> | null>(null)

export function FacesProvider({ workspaceId, children }: { workspaceId: string; children: ReactNode }) {
  const people = useQuery({ ...queries.people(workspaceId), enabled: workspaceId.length > 0 })
  const faces = useMemo(
    () => new Map((people.data ?? [])
      .filter((person) => person.state === 'ACTIVE' && person.hasAvatar)
      // A server of an earlier version names no revision: the photo is then asked for without one.
      .map((person) => [person.userId, { revision: person.avatarRevision }])),
    [people.data],
  )
  return <Faces.Provider value={faces}>{children}</Faces.Provider>
}

/** The avatar of a person named by id: their photo when the list says they have one, their letters otherwise. */
export function PersonAvatar({ userId, name, initial, asIcon }: { userId: string | null | undefined; name: string; initial?: boolean; asIcon?: boolean }) {
  const face = useContext(Faces)?.get(userId ?? '')
  return <Avatar name={name} userId={userId ?? undefined} hasAvatar={face !== undefined} revision={face?.revision} initial={initial} asIcon={asIcon} />
}
