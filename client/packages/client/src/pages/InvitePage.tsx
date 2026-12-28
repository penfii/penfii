import { useParams } from 'react-router'
import { InviteForm, InviteJoined } from '../modules/identity'
import { NotFoundState } from '../ui/NotFoundState'
import { GateFrame } from './GateFrame'

/** `/invite/joined` is where a provider sign-in lands after accepting; `/invite/:token` is the invitation link. */
export function InvitePage() {
  const { token } = useParams()
  return (
    <GateFrame>
      {token === 'joined' ? <InviteJoined /> : token ? <InviteForm token={token} /> : <NotFoundState />}
    </GateFrame>
  )
}
