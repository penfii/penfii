import type { Channel } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { keptEditBase } from '../../app/keptEdit'
import { useSession } from '../identity/useSession'
import { useI18n } from '../../i18n/I18nProvider'
import { CHANNEL_DESCRIPTION_MAX } from '../../shell/channelName'
import { ShortMarkdownEdit } from '../markdown-editor/ShortEdit'
import { noAnswer } from '../../ui/lostAnswer'

/** A channel's description in its settings: read by everyone who opens them, edited in place by who may change the channel (PFI-106). */
export default function ChannelDescription({ channel, canEdit, onChanged, reread }: { channel: Channel; canEdit: boolean; onChanged: () => void; reread: () => Promise<unknown> }) {
  const { t } = useI18n()
  const keptBase = keptEditBase(useSession().data?.id, 'channel-description', channel.id)
  return (
    <ShortMarkdownEdit
      value={channel.description ?? null}
      label={t('shell.channel.description')}
      canEdit={canEdit}
      maxChars={CHANNEL_DESCRIPTION_MAX}
      empty={t('channel.descriptionEmpty')}
      editLabel={t('channel.descriptionEdit')}
      save={async (next, _version, read) => {
        try {
          await api.updateChannel(channel.id, { description: next, expected: { description: read } })
        } catch (caught) {
          if (isApiError(caught) && caught.code === 'version_conflict') return 'conflict'
          throw caught
        }
        onChanged()
      }}
      keepOrDiscard={reread}
      kept={{ base: keptBase, part: 'description' }}
      errorText={(caught) => (isApiError(caught) && caught.code === 'validation' ? t('channel.descriptionInvalid') : t(noAnswer(caught) ? 'lost.save' : 'error.generic'))}
    />
  )
}
