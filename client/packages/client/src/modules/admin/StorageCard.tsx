import { useQuery } from '@tanstack/react-query'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { QueryError } from '../../ui/QueryError'
import { formatSize } from '../files/formatSize'
import { formatStamp } from '../../format'

/** A size of the card: a decimal only from GB up, so that a limit reads "100 MB". */
function cardSize(bytes: number): string {
  if (bytes >= 1024 ** 3 || bytes < 1024) return formatSize(bytes)
  return bytes < 1024 ** 2 ? `${String(Math.round(bytes / 1024))} KB` : `${String(Math.round(bytes / 1024 ** 2))} MB`
}

/** What the Workspace's files take and the limits that bound it (PFI-266). Shown, not managed: nothing is deleted here. */
export function StorageCard({ workspaceId }: { workspaceId: string }) {
  const { t, locale } = useI18n()
  const storage = useQuery(queries.workspaceStorage(workspaceId))
  const data = storage.data
  const off = t('admin.storage.off')
  const size = (bytes: number | null) => (bytes === null ? off : cardSize(bytes))
  const count = (files: number) => t(files === 1 ? 'admin.storage.file' : 'admin.storage.files', { count: files.toLocaleString(locale) })
  const days = (value: number | null) => (value === null ? off : t('admin.storage.days', { days: String(value) }))
  return (
    <section className="card settings-card" aria-labelledby="storage-title">
      <h2 id="storage-title">{t('admin.storage.title')}</h2>
      {storage.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {storage.isError ? <QueryError query={storage} compact /> : null}
      {data && data.files.totalCount === 0 ? (
        <>
          <p className="storage-figure"><strong>{cardSize(0)}</strong></p>
          <p className="field-hint">{t('admin.storage.none')}</p>
        </>
      ) : null}
      {data && data.files.totalCount > 0 ? (
        <>
          <p className="field-hint">{t('admin.storage.lead')}</p>
          <dl className="storage-list">
            <div className="storage-total">
              <dt className="visually-hidden">{t('admin.storage.total')}</dt>
              <dd className="storage-figure"><strong>{cardSize(data.files.totalBytes)}</strong> <span>{count(data.files.totalCount)}</span></dd>
            </div>
            {data.files.byUse.map((use) => (
              <div key={use.use}>
                <dt>{t(`admin.storage.use.${use.use}` as MessageKey)}</dt>
                <dd>{cardSize(use.bytes)} · {count(use.count)}</dd>
              </div>
            ))}
          </dl>
          <h3>{t('admin.storage.limits')}</h3>
          <dl className="storage-list">
            {([
              ['fileMax', size(data.limits.fileMaxBytes)],
              ['messageFiles', [
                data.limits.messageFileMaxCount === null ? null : t('admin.storage.messageFilesCount', { count: data.limits.messageFileMaxCount.toLocaleString(locale) }),
                data.limits.messageFileMaxBytes === null ? null : t('admin.storage.messageFilesTotal', { size: cardSize(data.limits.messageFileMaxBytes) }),
              ].filter((part) => part !== null).join(', ') || off],
              ['ticketTrash', days(data.limits.ticketTrashDays)],
              ['spaceCleanup', days(data.limits.spaceCleanupDays)],
            ] as const).map(([name, value]) => (
              <div key={name}>
                <dt>{t(`admin.storage.${name}` as MessageKey)}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <p className="field-hint">{t('admin.storage.measuredAt', { time: formatStamp(data.measuredAt, locale) })} · {t('admin.storage.operatorSets')}</p>
        </>
      ) : null}
    </section>
  )
}
