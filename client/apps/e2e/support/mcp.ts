// A protocol-level MCP client over HTTP for the specs that write through MCP and read the result in the browser. It stops
// on 401 and 429 at once with the status (no retry: a failed or throttled sign-in can extend the lock), so a missing,
// expired or throttled token is not reported as a parse error of an answer that never came.

export const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

export type McpResult = { isError: boolean; structured: Record<string, any> }

export async function mcpCall(token: string, clientName: string, name: string, args: Record<string, unknown>): Promise<McpResult> {
  const response = await fetch(`${process.env.E2E_BASE_URL}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: {
        name, arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: clientName, version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  })
  if (response.status === 401 || response.status === 429) throw new Error(`MCP ${name} returned HTTP ${response.status}; stop without retry`)
  if (!response.ok) throw new Error(`MCP ${name} returned HTTP ${response.status}`)
  const body = (await response.json()) as { result: { isError?: boolean; structuredContent: Record<string, any> } }
  return { isError: Boolean(body.result.isError), structured: body.result.structuredContent }
}
