import { ApiError } from '@penfii/api-client'
import { describe, expect, it } from 'vitest'
import { errorText } from '../../ui/errorText'
import { loadCatalog } from '../../i18n/catalog'
import { failureText } from './UploadFailure'
import { UploadHttpError } from './upload'
import { canRetryUpload, failureOf } from './useFileUploads'

/** PFI-266: no room, a silent store, another answer and no answer are four different sentences. */
describe('why an upload failed', () => {
  const body = (code: string) => JSON.stringify({ code, message: 'server words' })

  it.each([
    ['no room (the upload itself)', new UploadHttpError(507, body('storage_full')), 'full'],
    ['no room (the database, when the upload is started)', new ApiError(507, 'storage_full', 'x'), 'full'],
    ['the store does not answer', new UploadHttpError(503, body('storage_unavailable')), 'unavailable'],
    ['the database does not answer', new UploadHttpError(503, body('db_unavailable')), 'server'],
    ['a failure of the server', new UploadHttpError(500, body('internal')), 'server'],
    ['a proxy’s page', new UploadHttpError(502, '<html>'), 'server'],
    ['no answer', new Error('upload failed'), 'transfer'],
  ] as const)('%s', (_name, error, failure) => {
    expect(failureOf(error)).toBe(failure)
    expect(canRetryUpload(failure)).toBe(true)
  })

  it('says each in its own words, and only silence is about the connection', async () => {
    const catalog = await loadCatalog('en-US')
    const t = (key: string) => (catalog as Record<string, string>)[key]
    const said = (['full', 'unavailable', 'server', 'transfer'] as const).map((failure) => failureText(failure, null, t))
    expect(said).toEqual([
      'Not saved: storage is full. Tell your administrator.',
      'Not uploaded: storage is not responding. Try again in a moment.',
      'The upload did not finish. Try again in a moment.',
      'The upload did not finish. Check your connection and retry.',
    ])
  })

  it('words a refused save the same way wherever an error is shown', async () => {
    await loadCatalog('en-US')
    localStorage.setItem('penfii.locale', 'en-US')
    expect(errorText(new ApiError(507, 'storage_full', 'server words'), 'no')).toBe('Not saved: storage is full. Tell your administrator.')
  })
})
