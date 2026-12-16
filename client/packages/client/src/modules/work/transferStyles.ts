import type { CSSProperties } from 'react'

/** A checkbox or radio with its words beside it (the global input style would stack them). */
export const checkRow: CSSProperties = { display: 'flex', alignItems: 'center', gap: 'var(--space-2)' }
export const checkInput: CSSProperties = { width: 'auto', flex: 'none' }
