#!/usr/bin/env python3
"""Runs the same five representative tasks through a real MCP client (Claude Code in print mode) against the full and the
`compact` catalog, and records success, the first tool chosen, the number of tool calls and the input tokens the client
reports. See README.md for the set-up and for what the numbers do and do not show.

    bench.py <runs-per-task>

Environment: BENCH_CLIENT (claude, the default, or codex; CODEX_BIN), PENFII_BASE (https://host[:port]), PENFII_TOKEN_FILE (JSON with `access_token`, made through the consent screen),
PENFII_CA (CA file, optional), PENFII_WORKSPACE (workspace id), BENCH_FULL_URL / BENCH_COMPACT_URL (the two proxy addresses,
default http://127.0.0.1:48091/mcp and :48092/mcp), CLAUDE_BIN (default `claude`), BENCH_MODEL (default `haiku`),
BENCH_OUT (JSON lines, default bench-results.jsonl).
"""
import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

BASE = os.environ["PENFII_BASE"].rstrip("/")
TOKEN = json.load(open(os.environ["PENFII_TOKEN_FILE"]))["access_token"]
WORKSPACE = os.environ["PENFII_WORKSPACE"]
CONTEXT = ssl.create_default_context(cafile=os.environ.get("PENFII_CA") or None)
URLS = {
    "full": os.environ.get("BENCH_FULL_URL", "http://127.0.0.1:48091/mcp"),
    "compact": os.environ.get("BENCH_COMPACT_URL", "http://127.0.0.1:48092/mcp"),
}
CLIENT = os.environ.get("BENCH_CLIENT", "claude")  # claude | codex
CLAUDE = os.environ.get("CLAUDE_BIN", "claude")
CODEX = os.environ.get("CODEX_BIN", "codex")
MODEL = os.environ.get("BENCH_MODEL", "haiku")
META = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": {"name": "mcp-bench", "version": "1"},
    "io.modelcontextprotocol/clientCapabilities": {},
}


def call(tool, arguments):
    """One tool call straight to the gateway (used to prepare data and to check what the client did)."""
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": arguments, "_meta": META}}
    request = urllib.request.Request(
        BASE + "/mcp",
        data=json.dumps(body).encode(),
        headers={
            "content-type": "application/json",
            "accept": "application/json, text/event-stream",
            "authorization": "Bearer " + TOKEN,
            "mcp-protocol-version": "2026-07-28",
            "mcp-method": "tools/call",
            "mcp-name": tool,
        },
    )
    try:
        reply = json.load(urllib.request.urlopen(request, context=CONTEXT))
    except urllib.error.HTTPError as error:
        reply = json.load(error)
    return reply.get("result", {}).get("structuredContent") or {}


def prepare():
    stamp = str(int(time.time()))
    project = call("project_create", {"workspaceId": WORKSPACE, "name": "bench-" + stamp})
    ticket = call("ticket_create", {"projectId": project["id"], "title": "bench target " + stamp})
    return project["id"], ticket["id"]


PROJECT, TICKET = prepare()
# task -> (prompt template, arguments, the tool that does the job, check of the result)
TASKS = {
    "read": ("What is the name of the workspace with id {a}? Use only the penfii-bench MCP tools. Answer with the name only.", "workspace_list"),
    "ticket": ("Create a Ticket titled '{a}' in Project {b} using only the penfii-bench MCP tools.", "ticket_create"),
    "doc": ("Create a Doc titled '{a}' (visibility WORKSPACE) in workspace {b}; its content in Markdown is a heading and a 2-column table with 2 rows. Use only the penfii-bench MCP tools.", "doc_create"),
    "comment": ("Add the comment '{a}' to the Ticket with id {b} using only the penfii-bench MCP tools.", "ticket_comment"),
    "invite": ("Invite {a} to workspace {b} as a member using only the penfii-bench MCP tools.", "invitation_create"),
}


