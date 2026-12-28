import { useQuery } from '@tanstack/react-query'
import { queries } from '../../data/queries'

export function useSession() {
  return useQuery(queries.me())
}
