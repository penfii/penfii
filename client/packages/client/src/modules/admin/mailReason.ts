import type { MessageKey } from '../../i18n/messages'

/** Why an invitation mail failed: the server sends one of these fixed English phrases, and no code. */
const REASONS: Record<string, MessageKey> = {
  'no usable service address for the link': 'admin.invite.mailReason.noAddress',
  'invalid recipient address': 'admin.invite.mailReason.recipient',
  'message could not be built': 'admin.invite.mailReason.message',
  'the message could not be prepared': 'admin.invite.mailReason.message',
  'the SMTP server did not answer in time': 'admin.invite.mailReason.timeout',
  'TLS to the SMTP server failed': 'admin.invite.mailReason.tls',
  'the SMTP server refused the message': 'admin.invite.mailReason.refused',
  'the SMTP server could not take the message now': 'admin.invite.mailReason.later',
  'the SMTP server could not be reached': 'admin.invite.mailReason.unreachable',
  'the delivery result was not recorded': 'admin.invite.mailReason.notRecorded',
}

export const mailReasonKey = (error: string | null | undefined): MessageKey => REASONS[error ?? ''] ?? 'admin.invite.mailReason.other'
