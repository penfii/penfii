import type { QueryClient } from '@tanstack/react-query'

const pending = new WeakMap<QueryClient, Map<string, Set<Promise<unknown>>>>()

/** A Space notice can reach the browser before the restore response. Hold reads newly enabled by that notice. */
export async function runProjectRestore<T>(client: QueryClient, projectId: string, restore: () => Promise<T>): Promise<T> {
  const projects = pending.get(client) ?? new Map<string, Set<Promise<unknown>>>()
  pending.set(client, projects)
  const requests = projects.get(projectId) ?? new Set<Promise<unknown>>()
  projects.set(projectId, requests)
  const request = Promise.resolve().then(restore)
  requests.add(request)
  try {
    return await request
  } finally {
    requests.delete(request)
    if (requests.size === 0) projects.delete(projectId)
  }
}

export async function waitForProjectRestore(client: QueryClient, projectId: string, signal: AbortSignal): Promise<void> {
  const projects = pending.get(client)
  let requests = projects?.get(projectId)
  while (requests?.size) {
    await Promise.allSettled(requests)
    signal.throwIfAborted()
    requests = projects?.get(projectId)
  }
}
