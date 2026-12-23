import { randomUUID } from 'node:crypto'
import { expect } from './test'
import type { Api } from './api'

const HEADERS = { 'x-penfii-client': '1' }

/**
 * A real PDF: `count` pages that say which page they are, each with `marks` small squares so the file has some weight. The page
 * objects come first and the contents after them (the order of a linearized file), so that PDF.js, which looks at every page
 * object to count the pages, has no reason to read the contents of pages nobody asked for.
 */
export function buildPdf(count: number, marks: number): Buffer {
  const objects: string[] = []
  const pageOf = (index: number) => 4 + index
  const contentOf = (index: number) => 4 + count + index
  const kids = Array.from({ length: count }, (_, index) => `${String(pageOf(index))} 0 R`).join(' ')
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${String(count)} >>`
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  for (let index = 0; index < count; index += 1) {
    const squares = Array.from({ length: marks }, (_, mark) => `0.8 g ${String(40 + (mark % 50) * 10)} ${String(40 + Math.floor(mark / 50) * 4)} 6 3 re f`).join('\n')
    const stream = `0 g\nBT /F1 64 Tf 72 700 Td (Page ${String(index + 1)}) Tj ET\n${squares}\n`
    objects[pageOf(index)] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(contentOf(index))} 0 R >>`
    objects[contentOf(index)] = `<< /Length ${String(Buffer.byteLength(stream))} >>\nstream\n${stream}endstream`
  }
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let number = 1; number < objects.length; number += 1) {
    offsets[number] = Buffer.byteLength(body)
    body += `${String(number)} 0 obj\n${objects[number] ?? ''}\nendobj\n`
  }
  const xref = Buffer.byteLength(body)
  body += `xref\n0 ${String(objects.length)}\n0000000000 65535 f \n`
  for (let number = 1; number < objects.length; number += 1) body += `${String(offsets[number]).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${String(objects.length)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`
  return Buffer.from(body)
}

export async function upload(api: Api, workspaceId: string, filename: string, content: Buffer): Promise<string> {
  const created = await api.request.post(`/v1/workspaces/${workspaceId}/files`, { headers: HEADERS, data: { filename, byteSize: content.length } })
  expect(created.status(), await created.text()).toBe(201)
  const { id } = (await created.json()) as { id: string }
  const put = await api.request.put(`/v1/files/${id}/content`, { headers: { ...HEADERS, 'content-type': 'application/octet-stream' }, data: content })
  expect(put.status(), await put.text()).toBe(200)
  expect(((await put.json()) as { state: string; mime: string }).mime).toBe('application/pdf')
  return id
}

export async function sendWith(api: Api, conversationId: string, fileId: string, text: string): Promise<{ id: string; attachments: Array<{ id: string }> }> {
  const sent = await api.request.post(`/v1/conversations/${conversationId}/messages`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd: text, fileIds: [fileId] } })
  expect(sent.status(), await sent.text()).toBe(201)
  return (await sent.json()) as { id: string; attachments: Array<{ id: string }> }
}
