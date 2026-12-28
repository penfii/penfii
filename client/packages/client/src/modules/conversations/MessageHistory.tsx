import { useState } from 'react'
import type { Message, MessageVersion } from '@penfii/contracts'
import { isNotFound } from '@penfii/api-client'
import { api } from '../../api'
import { useI18n } from '../../i18n/I18nProvider'
import type { DisplayNames } from '../../markdown/env'
import { MessageBody } from './MessageBody'

/** The earlier versions of a message, read when asked for. */
export function useMessageHistory(messageId: string, row: { setError: (error: string | null) => void; writeError: (caught: unknown) => string; onNotFound: () => void }) {
  const { setError, writeError, onNotFound } = row
  const [history, setHistory] = useState<MessageVersion[] | null>(null)
  async function showHistory() {
    setError(null)
    try {
      const versions = await api.messageHistory(messageId)
      setHistory(versions.versions)
    } catch (caught) {
      if (isNotFound(caught)) onNotFound()
      else setError(writeError(caught))
    }
  }

  return { history, showHistory }
}

export function MessageHistory({ versions, names, attachments }: { versions: MessageVersion[]; names: DisplayNames; attachments: Message['attachments'] }) {
  const { t } = useI18n()
  return (
        <div className="history">
          <h4>{t('history.title')}</h4>
          {versions.map((version) => (
            <div key={version.version}>
              <span>v{version.version}</span>
              <MessageBody message={{ deleted: version.bodyMd == null, bodyMd: version.bodyMd }} names={names} linkFiles={attachments} />
            </div>
          ))}
        </div>
  )
}
