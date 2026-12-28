export type * from './types'
export { ApiError, newIdempotencyKey, api, isApiError, isNotFound, isUnauthorized, isVersionConflict, isDbUnavailable, LOGOUT_WAIT_MS, setWriteObserver, withSignal, getAuthEpoch, endSession, setUnauthorizedHandler, setRefusalHandler, setWriteBlocker, assertWritable, BACKGROUND_AFTER_MS, noteUserInput, watchUserInput } from './transport'
import { accountApi } from './resources/account'
import { workspaceApi } from './resources/workspace'
import { ticketsApi } from './resources/tickets'
import { spacesApi } from './resources/spaces'
import { automationApi } from './resources/automation'
import { workflowApi } from './resources/workflow'
import { planningApi } from './resources/planning'
import { personalApi } from './resources/personal'
import { docsApi } from './resources/docs'
import { conversationsApi } from './resources/conversations'

export function createPenfiiClient() {
  return { ...accountApi, ...workspaceApi, ...ticketsApi, ...spacesApi, ...automationApi, ...workflowApi, ...planningApi, ...personalApi, ...docsApi, ...conversationsApi }
}

export type PenfiiClient = ReturnType<typeof createPenfiiClient>