def done(task, tag, answer):
    if task == "read":
        names = [w["name"] for w in call("workspace_list", {}).get("workspaces", []) if w["id"] == WORKSPACE]
        return bool(names) and names[0] in answer
    if task == "ticket":
        return any(tag in t["title"] for t in call("ticket_list", {"projectId": PROJECT, "limit": 50}).get("items", []))
    if task == "doc":
        return bool(call("search", {"workspaceId": WORKSPACE, "query": tag, "kind": "doc"}).get("results"))
    if task == "comment":
        return tag in json.dumps(call("ticket_comments_list", {"ticketId": TICKET}))
    if task == "invite":
        return tag in json.dumps(call("invitation_list", {"workspaceId": WORKSPACE}).get("items", []))
    return False


def run_codex(prompt, url):
    """One Codex CLI run (`codex exec`); the token goes by environment variable, never on the command line."""
    env = dict(os.environ, BENCH_TOKEN=TOKEN)
    with tempfile.TemporaryDirectory() as workdir:
        process = subprocess.run(
            [CODEX, "exec", "--skip-git-repo-check", "-C", workdir,
             "-c", f'mcp_servers.penfii-bench.url="{url}"',
             "-c", 'mcp_servers.penfii-bench.bearer_token_env_var="BENCH_TOKEN"',
             "-c", 'mcp_servers.penfii-bench.default_tools_approval_mode="approve"', prompt],
            capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=300, env=env,
        )
    text = process.stdout + process.stderr
    tools = [m.group(1) for m in re.finditer(r"^mcp: penfii-bench/(\w+) started", text, re.M)]
    found = re.findall(r"tokens used\s*\n\s*([\d,]+)", text)
    tokens = int(found[-1].replace(",", "")) if found else 0
    return tools, text, tokens


def run(condition, task, index):
    tag = f"bench-{condition}-{task}-{index}-{int(time.time())}"
    template, expected = TASKS[task]
    a, b = {
        "read": (WORKSPACE, ""),
        "ticket": (tag, PROJECT),
        "doc": (tag, WORKSPACE),
        "comment": (tag, TICKET),
        "invite": (tag + "@example.test", WORKSPACE),
    }[task]
    started = time.time()
    if CLIENT == "codex":
        tools, result, tokens = run_codex(template.format(a=a, b=b), URLS[condition])
        success = bool(done(task, tag, result))
        return {
            "client": "codex", "condition": condition, "task": task, "run": index, "success": success,
            "right_tool_first": bool(tools) and tools[0] == expected, "tool_calls": len(tools), "tools": tools,
            "input_tokens": tokens, "output_tokens": None, "seconds": round(time.time() - started, 1),
        }
    config = {"mcpServers": {"penfii-bench": {"type": "http", "url": URLS[condition], "headers": {"Authorization": "Bearer " + TOKEN}}}}
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
        json.dump(config, handle)
    os.chmod(handle.name, 0o600)
    try:
        process = subprocess.run(
            [CLAUDE, "-p", template.format(a=a, b=b), "--mcp-config", handle.name, "--strict-mcp-config",
             "--allowedTools", "mcp__penfii-bench__*", "--model", MODEL, "--output-format", "stream-json", "--verbose"],
            capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=300,
        )
    finally:
        os.unlink(handle.name)
    tools, result = [], {}
    for line in process.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if event.get("type") == "assistant":
            for block in event["message"]["content"]:
                if block.get("type") == "tool_use" and block["name"].startswith("mcp__penfii-bench__"):
                    tools.append(block["name"].split("__", 2)[2])
        if event.get("type") == "result":
            result = event
    usage = result.get("usage", {})
    return {
        "condition": condition, "task": task, "run": index,
        "success": bool(done(task, tag, result.get("result", ""))),
        "right_tool_first": bool(tools) and tools[0] == expected,
        "tool_calls": len(tools), "tools": tools,
        "input_tokens": usage.get("input_tokens", 0) + usage.get("cache_creation_input_tokens", 0) + usage.get("cache_read_input_tokens", 0),
        "output_tokens": usage.get("output_tokens"), "seconds": round(time.time() - started, 1),
    }


if __name__ == "__main__":
    with open(os.environ.get("BENCH_OUT", "bench-results.jsonl"), "a") as out:
        for index in range(int(sys.argv[1])):
            for task in TASKS:
                for condition in ("full", "compact"):  # interleaved, so drift hits both alike
                    row = run(condition, task, index)
                    out.write(json.dumps(row) + "\n")
                    out.flush()
                    print(json.dumps(row), flush=True)
