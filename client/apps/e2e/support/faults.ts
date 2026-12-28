import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { expect } from './test'

/** What run.sh does to its own stack for a spec (E2E_FAULTS=1); nothing else can be asked for. */
export type Fault = 'stop-storage' | 'start-storage' | 'stop-core' | 'start-core' | 'doctor'

let asked = 0

/** Asks run.sh and waits for its answer: the exit status and output of the Compose command. */
export async function fault(action: Fault): Promise<{ status: number; output: string }> {
  const ask = `${process.env.E2E_FAULTS_DIR}/${process.pid}-${++asked}`
  writeFileSync(`${ask}.tmp`, action)
  renameSync(`${ask}.tmp`, `${ask}.ask`)
  await expect.poll(() => existsSync(`${ask}.done`), { message: action, timeout: 120_000 }).toBe(true)
  return { status: Number(readFileSync(`${ask}.done`, 'utf8')), output: readFileSync(`${ask}.out`, 'utf8') }
}
