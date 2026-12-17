import type { consentKo } from './consentMessages'

export const consentEn: Record<keyof typeof consentKo, string> = {
  'consent.steps': 'Connection steps',
  'consent.step.login': 'Sign in',
  'consent.step.review': 'Review access',
  'consent.step.return': 'Back to the app',
  'consent.stepDone': '{step} (done)',
  'consent.loginContextTitle': 'Sign in to continue connecting the app',
  'consent.loginContext': 'After signing in you go straight to reviewing access, and you choose the permissions only then.',
  'consent.loginExpired': 'Your sign-in ended. Sign in again to continue with what you chose.',
  'consent.checking': 'Checking the connection request…',
  'reauth.leaving': 'Leaving…',
}
