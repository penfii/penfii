import { useEffect, useRef, useState } from 'react'
import { useOnline } from '../../mobile/useOnline'
import { focusEditorOnOpen } from '../markdown-editor/focusOnOpen'
import type { MentionCandidate } from './useMentionSearch'
import { useI18n } from '../../i18n/I18nProvider'
import { MarkdownEditor } from '../markdown-editor/MarkdownEditor'
import type { MarkdownEditorHandle } from '../markdown-editor/types'
import { EmojiPicker } from '../emoji/EmojiPicker'
import { AttachButton } from '../files/AttachButton'
import { FileDropZone } from '../files/FileDropZone'
import { UploadCards } from '../files/AttachmentList'
import { useFileUploads } from '../files/useFileUploads'
import { ChatBody, isBlankMarkdown, markdownBytes, preloadChatMarkdown, useChatMentions } from './chatMarkdown'
import { editLastMessage } from './editLast'
import { useSendKey } from './chatPreferences'

export function Composer({
  value,
  onChange,
  onSend,
  keepAs,
  messageBodyMaxBytes,
  busy,
  label,
  placeholder,
  sendLabel,
  workspaceId,
  focusToken = null,
  searchMentions,
  names,
  context = 'chat',
  sentFiles = null,
  offline = false,
}: {
  /** The message as Markdown, exactly as typed. */
  value: string
  onChange: (value: string) => void
  onSend: (fileIds: string[]) => Promise<boolean>
  /** The place this composer writes to: its finished attachments stay with it when it is left. */
  keepAs?: string
  messageBodyMaxBytes: number | null | undefined
  busy: boolean
  label: string
  placeholder?: string
  sendLabel?: string
  workspaceId: string
  /** Changes when this composer becomes the one the person should type into. Null leaves focus alone. */
  focusToken?: string | null
  /** `@` lists the people this finds. Absent: no mention picking in this composer. */
  searchMentions?: (query: string) => Promise<MentionCandidate[]>
  /** Names of the people a Preview shows. */
  names?: Readonly<Record<string, string>>
  context?: 'chat' | 'thread'
  /** Files that went out with a message, also by a retry that did not start here (a failed send's 다시 보내기): they leave the tray. */
  sentFiles?: { ids: readonly string[] } | null
  /** The last send was refused because the app is offline: said beside the box, as a Doc or a Ticket comment says it (C-5b). */
  offline?: boolean
}) {
  const { t } = useI18n()
  const online = useOnline()
  const editorRef = useRef<MarkdownEditorHandle>(null)
  const mentions = useChatMentions(searchMentions)
  // Which key sends is the person's choice for a physical keyboard; a phone and a touch keyboard keep Enter (PFI-161).
  const [sendKey] = useSendKey()
  const touch = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
  const submit = touch ? 'enter' : sendKey
  const { uploads, readyIds, failed, blocking, addFiles, retry, remove, settle, release } = useFileUploads({ workspaceId, busy, keepAs })
  const releaseRef = useRef(release)
  releaseRef.current = release
  useEffect(preloadChatMarkdown, [])
  useEffect(() => {
    if (sentFiles) releaseRef.current(sentFiles.ids)
  }, [sentFiles])
  useEffect(() => {
    if (focusToken == null) return
    // A dialog (the viewer, a menu) owns the keyboard until it closes.
    const blocked = () => document.activeElement instanceof HTMLElement && !!document.activeElement.closest('[role="dialog"], [role="menu"]')
    return focusEditorOnOpen(editorRef, () => !blocked())
  }, [focusToken])
  const bytes = markdownBytes(value)
  const blank = isBlankMarkdown(value)
  const limitMissing = messageBodyMaxBytes === null
  const limitLoading = messageBodyMaxBytes === undefined
  const tooLong = typeof messageBodyMaxBytes === 'number' && bytes > messageBodyMaxBytes
  const canSend = !busy && !blocking && !limitMissing && !limitLoading && !tooLong && (!blank || readyIds.length > 0)

  let notice: string | null = null
  if (limitLoading) notice = t('composer.loadingLimit')
  else if (limitMissing) notice = t('composer.limitMissing')
  else if (tooLong) notice = t('composer.tooLong')
  else if (failed) notice = t('composer.failedBlocks')

  // After a file is picked the writing goes on in the text (CA-13a, CC-24).
  function attach(files: File[]) {
    addFiles(files)
    editorRef.current?.focus({ immediate: true })
  }

  // Send pressed while the message before is still on its way: the text stays, and this is said instead of nothing.
  const [asked, setAsked] = useState(false)
  if (asked && !busy) setAsked(false)

  async function send() {
    if (busy && (!blank || readyIds.length > 0)) setAsked(true)
    if (!canSend) return
    const ids = readyIds
    const sent = await onSend(ids)
    if (!sent) return
    settle(ids)
  }

  return (
    <FileDropZone className="composer" onFiles={attach} disabled={busy}>
      <MarkdownEditor
        ref={editorRef}
        value={value}
        onChange={onChange}
        context={context}
        submit={submit}
        stacked
        sendHint={t(submit === 'enter' ? 'composer.sendHint.enter' : 'composer.sendHint.modEnter')}
        onSubmit={() => { void send() }}
        toolbar="compact"
        attach={<AttachButton onFiles={attach} disabled={busy} />}
        send={(
          <button type="button" className="composer-send" disabled={!canSend} onClick={() => void send()}>
            {busy ? t('composer.sending') : sendLabel ?? t('composer.send')}
          </button>
        )}
        onEmptyArrowUp={() => editLastMessage(document.activeElement)}
        mentions={mentions}
        renderEmojiPicker={(onPick, close) => <EmojiPicker onPick={(emoji) => { onPick(emoji); close() }} />}
        renderPreview={(text) => <ChatBody source={text} names={names} />}
        label={label}
        placeholder={placeholder ?? t('composer.placeholder')}
        maxBytes={typeof messageBodyMaxBytes === 'number' ? messageBodyMaxBytes : null}
      />
      <div className="composer-extra">
        <UploadCards items={uploads} busy={busy} onRetry={retry} onRemove={remove} />
        {offline && !online ? <p className="limit-note" role="alert">{t('offline.write')}</p> : null}
        <div aria-live="polite">{asked ? <p className="limit-note">{t('composer.stillSending')}</p> : null}</div>
        {notice ? <p className="limit-note" role={failed ? 'alert' : undefined}>{notice}</p> : null}
      </div>
    </FileDropZone>
  )
}
