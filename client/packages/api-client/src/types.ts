import type { WorkflowDefinition, WorkflowDraftBody, WorkflowDraftTransition, WorkflowIssue, WorkflowMode, WorkflowRule, WorkflowTransition, WorkflowValidation, WorkflowWarning } from '@penfii/contracts'

export type InvitationPreview = { email: string; workspaceName: string; role: string; accountExists: boolean }

export type AuthProvider = { key: string; displayName: string; kind: string }

export type LinkedIdentity = {
  provider: string
  displayName: string
  email: string | null
  linkedAt: string
  lastLoginAt: string | null
}

export type IdentitiesView = { items: LinkedIdentity[]; hasPassword: boolean; providers: AuthProvider[] }

export type SessionInfo = {
  id: string
  current: boolean
  authMethod: string | null
  deviceLabel: string | null
  createdAt: string
  lastSeenAt: string | null
  lastReauthAt: string | null
  expiresAt: string
  /** A long session ("keep me signed in"): `expiresAt` is then the earlier of its inactivity end and `absoluteExpiresAt`. */
  longLived?: boolean
  absoluteExpiresAt?: string | null
}

/** Whether the instance offers "keep me signed in", and for how long a long session lasts. */
export type LongSessionPolicy = { enabled: boolean; maxAgeSeconds: number; idleSeconds: number }

export type AuthOptions = { providers: AuthProvider[]; longSession: LongSessionPolicy }

export type MfaStatus = { enabled: boolean; enabledAt: string | null; recoveryCodesRemaining: number; setupPending: boolean }

export type MfaSetup = { secret: string; otpauthUri: string }

export type SessionsView = { items: SessionInfo[]; reauthMethods: string[]; reauthWindowSeconds: number }

export type ConsentView = {
  id: string
  clientName: string
  clientId: string
  clientKind: 'cimd' | 'dcr' | 'preregistered'
  clientHost: string | null
  redirectHost: string
  loopback: boolean
  scopes: { scope: string; highRisk: boolean; change: boolean }[]
  replacesExisting: boolean
  expiresAt: string
}

export type OAuthGrant = { id: string; clientName: string; clientId: string; scopes: string[]; createdAt: string; lastUsedAt: string | null }

export type McpPolicyInput = { mcpEnabled: boolean; allowWrite: boolean; allowDestructive: boolean; allowAdministrative: boolean }

/** `version` is 0 while nothing is stored; a save that names another version than the stored one is a 409 `version_conflict`. */
export type McpPolicy = McpPolicyInput & { workspaceId: string; isDefault: boolean; updatedAt: string | null; version: number }

/** Where a status change goes when several transitions lead to the target, and what it asks for (PFI-064). */
export type TransitionExtra = {
  transitionId?: string
  inputs?: Record<string, unknown>
  reason?: string
  comment?: string
}

export type { WorkflowDefinition, WorkflowDraftBody, WorkflowDraftTransition, WorkflowIssue, WorkflowMode, WorkflowRule, WorkflowTransition, WorkflowValidation, WorkflowWarning }

/** What a ticket template saves (PFI-150): the values a new Ticket starts with. */
export type TicketTemplateBody = {
  name: string
  summary?: string
  title?: string
  descriptionMd?: string
  typeId?: string | null
  priority?: string | null
  assigneeId?: string | null
  labelIds?: string[]
  estimate?: string | null
  isDefault?: boolean
}

/**
 * Who learns of the writes this page sends. With an observer, every write (any method but GET) carries a random mark,
 * `X-Penfii-Write-Id`; the server puts it on the realtime frames of the change the write caused that it sends to this
 * session, so the page can tell its own echo (data/ownWrites.ts). `sent` is called as the request leaves, `settled` once it was answered or
 * failed, before the caller's `await` resumes. `answered` is false when the server may still carry the write out although nothing came back (network
 * error, abort, timeout, 5xx).
 */
export type WriteObserver = { sent(writeId: string): void; settled(writeId: string, answered: boolean): void }
