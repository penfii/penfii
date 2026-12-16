#!/usr/bin/env python3
"""Measure the response sizes of body reads on v0.5.4 and on this checkout, over the same data (PFI-103).

The rehearsal's v0.5.4 fixtures are seeded through the v0.5.4 API, the reads below are measured, the same database
is upgraded with this checkout's `admin-cli migrate`, and the reads are measured again. Sizes are the bytes of the
response body as the server sends it without compression; MCP sizes are the whole JSON-RPC answer of tools/call.
Uses the same disposable loopback services as v054.py.
"""

import argparse
from contextlib import ExitStack
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import signal
import subprocess
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request

from seed_v054 import seed
from v054 import LEGACY, Http, Rehearsal, build, output, require, run, wait_for, ROOT

SCOPES = ["workspace:read", "doc:read", "ticket:read", "conversation:read", "search:read"]
CALLBACK = "http://127.0.0.1:9/callback"


class Measured(Rehearsal):
    """The rehearsal's services, with the MCP gateway and its client registration turned on."""

    def env(self, db, storage=None, search=True):
        env = super().env(db, storage, search)
        env.update(PENFII_MCP_ENABLED="1", PENFII_MCP_DCR_ENABLED="1")
        return env


def raw(http, method, path, body=None, headers=None, form=None):
    """A request whose status, headers and exact body bytes are returned (no redirect is followed)."""
    head = {"X-Penfii-Client": "1", "Origin": http.origin, "Accept-Encoding": "identity", **(headers or {})}
    data = None
    if form is not None:
        head["Content-Type"] = "application/x-www-form-urlencoded"
        data = urlencode(form).encode()
    elif body is not None:
        head["Content-Type"] = "application/json"
        data = json.dumps(body).encode()
    try:
        response = http.client.open(Request(http.origin + path, data=data, headers=head, method=method), timeout=30)
    except HTTPError as error:
        response = error
    with response:
        return response.status, response.headers, response.read()


def mcp_token(http):
    """An access token for `SCOPES`, approved by the person signed in on `http` (dynamic registration + PKCE)."""
    status, _, body = raw(http, "POST", "/oauth/register", {
        "client_name": "qa-api-size", "redirect_uris": [CALLBACK], "token_endpoint_auth_method": "none",
    })
    require(status == 201, f"client registration answered {status}: {body[:200]!r}")
    client = json.loads(body)["client_id"]
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    query = urlencode({
        "response_type": "code", "client_id": client, "redirect_uri": CALLBACK, "scope": " ".join(SCOPES),
        "state": "qa", "code_challenge": challenge, "code_challenge_method": "S256",
    })
    status, headers, body = raw(http, "GET", f"/oauth/authorize?{query}")
    require(status == 302, f"authorize answered {status}: {body[:200]!r}")
    request_id = parse_qs(urlparse(headers["Location"]).query)["request"][0]
    status, _, body = raw(http, "POST", f"/v1/oauth/requests/{request_id}/decision",
                          {"approve": True, "scopes": SCOPES})
    require(status == 200, f"consent answered {status}: {body[:200]!r}")
    code = parse_qs(urlparse(json.loads(body)["redirectTo"]).query)["code"][0]
    status, _, body = raw(http, "POST", "/oauth/token", form={
        "grant_type": "authorization_code", "code": code, "redirect_uri": CALLBACK,
        "client_id": client, "code_verifier": verifier,
    })
    require(status == 200, f"token answered {status}: {body[:200]!r}")
    return json.loads(body)["access_token"]


