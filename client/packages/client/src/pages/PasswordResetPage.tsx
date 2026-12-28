import { ConfirmEmailForm } from '../modules/identity/ConfirmEmail'
import { ForgotPasswordForm, ResetPasswordForm } from '../modules/identity/PasswordReset'
import { GateFrame } from './GateFrame'

/** `/forgot-password`: asks for the reset mail. */
export function ForgotPasswordPage() {
  return <GateFrame><ForgotPasswordForm /></GateFrame>
}

/** `/reset-password#<token>`: the page the mailed link opens. */
export function ResetPasswordPage() {
  return <GateFrame><ResetPasswordForm /></GateFrame>
}

/** `/confirm-email#<token>`: the page the link to a new e-mail address opens. */
export function ConfirmEmailPage() {
  return <GateFrame><ConfirmEmailForm /></GateFrame>
}
