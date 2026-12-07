/**
 * Test accounts. `seed.sh` creates them; nothing here is a real person's data or a secret. Override with
 * E2E_EMAIL_A / E2E_EMAIL_B and E2E_PASSWORD_A / E2E_PASSWORD_B to use accounts you made yourself.
 * E2E_PASSWORD remains a fallback for both accounts and single-account runs.
 */
export const accountA = { email: process.env.E2E_EMAIL_A ?? 'e2e-a@example.test', name: process.env.E2E_NAME_A ?? 'E2E Alpha' }
export const accountB = { email: process.env.E2E_EMAIL_B ?? 'e2e-b@example.test', name: process.env.E2E_NAME_B ?? 'E2E Bravo' }

// An empty value is an unset one: `run.sh` hands the variables on empty when the person set none, and `seed.sh` (`:-`) then
// seeds the default password, so the specs must use that default as well and not log in with an empty password.
const defaultPassword = process.env.E2E_PASSWORD || 'E2E-Pass-2026-local-only'
const passwordA = process.env.E2E_PASSWORD_A || defaultPassword
const passwordB = process.env.E2E_PASSWORD_B || defaultPassword

export function passwordFor(email: string): string {
  if (email === accountB.email) return passwordB
  if (email === accountA.email) return passwordA
  if (email === (process.env.E2E_EMAIL_MFA ?? 'e2e-mfa@example.test') || email === (process.env.E2E_EMAIL_REJOIN ?? 'e2e-mfa@example.test')) return process.env.E2E_PASSWORD_MFA || defaultPassword
  if (email === (process.env.E2E_EMAIL_PASSWORD ?? 'e2e-pwd@example.test')) return process.env.E2E_PASSWORD_PASSWORD || defaultPassword
  return passwordA
}