def reads(workspace, fixture):
    """(label, HTTP path) and (label, MCP tool, arguments) of every read measured."""
    http = [
        ("Doc page: GET /v1/docs/{id}", f"/v1/docs/{fixture.page}"),
        ("Doc comments: GET /v1/docs/{id}/comments", f"/v1/docs/{fixture.page}/comments"),
        ("Ticket: GET /v1/tickets/{id}", f"/v1/tickets/{fixture.ticket}"),
        ("Ticket comments: GET /v1/tickets/{id}/comments", f"/v1/tickets/{fixture.ticket}/comments"),
        ("Messages: GET /v1/conversations/{id}/messages", f"/v1/conversations/{fixture.channel}/messages"),
        ("Thread: GET /v1/messages/{id}/thread", f"/v1/messages/{fixture.root}/thread"),
        ("Search, Docs (quartzheading)", f"/v1/workspaces/{workspace}/search?q=quartzheading&kind=doc"),
        ("Search, Tickets (quartzdescription)", f"/v1/workspaces/{workspace}/search?q=quartzdescription&kind=ticket"),
        ("Search, messages (quartzmessageafter)",
         f"/v1/workspaces/{workspace}/search?q=quartzmessageafter&kind=message"),
        ("Search, all kinds (qa-upgrade)", f"/v1/workspaces/{workspace}/search?q=qa-upgrade"),
    ]
    mcp = [
        ("doc_get", "doc_get", {"docId": fixture.page}),
        ("doc_comment_list", "doc_comment_list", {"docId": fixture.page}),
        ("ticket_get", "ticket_get", {"ticketId": fixture.ticket}),
        ("ticket_comments_list", "ticket_comments_list", {"ticketId": fixture.ticket}),
        ("message_list", "message_list", {"conversationId": fixture.channel}),
        ("thread_messages_list", "thread_messages_list", {"messageId": fixture.root}),
        ("search (quartzheading)", "search", {"workspaceId": workspace, "query": "quartzheading"}),
        ("search (qa-upgrade)", "search", {"workspaceId": workspace, "query": "qa-upgrade"}),
    ]
    return http, mcp


def measure(http, token, workspace, fixture, dump=None):
    """Bytes per read; with `dump`, each body is also written there (to see what changed)."""
    sizes = {}
    paths, tools = reads(workspace, fixture)
    for label, path in paths:
        status, _, body = raw(http, "GET", path)
        require(status == 200, f"{label} answered {status}: {body[:200]!r}")
        require("/search?" not in path or json.loads(body)["results"], f"{label} found nothing")
        sizes["HTTP " + label] = len(body)
        if dump:
            (dump / f"http-{len(sizes):02}.json").write_bytes(body)
    for number, (label, tool, arguments) in enumerate(tools, 1):
        status, _, body = raw(http, "POST", "/mcp", {
            "jsonrpc": "2.0", "id": number, "method": "tools/call",
            "params": {"name": tool, "arguments": arguments, "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": {"name": "qa-api-size", "version": "1"},
                "io.modelcontextprotocol/clientCapabilities": {},
            }},
        }, headers={
            "Authorization": f"Bearer {token}", "Accept": "application/json, text/event-stream",
            "Mcp-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": tool,
        })
        answer = json.loads(body) if status == 200 else {}
        require(status == 200 and answer.get("result", {}).get("isError") is False,
                f"MCP {label} answered {status}: {body[:300]!r}")
        sizes["MCP " + label] = len(body)
        if dump:
            (dump / f"mcp-{len(sizes):02}.json").write_bytes(body)
    return sizes


def searchable(api, workspace):
    def ready():
        for kind, word in (("doc", "quartzheading"), ("ticket", "quartzdescription"),
                           ("message", "quartzmessageafter")):
            if not api("GET", f"/v1/workspaces/{workspace}/search?q={word}&kind={kind}")["results"]:
                return False
        return True
    return ready


