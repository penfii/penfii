import { randomUUID } from 'node:crypto'

const base = process.env.E2E_BASE_URL
const token = process.env.E2E_MCP_TOKEN
if (!base || !token) throw new Error('E2E_BASE_URL and E2E_MCP_TOKEN are required')
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'pfi-009-measurement', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
}

async function call(name, args) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: meta } })
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`, 'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call', 'mcp-name': name,
    },
    body,
  })
  if (response.status === 401 || response.status === 429) throw new Error(`${name} returned HTTP ${response.status}; stop without retry`)
  const responseText = await response.text()
  if (!response.ok) throw new Error(`${name} returned HTTP ${response.status}`)
  const envelope = JSON.parse(responseText)
  if (envelope.result?.isError) throw new Error(`${name}: ${JSON.stringify(envelope.result.structuredContent)}`)
  return { result: envelope.result.structuredContent, requestBytes: Buffer.byteLength(body), responseBytes: Buffer.byteLength(responseText) }
}

const listed = await call('workspace_list', {})
const workspaces = listed.result.items ?? listed.result.workspaces ?? listed.result
if (!Array.isArray(workspaces) || !workspaces[0]?.id) throw new Error('workspace_list did not return a workspace id')
const workspaceId = workspaces[0].id
const tag = randomUUID().slice(0, 8)
const title = `e2e-r3-measure-${tag}`
const made = (await call('doc_create', {
  workspaceId, title, visibility: 'WORKSPACE', response: 'summary',
  content: { format: 'markdown', value: Array.from({ length: 240 }, (_, i) => `Measurement paragraph ${i + 1}.`).join('\n\n') },
})).result
const baseline = (await call('doc_get', { docId: made.id, representation: 'richtext' })).result
const document = baseline.content
if (!Array.isArray(document?.blocks) || document.blocks.length !== 240) throw new Error(`expected 240 blocks, received ${document?.blocks?.length}`)
const target = document.blocks[120]
const text = 'Measurement paragraph 121 changed.'
const partial = await call('doc_blocks_edit', {
  docId: made.id,
  expectedRevision: made.revisionNo,
  operations: [{ op: 'replace', blockId: target.id, content: { format: 'plain', value: text } }],
  response: 'summary',
})
const full = structuredClone(document)
full.blocks[120].content = [{ type: 'text', text, styles: {} }]
const complete = await call('doc_save', {
  docId: made.id,
  expectedRevision: partial.result.revisionNo,
  content: { format: 'richtext', value: full },
  response: 'summary',
})
const report = {
  title,
  documentId: made.id,
  blockCount: document.blocks.length,
  change: text,
  measurement: 'UTF-8 bytes of serialized JSON-RPC HTTP request body and raw HTTP response body; response=summary',
  doc_blocks_edit: { request: partial.requestBytes, response: partial.responseBytes, total: partial.requestBytes + partial.responseBytes },
  doc_save: { request: complete.requestBytes, response: complete.responseBytes, total: complete.requestBytes + complete.responseBytes },
}
console.log(JSON.stringify(report))
