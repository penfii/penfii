import type { MessageAttachment } from '@penfii/contracts'
import { useParams } from 'react-router'
import { api } from '../../api'
import { useI18n } from '../../i18n/I18nProvider'
import type { DisplayNames } from '../../markdown/env'
import { ChatBody } from './chatMarkdown'
import { AttachmentList } from '../files/AttachmentList'
import { IconButton } from '../../design/ui'
import { BookmarkIcon } from '../../design/icons'

export function MessageBody({
  message,
  names,
  linkFiles,
}: {
  message: { deleted: boolean; bodyMd: string | null; attachments?: MessageAttachment[] }
  names?: DisplayNames
  /** The files the text's file links open through when `message` lists none of its own (an earlier version, a conflict copy). */
  linkFiles?: MessageAttachment[]
}) {
  const { t } = useI18n()
  if (message.deleted) {
    return (
      <p className="deleted" data-message-state="deleted">
        {t('message.deleted')}
      </p>
    )
  }
  const attachments = message.attachments ?? []
  if (!message.bodyMd?.trim() && attachments.length === 0) return null
  return (
    <>
      {message.bodyMd?.trim() ? <ChatBody source={message.bodyMd} names={names} attachments={message.attachments ?? linkFiles} /> : null}
      <MessageAttachments items={attachments} />
    </>
  )
}

function MessageAttachments({ items }: { items: MessageAttachment[] }) {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  async function saveFile(fileId: string) {
    try {
      await api.addLater(workspaceId, fileId, null, 'FILE')
    } catch {
      // Saving for later is a convenience; the file itself is untouched either way.
    }
  }
  return (
    <AttachmentList
      items={items}
      actions={(item) =>
        item.state === 'AVAILABLE' ? (
          <IconButton label={`${t('saved.later.addFile')}: ${item.filename}`} className="attachment-action" onClick={() => void saveFile(item.fileId)}><BookmarkIcon /></IconButton>
        ) : null
      }
    />
  )
}
