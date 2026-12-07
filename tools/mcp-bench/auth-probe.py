#!/usr/bin/env python3
"""Serve a one-call MCP error fixture on loopback without a Penfii account."""

import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOOL = {
    "name": "workspace_list",
    "description": "List the test workspaces.",
    "inputSchema": {"type": "object", "properties": {}},
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        # Do not log headers, URL parameters, or subprocess output.
        pass

    def send_json(self, status, result=None, challenge=None):
        data = json.dumps(result, separators=(",", ":")).encode() if result is not None else b""
        self.send_response(status)
        if data:
            self.send_header("Content-Type", "application/json")
        if challenge:
            self.send_header("WWW-Authenticate", challenge)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.send_json(405 if self.path == "/mcp" else 404)

    def do_POST(self):
        if self.path != "/mcp":
            self.send_json(404)
            return
        length = int(self.headers.get("Content-Length", "0"))
        request = json.loads(self.rfile.read(length))
        if "id" not in request:
            self.send_json(202)
            return
        method = request["method"]
        envelope = {"jsonrpc": "2.0", "id": request["id"]}
        if method == "initialize":
            result = {
                "protocolVersion": "2025-11-25",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "authprobe", "version": "1"},
            }
        elif method == "tools/list":
            result = {"tools": [TOOL]}
        elif method == "tools/call":
            print(f"tools/call HTTP {self.server.status}", flush=True)
            if self.server.status == 401:
                base = f"http://127.0.0.1:{self.server.server_port}"
                challenge = (
                    f'Bearer realm="penfii", resource_metadata="{base}/.well-known/'
                    'oauth-protected-resource", error="invalid_token"'
                )
                self.send_json(401, {"error": "unauthorized"}, challenge)
            else:
                error = {"code": -32000, "message": "Too many requests", "data": {"requestId": "probe"}}
                self.send_json(429, {**envelope, "error": error})
            return
        else:
            result = {}
        self.send_json(200, {**envelope, "result": result})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("status", type=int, choices=[401, 429])
    args = parser.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.status = args.status
        print(f"http://127.0.0.1:{server.server_port}/mcp", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
