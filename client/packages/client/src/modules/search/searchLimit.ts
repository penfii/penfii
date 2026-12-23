import type { SearchTab } from '@penfii/contracts'

/**
 * The longest query the API takes, in characters. The index takes 512; a search that also looks for people goes through the
 * directory first, which takes 200.
 */
export const queryLimit = (tab: SearchTab) => (tab === 'all' || tab === 'person' ? 200 : 512)
