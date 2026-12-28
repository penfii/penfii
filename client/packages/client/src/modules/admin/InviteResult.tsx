import { mailReasonKey } from './mailReason'
import { useState } from 'react'
import type { InvitationCreated, InvitationLinkProblem } from '@penfii/contracts'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { useClipboardCopy } from '../../ui/clipboard'
import type { MessageKey } from '../../i18n/messages'
import { formatDate } from '../../format'

/** The text for each reason the server gives for no link; one that arrives without a reason gets the neutral one (use "New link"). */
const NO_LINK_TEXT: Record<InvitationLinkProblem, MessageKey> = {
  public_url_not_set: 'admin.invite.noLink.public_url_not_set',
  public_url_invalid: 'admin.invite.noLink.public_url_invalid',
  public_url_loopback: 'admin.invite.noLink.public_url_loopback',
  public_url_insecure_http: 'admin.invite.noLink.public_url_insecure_http',
  link_not_recoverable: 'admin.invite.noLink.link_not_recoverable',
}

/**
 * What came of creating or re-issuing an invitation: who was invited, the link to copy, and what
 * happened to the e-mail. The link is the invitation; the e-mail is only one way of delivering it, so a
 * failed or missing e-mail never hides the link. The link comes from the server, made from the service
 * address the operator set up: it does not depend on the address this page was opened at. When the server
 * cannot make one, the page says what the operator has to set up.
 */
export function InviteResult({ invitation }: { invitation: InvitationCreated }) {
  const { t, locale } = useI18n()
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null)
  const clipboard = useClipboardCopy()
  const link = invitation.inviteLink
  const expires = invitation.expiresAt ? new Date(invitation.expiresAt) : null

  async function copy() {
    if (!link) return
    setCopied((await clipboard.copy(link)) ? 'ok' : 'failed')
  }

  return (
    <div className="invite-result stack" role="status">
      <p>{t(invitation.reissued ? 'admin.invite.reissued' : 'admin.invite.created')}</p>
      <p className="hint">
        {t('admin.invite.target', { email: invitation.email, role: t(`admin.role.${invitation.role as 'OWNER' | 'ADMIN' | 'MEMBER'}`) })}
        {expires && !Number.isNaN(expires.getTime())
          ? ` ${t('admin.invite.expires', { date: formatDate(locale, { dateStyle: 'short', timeStyle: 'medium' }, expires) })}`
          : ''}
      </p>
      {/* Without a link there is nothing to hand over: the reason below says what to set up. */}
      {link && invitation.emailStatus ? (
        <p className={invitation.emailStatus === 'FAILED' ? 'form-error' : invitation.emailStatus === 'PENDING' ? 'hint mail-pending' : 'hint'}>
          {invitation.emailStatus === 'FAILED'
            ? t('admin.invite.mail.FAILED', { reason: t(mailReasonKey(invitation.emailError)) })
            : t(`admin.invite.mail.${invitation.emailStatus as 'SENT' | 'PENDING' | 'NOT_CONFIGURED'}`, { email: invitation.email })}
        </p>
      ) : null}
      {!link && invitation.emailStatus === 'SENT' ? <p className="hint">{t('admin.invite.mail.SENT', { email: invitation.email })}</p> : null}
      {link ? (
        <div className="invite-link">
          <input readOnly aria-label={t('admin.invite.link')} value={link} onFocus={(event) => event.currentTarget.select()} />
          <Button type="button" variant="secondary" onClick={() => void copy()}>{t('admin.invite.copy')}</Button>
        </div>
      ) : (
        <p className="form-error" role="alert">
          {t(NO_LINK_TEXT[invitation.linkProblem ?? 'link_not_recoverable'])}
        </p>
      )}
      {copied === 'ok' ? <p className="hint">{t('admin.invite.copied')}</p> : null}
      {copied === 'failed' ? <p className="form-error">{t('admin.invite.copyFailed')}</p> : null}
      {clipboard.fallback}
    </div>
  )
}
