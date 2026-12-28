/** Things a screen keeps in memory for one signed-in person (never stored). They go when that session ends. */
const forgetters = new Set<() => void>()

export function onSessionMemoryCleared(forget: () => void): void {
  forgetters.add(forget)
}

export function clearSessionMemory(): void {
  forgetters.forEach((forget) => forget())
}
