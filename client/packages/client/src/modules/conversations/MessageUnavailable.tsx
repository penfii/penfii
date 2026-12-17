import { Link } from 'react-router'
import { EmptyState } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'

// Its own file: the shell shows it when the Workspace itself cannot be opened, before any page has loaded.
/**
 * A link to one message that cannot be opened (PFI-158, 05-04): the conversation is closed to the person, gone, in a Workspace
 * they are not in, or the address is wrong. All of them read the same, with no reason and one way on.
 */
export function MessageUnavailable({ chatHref }: { chatHref: string }) {
  const { t } = useI18n()
  return (
    <div className="page-scroll" data-state="message-unavailable">
      <EmptyState title={t('message.unavailable.title')} body={t('message.unavailable.body')}>
        <Link className="btn btn-secondary" to={chatHref}>{t('conversation.unavailable.toChat')}</Link>
      </EmptyState>
    </div>
  )
}
