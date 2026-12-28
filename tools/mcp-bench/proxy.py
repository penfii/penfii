#!/usr/bin/env python3
"""A proxy in front of the MCP gateway, listening on 127.0.0.1 only.

As a program it is a pass-through that, in `compact` mode, adds `_meta["penfii/catalogDetail"] = "compact"` to every
`tools/list` request, so a client that cannot send the key itself can be compared with the full catalog:

    proxy.py <full|compact> <local-port>      environment: PENFII_BASE (https://host[:port]), PENFII_CA (CA file, optional)

As a module (`scenarios.py`) it also keeps one record per tool call and injects three faults. They act on the order of
the messages, never on time:

    edit_before(tool, action)   run `action` (somebody else's change) before the first call of `tool` is passed on
    barrier(tools, agents)      hold each agent's first call of one of `tools` until `agents` of them arrived or left
    drop_reply(tool)            pass the first call of `tool` on, then close the connection without answering

An agent is told apart by the path: `url(name)` is `http://127.0.0.1:<port>/agent/<name>/mcp`. Headers (including the
bearer token) and bodies pass through and are never written anywhere.
"""
import http.server
import json
import os
import socketserver
import ssl
import sys
import threading
import urllib.error
import urllib.request


class Proxy:
    def __init__(self, base, port=0, compact=False, cafile=None):
        self.base = base.rstrip("/")
        self.compact = compact
        self.context = ssl.create_default_context(cafile=cafile) if base.startswith("https") else None
        self._gate = threading.Condition()
        self.reset()
        proxy = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.0"

            def forward(self):
                proxy.handle(self)

            do_GET = do_POST = do_DELETE = do_OPTIONS = forward

            def log_message(self, *args):  # never log: the requests carry a token
                pass

        class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
            daemon_threads = True

        self.server = Server(("127.0.0.1", port), Handler)

    def url(self, agent, query=""):
        return f"http://127.0.0.1:{self.server.server_address[1]}/agent/{agent}/mcp{query}"

    def start(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def reset(self):
        """Forgets the records and the faults of the last run."""
        with self._gate:
            self.records = []
            self._edits = {}
            self._drops = set()
            self._barrier = None

    def edit_before(self, tool, action):
        self._edits[tool] = action

    def drop_reply(self, tool):
        self._drops.add(tool)

    def barrier(self, tools, agents):
        self._barrier = {"tools": set(tools), "need": agents, "arrived": set(), "left": set()}

    def leave(self, agent):
        """An agent finished: nobody waits for a call it will never make."""
        with self._gate:
            if self._barrier:
                self._barrier["left"].add(agent)
                self._gate.notify_all()

    def _wait(self, agent, tool):
        with self._gate:
            barrier = self._barrier
            if not barrier or tool not in barrier["tools"] or agent in barrier["arrived"]:
                return
            barrier["arrived"].add(agent)
            self._gate.notify_all()
            self._gate.wait_for(lambda: len(barrier["arrived"] | barrier["left"]) >= barrier["need"])

    def handle(self, request):
        length = int(request.headers.get("content-length") or 0)
        body = request.rfile.read(length) if length else None
        path, agent = request.path, "default"
        if path.startswith("/agent/"):
            _, _, agent, rest = path.split("/", 3)
            path = "/" + rest
        message = None
        if body:
            try:
                message = json.loads(body)
            except ValueError:
                pass
        method = message.get("method") if isinstance(message, dict) else None
        tool = message.get("params", {}).get("name") if method == "tools/call" else None
        if self.compact and method == "tools/list":
            message.setdefault("params", {}).setdefault("_meta", {})["penfii/catalogDetail"] = "compact"
            body = json.dumps(message).encode()
        drop = False
        if tool:
            with self._gate:
                action = self._edits.pop(tool, None)
                drop = tool in self._drops
                self._drops.discard(tool)
            if action:
                action()
            self._wait(agent, tool)
        skip = ("host", "content-length", "accept-encoding", "connection")
        headers = {k: v for k, v in request.headers.items() if k.lower() not in skip}
        if body is not None:
            headers["content-length"] = str(len(body))
        forwarded = urllib.request.Request(self.base + path, data=body, headers=headers, method=request.command)
        try:
            response = urllib.request.urlopen(forwarded, context=self.context)
        except urllib.error.HTTPError as error:
            response = error
        data = response.read()
        if tool:
            self._record(agent, tool, len(body), data, drop)
        if drop:
            request.close_connection = True
            return
        request.send_response(response.status)
        for key, value in response.headers.items():
            if key.lower() not in ("transfer-encoding", "content-length", "connection"):
                request.send_header(key, value)
        request.send_header("content-length", str(len(data)))
        request.end_headers()
        request.wfile.write(data)

    def _record(self, agent, tool, request_bytes, data, dropped):
        result = {}
        try:
            text = data.decode()
            if text.startswith(("event:", "data:")):
                text = next(line[5:] for line in text.splitlines() if line.startswith("data:"))
            result = json.loads(text).get("result") or {}
        except (ValueError, StopIteration):
            pass
        content = result.get("structuredContent") or {}
        failed = not result or bool(result.get("isError"))
        with self._gate:
            self.records.append({
                "agent": agent, "tool": tool, "requestBytes": request_bytes, "responseBytes": len(data),
                "resultChars": len(json.dumps(content, ensure_ascii=False, separators=(",", ":"))),
                "isError": failed, "code": (content.get("error") or {}).get("code") if failed else None,
                "dropped": dropped,
            })


def main():
    Proxy(
        os.environ["PENFII_BASE"], port=int(sys.argv[2]), compact=sys.argv[1] == "compact",
        cafile=os.environ.get("PENFII_CA") or None,
    ).server.serve_forever()


if __name__ == "__main__":
    main()
