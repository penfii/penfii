import { fireEvent, render, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { MessageAttachment } from '@penfii/contracts'
import { MediaViewerHost, closeMediaViewer } from '../files/mediaViewer'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { MessageBody } from './MessageBody'
import { MessageReference } from './ReplyQuote'

const secret = 'PREVIOUS_SECRET_BODY'
const body = secret

describe('deleted message render', () => {
  it('contains no previous body text', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'ko-KR')
    const view = render(
      <I18nProvider>
        <MessageBody message={{ deleted: true, bodyMd: body }} />
        <MessageReference name="Alice" message={{ deleted: true, bodyMd: body }} />
      </I18nProvider>,
    )
    expect(view.container.textContent).not.toContain(secret)
    expect(view.container.querySelectorAll('[data-message-state="deleted"]')).toHaveLength(1)
    expect(view.container.querySelector('.reference.missing')).not.toBeNull()
  })
})

const image: MessageAttachment = {
  id: 'attachment-1',
  fileId: 'file-1',
  filename: 'pixel.png',
  byteSize: 70,
  mime: 'image/png',
  state: 'AVAILABLE',
}

describe('attachment rendering', () => {
  it('uses one attachment content URL and closes the viewer without leaving an overlay', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'ko-KR')
    const view = render(
      <I18nProvider>
        <MediaViewerHost />
        <MessageBody message={{ deleted: false, bodyMd: null, attachments: [image, { ...image, id: 'attachment-2', filename: 'notes.txt', mime: 'text/plain' }] }} />
      </I18nProvider>,
    )
    const preview = view.getByRole('img', { name: 'pixel.png' })
    expect(preview.getAttribute('src')).toBe('/v1/attachments/attachment-1/content')
    const links = view.getAllByRole('link', { name: /^다운로드: / })
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/v1/attachments/attachment-1/content',
      '/v1/attachments/attachment-2/content',
    ])
    fireEvent.click(view.getByRole('button', { name: /이미지 확대/ }))
    expect(document.querySelectorAll('.image-viewer')).toHaveLength(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelector('.image-viewer')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: /이미지 확대/ }))
    fireEvent.mouseDown(document.querySelector('.image-viewer') as Element)
    expect(document.querySelector('.image-viewer')).toBeNull()
    closeMediaViewer()
  })

  it('does not render an image for a file that is not available', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'ko-KR')
    const view = render(
      <I18nProvider>
        <MessageBody message={{ deleted: false, bodyMd: null, attachments: [{ ...image, state: 'QUARANTINED' }, { ...image, id: 'bad', state: 'REJECTED', filename: 'bad.png' }] }} />
      </I18nProvider>,
    )
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.textContent).toContain('확인 중')
    expect(view.container.textContent).toContain('사용할 수 없는 파일')
  })
})

describe('a file link written in a message', () => {
  const FILE_ID = '0a1b2c3d-0000-4000-8000-00000000f11e'
  const attached: MessageAttachment = { ...image, id: '0a1b2c3d-0000-4000-8000-00000000a77a', fileId: FILE_ID, filename: 'report.pdf', mime: 'application/pdf', byteSize: 2048 }
  it('is opened through the message attachment, with the file\'s own name', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
    const view = render(
      <I18nProvider>
        <MessageBody message={{ deleted: false, bodyMd: `see [](penfii:file/${FILE_ID})`, attachments: [attached] }} />
      </I18nProvider>,
    )
    await view.findByText(/see/)
    const inBody = () => view.container.querySelector('.md-body')!
    await waitFor(() => expect(inBody().querySelector('a')).not.toBeNull())
    const link = inBody().querySelector('a')!
    expect(link.getAttribute('href')).toBe(`/v1/attachments/${attached.id}/content`)
    expect(link.textContent).toContain('report.pdf')
    expect(view.container.innerHTML).not.toContain(`/v1/files/${FILE_ID}`)
  })
  it('of a file the message does not carry is not a link at all', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
    const view = render(
      <I18nProvider>
        <MessageBody message={{ deleted: false, bodyMd: `see [x](penfii:file/${FILE_ID})`, attachments: [] }} />
      </I18nProvider>,
    )
    await view.findByText(/see/)
    expect(view.container.querySelector('.md-body a[href*="/v1/"]')).toBeNull()
  })
  it('of an earlier version opens through the message\'s files without listing them again', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
    const notes: MessageAttachment = { ...attached, filename: 'report.txt', mime: 'text/plain' }
    const view = render(
      <I18nProvider>
        <MessageBody message={{ deleted: false, bodyMd: `was [x](penfii:file/${FILE_ID})` }} linkFiles={[notes]} />
      </I18nProvider>,
    )
    await view.findByText(/was/)
    await waitFor(() => expect(view.container.querySelector('.md-body a')).not.toBeNull())
    expect(view.container.querySelector('.md-body a')!.getAttribute('href')).toBe(`/v1/attachments/${notes.id}/content`)
    expect(view.queryByRole('link', { name: /^Download: / })).toBeNull()
  })
  it('of a PDF keeps the message\'s route for the link and for the download beside it, which the viewer opened by the link does not replace', async () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
    const view = render(
      <I18nProvider>
        <MessageBody message={{ deleted: false, bodyMd: `was [x](penfii:file/${FILE_ID})` }} linkFiles={[attached]} />
      </I18nProvider>,
    )
    await view.findByText(/was/)
    await waitFor(() => expect(view.container.querySelector('.md-body a.md-file')).not.toBeNull())
    expect(view.container.querySelector('.md-body a.md-file')!.getAttribute('href')).toBe(`/v1/attachments/${attached.id}/content`)
    expect(view.getByRole('link', { name: 'Download: report.pdf' }).getAttribute('href')).toBe(`/v1/attachments/${attached.id}/content`)
  })
})
