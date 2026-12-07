#!/usr/bin/env python3
"""Measure candidate schema costs, or serve a synthetic stdio probe for a real MCP client."""

import json
import sys


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def kind(name):
    return {"type": name}


def array(items):
    return {"type": "array", "items": items}


def object_schema(properties, required=None):
    return {
        "type": "object",
        "properties": properties,
        "required": list(properties) if required is None else required,
    }


string = kind("string")
integer = kind("integer")
boolean = kind("boolean")
nullable_string = kind(["string", "null"])
summary = object_schema({
    "response": {"const": "summary"},
    "id": string,
    "title": string,
    "revisionNo": integer,
    "changed": boolean,
    "warnings": array(kind("object")),
    "createdRevisionNo": integer,
}, ["response", "id", "title", "revisionNo", "changed", "warnings"])
full_doc = object_schema({
    "id": string, "title": string, "revisionNo": integer, "content": kind("object"),
})
doc_write = {"type": "object", "oneOf": [summary, full_doc]}
blocks_edit = {
    **doc_write,
    "properties": {"results": array(object_schema({
        "op": {"enum": ["insert", "replace", "remove"]},
        "blockId": nullable_string,
        "newBlockIds": array(string),
    }))},
    "required": ["results"],
}
error = object_schema({"error": object_schema({"code": string, "message": string})})
page_fields = {"items": array(kind("object")), "total": integer, "nextCursor": nullable_string}
page = object_schema(page_fields)
ticket = object_schema({
    "id": string, "key": string, "title": string, "hierarchyKind": string,
    "parentId": nullable_string, "statusId": string, "assigneeId": nullable_string,
    "assigneeName": nullable_string, "priority": nullable_string, "dueOn": nullable_string,
    "labels": array(kind("object")), "sprint": kind(["object", "null"]),
    "childSummary": kind(["object", "null"]), "revisionNo": integer, "updatedAt": string,
})
ticket_page = object_schema({**page_fields, "items": array(ticket)})

CANDIDATES = {
    "doc_create": doc_write, "doc_save": doc_write, "doc_blocks_edit": blocks_edit,
    "ticket_list.page": page, "ticket_list.page-and-items": ticket_page,
    "ticket_list.page-or-error": {"type": "object", "oneOf": [page, error]},
}


def measure():
    for candidate, schema in CANDIDATES.items():
        # One additional field in an existing tool object, including its comma.
        cost = len(compact({"outputSchema": schema}).encode()) - 1
        print(compact({
            "candidate": candidate, "catalog_added_bytes": cost, "response_added_bytes": 0,
            "catalog_added_tokens_at_4_bytes_per_token": (cost + 3) // 4,
        }))


def probe():
    # Each marker lives in only one channel. Only the mismatch case sends a successful
    # structured value that violates the declared schema.
    modes = {"absent": None, "valid": string, "mismatch": integer}
    tools = []
    for name, marker_schema in modes.items():
        tool = {
            "name": name,
            "description": f"Return the two markers for the {name} case.",
            "inputSchema": {"type": "object", "properties": {}},
        }
        if marker_schema is not None:
            tool["outputSchema"] = object_schema({"marker": marker_schema})
        tools.append(tool)
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        method = request["method"]
        if method == "initialize":
            result = {
                "protocolVersion": "2025-11-25",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "schema-probe", "version": "1"},
            }
        elif method == "tools/list":
            result = {"tools": tools}
        elif method == "tools/call":
            name = request["params"]["name"]
            result = {
                "content": [{"type": "text", "text": f"TEXT_{name.upper()}_9F2"}],
                "structuredContent": {"marker": f"STRUCTURED_{name.upper()}_7D4"},
                "isError": False,
            }
        else:
            result = {}
        print(compact({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["probe"]:
        probe()
    elif sys.argv[1:] == ["measure"]:
        measure()
    else:
        sys.exit("usage: output-schema.py [measure|probe]")
