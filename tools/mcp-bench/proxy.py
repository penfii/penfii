#!/usr/bin/env python3
"""A pass-through proxy in front of the MCP gateway that, in `compact` mode, adds `_meta["penfii/catalogDetail"] = "compact"`
to every `tools/list` request, so a client that cannot send the key itself can be compared with the full catalog.

    proxy.py <full|compact> <local-port>      environment: PENFII_BASE (https://host[:port]), PENFII_CA (CA file, optional)

Nothing else is changed: headers (including the bearer token) and bodies pass through; the proxy listens on 127.0.0.1 only.
"""
import http.server
import json
import os
import socketserver
import ssl
import sys
import urllib.error
import urllib.request

COMPACT = sys.argv[1] == "compact"
PORT = int(sys.argv[2])
BASE = os.environ["PENFII_BASE"].rstrip("/")
CONTEXT = ssl.create_default_context(cafile=os.environ.get("PENFII_CA") or None)


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def forward(self):
        length = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(length) if length else None
        if COMPACT and body:
            try:
                message = json.loads(body)
                if isinstance(message, dict) and message.get("method") == "tools/list":
                    message.setdefault("params", {}).setdefault("_meta", {})["penfii/catalogDetail"] = "compact"
                    body = json.dumps(message).encode()
            except ValueError:
                pass
        headers = {k: v for k, v in self.headers.items() if k.lower() not in ("host", "content-length", "accept-encoding")}
        if body is not None:
            headers["content-length"] = str(len(body))
        request = urllib.request.Request(BASE + self.path, data=body, headers=headers, method=self.command)
        try:
            response = urllib.request.urlopen(request, context=CONTEXT)
        except urllib.error.HTTPError as error:
            response = error
        data = response.read()
        self.send_response(response.status)
        for key, value in response.headers.items():
            if key.lower() not in ("transfer-encoding", "content-length", "connection"):
                self.send_header(key, value)
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_DELETE = do_OPTIONS = forward

    def log_message(self, *args):  # never log: the requests carry a token
        pass


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


Server(("127.0.0.1", PORT), Handler).serve_forever()