def compare(work, legacy, candidate, dump=None):
    work.search.request("GET", "/")
    work.cleanup.callback(work.remove_search_data)
    work.create_roles()
    work.make_db(work.db)
    work.provision(legacy, work.db)
    work.cli(legacy, work.db, "migrate")
    owner = work.account(legacy, "bootstrap", "--email", work.owner_email,
                         "--display-name", "qa-upgrade-owner", "--workspace-name", work.name,
                         "--time-zone", "UTC")
    workspace = owner["workspace_id"]
    member = work.account(legacy, "create-user", "--email", work.member_email,
                          "--display-name", "qa-upgrade-member", "--workspace", workspace)["user_id"]
    _, storage = work.storage("source")
    with work.server(legacy, work.db, storage, "v054"):
        api = work.login(work.owner_email)
        fixture = seed(api, workspace, owner["user_id"], member)
        work.drain()
        wait_for("v0.5.4 search", searchable(api, workspace), timeout=120)
        http = Http(work.origin)
        http.request("POST", "/v1/session/login", {"email": work.owner_email, "password": work.password})
        before = measure(http, mcp_token(http), workspace, fixture, dump and made(dump / "v054"))
    print(work.cli(candidate, work.db, "migrate"), flush=True)
    with work.server(candidate, work.db, storage, "upgraded"):
        print(work.cli(candidate, work.db, "search-reindex"), flush=True)
        api = work.login(work.owner_email)
        wait_for("upgraded search", searchable(api, workspace), timeout=120)
        http = Http(work.origin)
        http.request("POST", "/v1/session/login", {"email": work.owner_email, "password": work.password})
        after = measure(http, mcp_token(http), workspace, fixture, dump and made(dump / "candidate"))
    return before, after


def made(directory):
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def table(before, after):
    lines = ["| Read | v0.5.4 (bytes) | candidate (bytes) | change |", "|---|---:|---:|---:|"]
    for key in before:
        old, new = before[key], after[key]
        lines.append(f"| {key} | {old} | {new} | {new - old:+d} ({(new - old) / old:+.1%}) |")
    old, new = sum(before.values()), sum(after.values())
    lines.append(f"| **Total** | {old} | {new} | {new - old:+d} ({(new - old) / old:+.1%}) |")
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pg-port", type=int, required=True, help="Loopback PostgreSQL test port")
    parser.add_argument("--pg-user", default="penfii", help="Test PostgreSQL administrator")
    parser.add_argument("--search-port", type=int, required=True, help="Loopback OpenSearch test port")
    parser.add_argument("--legacy-bin-dir", type=Path, help="Reuse binaries built from pinned v0.5.4")
    parser.add_argument("--candidate-bin-dir", type=Path, help="Reuse binaries built from this checkout")
    parser.add_argument("--json", type=Path, help="Also write the sizes to this file")
    parser.add_argument("--dump", type=Path, help="Write every measured body under this directory")
    args = parser.parse_args()
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: signal.raise_signal(signal.SIGINT))
    with tempfile.TemporaryDirectory(prefix="qa-pfi103-size-") as directory, ExitStack() as cleanup:
        scratch = Path(directory)
        legacy = args.legacy_bin_dir
        if legacy is None:
            tree = scratch / "v054"
            run("git", "worktree", "add", "--detach", tree, LEGACY)
            cleanup.callback(run, "git", "worktree", "remove", tree)
            legacy = build(tree, scratch / "legacy-target")
        candidate = args.candidate_bin_dir or build(ROOT, ROOT / "server/target")
        legacy, candidate = legacy.resolve(), candidate.resolve()
        if args.legacy_bin_dir is not None:
            require(b"content_md" not in (legacy / "admin-cli").read_bytes(),
                    "Legacy binary must be built from v0.5.4, before the Markdown conversion")
        print(f"Legacy source {LEGACY}, candidate checkout {output('git', 'rev-parse', 'HEAD')}", flush=True)
        before, after = compare(Measured(args, scratch, cleanup), legacy, candidate, args.dump)
        print(table(before, after))
        if args.json:
            args.json.write_text(json.dumps({"v054": before, "candidate": after}, indent=1) + "\n")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, subprocess.SubprocessError, URLError) as error:
        raise SystemExit(f"FAIL: {error}") from None
