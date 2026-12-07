# PFI-009 browser-stack document edit measurement

Measured against the QA stack as e2e-b on a 240-paragraph Doc. Both writes changed the same paragraph to `Measurement paragraph 121 changed.` and requested `response: "summary"`. Byte counts are UTF-8 bytes of the serialized JSON-RPC HTTP request body and raw HTTP response body.

| Method | Request | Response | Total |
| --- | ---: | ---: | ---: |
| `doc_blocks_edit` | 535 B | 788 B | 1,323 B |
| Full rich-text `doc_save` | 40,200 B | 508 B | 40,708 B |

For this change, full rich-text save transferred 30.8× the combined request and response bytes of the block edit. The standalone reproducible runner is [pfi-r3-doc-edit-measurement.mjs](pfi-r3-doc-edit-measurement.mjs); it reads `E2E_BASE_URL` and `E2E_MCP_TOKEN` from the environment and stops on HTTP 401/429. The measured test Doc was `e2e-r3-measure-f38886da` (`d5b6d52f-f03b-4238-a5d6-b36950769d7b`).
