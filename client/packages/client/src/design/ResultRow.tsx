import type { ReactNode } from 'react'
import { AlertIcon, CheckIcon, InfoIcon } from './icons'
import './resultRow.css'

const MARKS = { done: <CheckIcon />, kept: <InfoIcon />, failed: <AlertIcon /> }

/** One person's (or item's) own result after a change of several: what happened, and what can still be done. */
export function ResultRow({ tone, name, children, action }: { tone: keyof typeof MARKS; name: string; children: ReactNode; action?: ReactNode }) {
  return (
    <li className="result-row">
      <span className={`result-mark result-${tone}`}>{MARKS[tone]}</span>
      <span className="result-text">
        <strong>{name}</strong>
        {children}
      </span>
      {action}
    </li>
  )
}
