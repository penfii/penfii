import { useContext, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { Message } from '@penfii/contracts'
import { queries } from '../../data/queries'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { DisplayNames } from '../../markdown/env'
import { KeptEditOffer } from '../markdown-editor/KeptEditOffer'
import { MarkdownEditor } from '../markdown-editor/MarkdownEditor'
import type { FileProvider } from '../markdown-editor/types'
import { ChatBody, markdownBytes, useChatMentions } from './chatMarkdown'
import { MessageBody } from './MessageBody'
import type { useMessageEdit } from './useMessageEdit'
import { MentionSearchContext } from './useMentionSearch'

/** What a message row shows of its edit: the conflict with a newer version, the offer of kept text and the editor. */
export function MessageEditBox({ edit, message, names, editable, readOnly }: {
  edit: ReturnType<typeof useMessageEdit>
  message: Message
  names: DisplayNames
  editable: boolean
  readOnly: boolean
}) {
  const { t } = useI18n()
  const searchMentions = useContext(MentionSearchContext)
  const noFilesInEdit = useMemo<FileProvider>(() => ({ canAttach: { reason: t('edit.noFiles') }, upload: () => Promise.reject(new Error(t('edit.noFiles'))) }), [t])
  const mentions = useChatMentions(searchMentions)
  const maxBytes = useQuery(queries.serverInfo()).data?.limits.messageBodyMaxBytes
  return (
    <>
      {edit.conflictBody !== undefined ? (
        <div className="conflict">
          <p>{t('edit.conflict')}</p>
          <div>
            <h4>{t('edit.server')}</h4>
            <MessageBody message={{ deleted: edit.conflictBody == null, bodyMd: edit.conflictBody }} names={names} linkFiles={message.attachments} />
          </div>
          <div>
            <h4>{t('edit.local')}</h4>
            {edit.text !== null ? <ChatBody source={edit.text} names={names} attachments={message.attachments} /> : null}
          </div>
          <div className="conflict-actions">
            {edit.askUseServer ? (
              <>
                <p>{t('edit.useServerAsk')}</p>
                <Button type="button" variant="ghost" onClick={() => edit.setAskUseServer(false)}>{t('edit.back')}</Button>
                <Button
                  type="button"
                  variant="danger"
                  autoFocus
                  disabled={edit.saving}
                  onClick={edit.takeServer}
                >
                  {t('edit.useServerConfirm')}
                </Button>
              </>
            ) : (
              // M63: dropping the edit is said by the button and asked once more.
              <Button type="button" variant="secondary" disabled={edit.saving} onClick={() => edit.setAskUseServer(true)}>{t('edit.useServer')}</Button>
            )}
            <Button type="button" disabled={edit.saving || edit.stale !== null} onClick={() => void edit.save()}>{t('edit.keepMine')}</Button>
          </div>
        </div>
      ) : null}
      {edit.text === null && editable ? <KeptEditOffer base={edit.kept.base} onContinue={edit.continueKept} part="message" readOnly={readOnly} /> : null}
      {edit.text !== null ? (
        <div className="edit-box" ref={edit.box}>
          <MarkdownEditor
            ref={edit.editor}
            value={edit.text}
            onChange={edit.setText}
            disabled={edit.saving}
            context="message-edit"
            // As in every edit (PFI-102): Enter breaks the line, Ctrl or ⌘ with Enter saves. A message edit takes text only, and a
            // pasted, dropped or picked file says so instead of being ignored.
            submit="mod-enter"
            files={noFilesInEdit}
            onSubmit={() => void edit.save()}
            onCancel={() => void edit.cancelByKey()}
            toolbar="compact"
            label={t('edit.local')}
            autoFocus
            mentions={mentions}
            renderPreview={(text) => <ChatBody source={text} names={names} attachments={message.attachments} />}
            maxBytes={typeof maxBytes === 'number' ? maxBytes : null}
            conflict={edit.stale !== null ? { onReapply: edit.reapply, onDiscard: edit.discardMine } : null}
            send={(
              <span className="edit-actions">
                <Button type="button" variant="secondary" disabled={edit.saving} onClick={edit.end}>{t('edit.cancel')}</Button>
                <Button type="button" disabled={edit.saving || edit.stale !== null || (typeof maxBytes === 'number' && edit.text !== null && markdownBytes(edit.text) > maxBytes)} onClick={() => void edit.save()}>
                  {t('message.save')}
                </Button>
              </span>
            )}
          />
        </div>
      ) : null}
    </>
  )
}
