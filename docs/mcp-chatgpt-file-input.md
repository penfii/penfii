# ChatGPT file input investigation

**PFI-013 decision: HOLD (보류), 2026-12-04.** OpenAI documents file-valued
tool arguments in ChatGPT. Delivery from a conversation attachment into a
Penfii tool is still unverified. PFI-014 stays on hold until all seven gates
below pass.

## What ChatGPT documents

The plugin tool descriptor lists top-level file fields in
`_meta["openai/fileParams"]`. Each declared field is a file object or array
of file objects. Declare all four string properties in the item schema.
Require `download_url` and `file_id`, and leave `mime_type` and `file_name`
optional. ChatGPT's tool scanner checks this shape. The optional widget
file library and upload APIs can supply a file ID. A widget can request
a fresh temporary download URL for that ID. The reference does not specify
the lifetime, allowable download origins, redirect contract, or a
server-side way to renew a URL. It also does not establish that attaching
a file in the target conversation surface will populate a particular
Penfii tool argument. [OpenAI plugin file input reference](https://developers.openai.com/plugins/reference#define-file-inputs)

OpenAI documents both a public HTTPS MCP endpoint and a Secure MCP Tunnel
for connecting a custom server in an eligible ChatGPT account. This ticket
calls for a public HTTPS QA endpoint on the NAS, with the owner's deployment
approval. A tunnel is a documented development transport, but was not
available or exercised here. ChatGPT's plugin management page shows the
actual OAuth client metadata and redirect URI to check when testing
consent. [Connect and test a plugin](https://developers.openai.com/plugins/deploy/connect-chatgpt), [OpenAI OAuth guidance](https://developers.openai.com/plugins/build/auth)

## Gates for implementation

| Gate | Evidence and remaining work |
|---|---|
| 1. Official support in the intended ChatGPT surface | The file-parameter extension and scan rules are documented. Confirm availability for the target account and that the intended conversation surface exposes the attachment to the connection. |
| 2. Real delivery through the NAS QA endpoint | Unverified. An authorized disposable public HTTPS Penfii endpoint and a ChatGPT account permitted to connect it are required. Add a harmless fixture attachment in ChatGPT and verify an actual tool call carries a file reference for that attachment. Confirm retrieval against the known file size and digest. Exercise both a fresh attachment and a follow-up or picker only if that flow is in scope. Record the client surface and redacted evidence. |
| 3. Standard MCP compatibility | The field can be described with ordinary JSON Schema plus namespaced metadata. Penfii's current gateway sends both protocol versions through the same tool definition. Compatibility of any addition is unverified. Replay existing discoveries and file workflows from standard clients and verify their tools, arguments and outputs still work. |
| 4. Penfii scope, ACL, size, intake, attachment and audit | Existing transfer and file paths can enforce the workspace, `file:write`, workspace write policy, byte limits, content detection and intake state. Keep transfer intake and target attachment as separate authorization checks. An import-specific audit event and attribution are missing. Verify an import, denial for an unauthorized target, quarantine behavior and correct audit attribution. [Transfers](../server/crates/core/src/transfers.rs), [File lifecycle](../server/crates/core/src/files/mod.rs), [MCP file tools](../server/crates/mcp/src/domains/file.rs) |
| 5. URL provenance, expiry and failure | Open. Neither caller-controlled metadata nor a file ID proves URL provenance. Establish the supported origins and a verifiable trust rule for file references, including how to handle expired, revoked, missing, and failed downloads. Treat the URL as a bearer credential and redact it from diagnostics, receipts and audit. |
| 6. Bounded fetch and egress safety | The public-address helper and CIMD fetcher demonstrate address filtering, DNS pinning, TLS, no redirects, a five-second timeout and a metadata-size cap. Push has a public-only resolver. A file importer needs its own fetch boundary with verified HTTPS sources, safe DNS and connection binding, a redirect policy, byte and time budgets, and cancellation cleanup before any attachment can be published. Verify those controls in controlled tests. [Address checks](../server/crates/core/src/net.rs), [CIMD fetcher](../server/crates/core/src/oauth/client.rs), [Push resolver](../server/crates/core/src/push.rs) |
| 7. Value relative to cost | Unverified. A direct import could remove manual upload if the intended chat surface reliably supplies a usable reference. Compare a checked attach-and-read-back task with the existing upload-and-attach flow. Measure success, user actions, elapsed time and failure recovery before committing to the extra egress and operational surface. |

For gate 2, the operator needs to authorize a public HTTPS QA deployment
on the NAS and designate a `qa-*` Penfii account and workspace. The ChatGPT
account needs permission to add and invoke a custom MCP server with write
tools. Use a disposable fixture with known bytes. Capture the selected
tool, argument keys, verified bytes and sanitized failure behavior.
Remove the QA connection and grant and retire the test account after the
run. No QA deployment or ChatGPT file import was performed for PFI-013.

## PFI-014 draft scope, pending the gates

Use the smallest opt-in import surface supported by the delivery proof.
Accept one declared file parameter, require the existing upload permission
and workspace policy, and import into the existing file lifecycle. Keep
the normal target attachment step and enforce its current authorization.
Apply the approved provenance and egress rules before retrieving any
bytes. Enforce file limits while reading, run existing intake and audit
the actor, workspace, client, file ID and outcome without retaining the
download credential. Return the existing file ID and intake state.

Acceptance would cover a real ChatGPT import with byte-for-byte verification,
existing standard-client upload and download flows, absent or invalid
arguments, expiry and safe failure without a published attachment,
scope and target permission enforcement, size and intake limits, and
audit redaction. This is draft scope. PFI-014 implementation is deferred.
