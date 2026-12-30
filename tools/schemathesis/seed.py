#!/usr/bin/env python3
"""Makes one object of each kind on a throwaway server and writes a copy of `openapi.json` whose path ids are pinned to
them, so that a Schemathesis run reaches the objects instead of answering 404 (PFI-312; `docs/development.md`).

    SEED_EMAIL=... SEED_PASSWORD=... [SEED_EMAIL_2=... SEED_PASSWORD_2=...] seed.py --base http://127.0.0.1:PORT --out DIR

The second account, a member of the same Workspace, gives the first one something in its Inbox and is the member that
member operations name. An OAuth request and grant need `PENFII_MCP_ENABLED=1` and `PENFII_MCP_DCR_ENABLED=1`; a Push
subscription needs a VAPID key pair on the server and its public half in `SEED_VAPID_PUBLIC`.

It writes data, so the address must be loopback. `DIR` gets `openapi.json` and `cookie` (the session, readable by the
owner only). What could not be made, and every id position left unpinned, is printed. Python 3 standard library only.
"""
import argparse
import base64
import hashlib
import json
import os
import re
import secrets
import sys
import time
import uuid
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlencode, urlparse

REPO = Path(__file__).resolve().parents[2]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)


class Api:
    def __init__(self, base):
        self.base, self.cookie, self.failed = base, "", []

    def send(self, method, path, body=None, content=None, headers=None):
        """(status, headers, parsed answer). Never retries."""
        sent = {"x-penfii-client": "1", "origin": self.base, "cookie": self.cookie, **(headers or {})}
        if method != "GET":
            sent.setdefault("idempotency-key", secrets.token_hex(16))
        data = content
        if body is not None:
            data, sent["content-type"] = json.dumps(body).encode(), "application/json"
        request = urllib.request.Request(self.base + path, data=data, headers=sent, method=method)
        try:
            response = NO_PROXY.open(request, timeout=60)
        except urllib.error.HTTPError as error:
            response = error
        text = response.read()
        try:
            value = json.loads(text) if text else {}
        except ValueError:
            value = {}
        return response.status, response.headers, value

    def make(self, method, path, body=None, **kw):
        """The answer, or None with the failure noted: the other kinds are still made."""
        if "None" in path or (body is not None and None in body.values()):
            self.failed.append(f"{method} {path}: something it needs was not made")
            return None
        status, _, value = self.send(method, path, body, **kw)
        if status >= 300:
            self.failed.append(f"{method} {path}: HTTP {status} {value.get('code')} {value.get('message')}")
            return None
        return value

    def wait_for_inbox(self, workspace_path):
        """The worker writes the notification after the comment commits."""
        for _ in range(100):
            if (self.send("GET", f"{workspace_path}/inbox")[2]).get("items"):
                return
            time.sleep(0.1)
        self.failed.append("an Inbox entry did not appear")

    def connect_app(self, ids):
        """An app that asks for access: one request left open, and one approved into a grant."""
        redirect = "http://127.0.0.1/callback"
        status, _, client = self.send("POST", "/oauth/register", {
            "client_name": "seed", "redirect_uris": [redirect], "token_endpoint_auth_method": "none"})
        if status != 201:
            self.failed.append(f"OAuth client registration: HTTP {status} (is MCP on?)")
            return

        def ask():
            digest = hashlib.sha256(secrets.token_urlsafe(48).encode()).digest()
            query = urlencode({
                "response_type": "code", "client_id": client["client_id"], "redirect_uri": redirect,
                "scope": "workspace:read", "state": "s", "resource": self.base + "/mcp",
                "code_challenge": base64.urlsafe_b64encode(digest).decode().rstrip("="),
                "code_challenge_method": "S256"})
            _, headers, _ = self.send("GET", "/oauth/authorize?" + query)
            return (headers.get("location") or "").partition("request=")[2] or None

        granted = ask()
        self.make("POST", f"/v1/oauth/requests/{granted}/decision", {"approve": True, "scopes": ["workspace:read"]})
        waiting = ask()
        if waiting:
            ids["/v1/oauth/requests/{id}"] = waiting
        grant = first(item(self.make("GET", "/v1/me/oauth-grants")), "id", "grantId")
        if grant:
            ids["/v1/me/oauth-grants/{id}"] = grant

    def sign_in(self, email, password):
        status, headers, _ = self.send("POST", "/v1/session/login", {"email": email, "password": password})
        if status != 200:
            sys.exit(f"sign-in returned HTTP {status}; stopping without a retry")
        self.cookie = "; ".join(c.split(";")[0] for c in headers.get_all("set-cookie"))


def first(value, *names):
    """The first of these fields, looking one level down too."""
    if isinstance(value, list):
        value = value[0] if value else None
    if not isinstance(value, dict):
        return None
    for name in names:
        if value.get(name) is not None:
            return value[name]
    for inner in value.values():
        if isinstance(inner, dict):
            for name in names:
                if inner.get(name) is not None:
                    return inner[name]
    return None


def item(value):
    """The first element of a list answer, whatever its field is called."""
    if isinstance(value, dict):
        value = next((v for v in value.values() if isinstance(v, list)), [])
    return value[0] if value else None


def seed(api, other=None):
    """{id position: id}. A position is the path up to and including the id's name, earlier ids written `{}`."""
    ids, make = {}, api.make
    tag = secrets.token_hex(3)

    def keep(position, value, *names):
        found = first(value, *(names or ("id",)))
        if found is not None:
            ids[position] = found
        return found

    me = keep("/v1/users/{id}", make("GET", "/v1/me"), "id", "userId")
    ws = keep("/v1/workspaces/{id}", item(make("GET", "/v1/workspaces")))
    w = f"/v1/workspaces/{ws}"
    them = me
    if other:
        them = first(other.make("GET", "/v1/me"), "id", "userId") or me
    ids["/v1/workspaces/{}/members/{user_id}"] = them

    team = keep("/v1/workspaces/{}/teams/{team_id}",
                make("POST", f"{w}/teams", {"name": f"Team {tag}", "members": [{"userId": me, "role": "MANAGER"}]}))
    ids["/v1/workspaces/{}/teams/{}/members/{user_id}"] = them
    keep("/v1/workspaces/{}/departments/{department_id}", make("POST", f"{w}/departments", {"name": f"Dept {tag}"}))
    keep("/v1/workspaces/{}/invitations/{invitation_id}",
         make("POST", f"{w}/invitations", {"email": f"qa-invite-{tag}@example.test", "role": "MEMBER"}))

    project = keep("/v1/projects/{id}",
                   make("POST", f"{w}/projects", {"name": f"Project {tag}", "teamIds": [team] if team else []}))
    ids["/v1/ws/projects/{id}"] = project
    p = f"/v1/projects/{project}"
    ids["/v1/projects/{}/grants/{user_id}"] = ids["/v1/projects/{}/members/{user_id}"] = them
    ids["/v1/projects/{}/teams/{team_id}"] = team
    flow = make("GET", f"{p}/workflow") or {}
    states = flow.get("states") or flow.get("statuses") or []
    if states:
        ids["/v1/projects/{}/workflow/states/{state_id}"] = states[-1]["id"]

    channel = keep("/v1/channels/{id}", make(
        "POST", f"{w}/channels", {"name": f"qa-{tag}", "visibility": "PUBLIC", "projectId": project}))
    ids["/v1/conversations/{id}"] = channel
    ids["/v1/channels/{}/members/{user_id}"] = them

    def upload(name):
        file = first(make("POST", f"{w}/files", {"filename": name, "byteSize": 4}), "id")
        if file is None or make("PUT", f"/v1/files/{file}/content", content=b"seed",
                                headers={"content-type": "application/octet-stream"}) is None:
            return None
        return file

    file = upload(f"seed-{tag}.txt")
    unused = upload(f"unused-{tag}.txt")
    if unused:
        ids["/v1/files/{id}"] = unused

    message = keep("/v1/messages/{id}", make(
        "POST", f"/v1/conversations/{channel}/messages", {"bodyMd": "seed", "fileIds": [file] if file else []}))
    sent = make("GET", f"/v1/conversations/{channel}/messages") or {}
    keep("/v1/attachments/{id}", item(first(item(sent), "attachments")))
    ids["/v1/threads/{rootId}"] = ids["/v1/conversations/{}/messages/{message_id}"] = message
    make("POST", f"/v1/conversations/{channel}/messages", {"bodyMd": "reply", "threadRootId": message})

    label_group = keep("/v1/label-groups/{id}", make("POST", f"{p}/label-groups", {"name": f"Group {tag}"}))
    keep("/v1/labels/{id}", make("POST", f"{p}/labels", {"name": f"label-{tag}"}))
    del label_group
    sprint = keep("/v1/sprints/{id}", make(
        "POST", f"{p}/sprints", {"name": f"Sprint {tag}", "startsOn": "2026-11-02", "endsOn": "2026-11-13"}))
    keep("/v1/milestones/{id}", make("POST", f"{p}/milestones", {"name": f"Milestone {tag}"}))
    keep("/v1/views/{id}", make("POST", f"{p}/views", {"name": f"View {tag}"}))
    keep("/v1/ticket-templates/{id}", make("POST", f"{p}/ticket-templates", {"name": f"Template {tag}"}))

    def ticket(title):
        made = make("POST", f"{p}/tickets", {"title": title, "hierarchyKind": "TASK", "descriptionMd": "seed",
                                             "channelId": channel})
        return first(made, "id"), first(made, "key"), made

    main, key, _ = ticket("Seed ticket")
    before, _, _ = ticket("Seed predecessor")
    if main:
        ids["/v1/tickets/{id}"] = main
        ids["/v1/workspaces/{}/tickets/by-key/{key}"] = key
        ids["/v1/tickets/{}/revisions/{revision_no}"] = 1
    t = f"/v1/tickets/{main}"
    if sprint:
        make("POST", f"{t}/commands/assign-sprint", {"sprintId": sprint})
    keep("/v1/tickets/{}/comments/{commentId}", make("POST", f"{t}/comments", {"bodyMd": "seed"}))
    edges = make("POST", f"{t}/dependencies", {"predecessorId": before}) or {}
    keep("/v1/dependencies/{id}", item(edges.get("blockedBy")))
    make("POST", f"{t}/watchers", {"userId": me})
    ids["/v1/tickets/{}/watchers/{userId}"] = me
    attached = upload(f"attach-{tag}.txt")
    if attached:
        keep("/v1/tickets/{}/attachments/{attachmentId}",
             make("POST", f"{t}/attachments", {"fileId": attached}))

    elsewhere = make("POST", f"{w}/projects", {"name": f"Mirror {tag}", "teamIds": []})
    flow_there = make("GET", f"/v1/projects/{first(elsewhere, 'id')}/workflow") or {}
    states_there = flow_there.get("states") or flow_there.get("statuses") or []
    if states_there:
        keep("/v1/tickets/{}/mirrors/{mirror_id}", make(
            "POST", f"{t}/mirrors", {"projectId": first(elsewhere, "id"), "statusId": states_there[0]["id"]}), "id",
            "projectId")

    doc = keep("/v1/docs/{id}", make(
        "POST", f"{w}/docs", {"title": f"Doc {tag}", "visibility": "WORKSPACE", "contentMd": "seed"}))
    ids["/v1/ws/docs/{id}"] = doc
    keep("/v1/docs/{}/comments/{commentId}", make("POST", f"/v1/docs/{doc}/comments", {"bodyMd": "seed"}))
    if make("POST", f"/v1/docs/{doc}/versions", {"expectedRevisionNo": 1}) is not None:
        ids["/v1/docs/{}/versions/{versionNo}"] = 1
    keep("/v1/workspaces/{}/doc-templates/{templateId}",
         make("POST", f"{w}/doc-templates", {"name": f"Doc template {tag}", "fromDocId": doc}))

    keep("/v1/favorite-folders/{id}", make("POST", f"{w}/favorite-folders", {"name": f"Folder {tag}"}))
    make("PUT", f"{w}/favorites", {"kind": "PROJECT", "targetId": project})
    ids["/v1/workspaces/{}/favorites/{kind}"] = "PROJECT"
    ids["/v1/workspaces/{}/favorites/{}/{target_id}"] = project
    make("POST", "/v1/recent-visits", {"kind": "TICKET", "targetId": main})
    ids["/v1/workspaces/{}/recent-visits/{kind}"] = "TICKET"
    ids["/v1/workspaces/{}/recent-visits/{}/{target_id}"] = main
    keep("/v1/later/{id}", make("POST", f"{w}/later", {"kind": "TICKET", "targetId": main}))
    keep("/v1/pins/{id}", item((make("POST", f"{p}/pins", {"ticketId": main}) or {}).get("pins")))
    draft = make("PUT", "/v1/drafts", {"contextKind": "CHANNEL_COMPOSE", "contextId": channel,
                                       "generation": str(uuid.uuid4()),
                                       "payload": {"schemaVersion": 2, "body": "seed"}})
    keep("/v1/drafts/{id}", draft)
    hook = make("POST", f"/v1/channels/{channel}/webhooks",
                {"name": f"hook-{tag}", "authMode": "URL_SECRET", "displayName": "Seed"}) or {}
    keep("/v1/webhooks/{id}", hook.get("webhook"))
    keep("/v1/hooks/{token}", hook, "secret")

    templates = (make("GET", f"/v1/automation/templates?workspaceId={ws}&projectId={project}") or {}).get("templates")
    manual = next((t for t in templates or [] if t.get("triggerKind") == "MANUAL"), item(templates))
    template = keep("/v1/automation/templates/{id}", manual)
    make("POST", f"/v1/automation/templates/{template}/create", {"workspaceId": ws, "projectId": project})
    rules = make("GET", f"{w}/automation/rules?projectId={project}") or {}
    rule = keep("/v1/automation/rules/{id}", item(rules), "id", "ruleId")
    if rule:
        ids["/v1/automation/rules/{}/versions/{versionNo}"] = 1
        checked = make("POST", f"/v1/automation/rules/{rule}/validate", {}) or {}
        make("POST", f"/v1/automation/rules/{rule}/activate", {"confirmScopeHash": checked.get("scopeHash")})
        make("POST", f"/v1/automation/rules/{rule}/run",
             {"requestId": str(uuid.uuid4()), "ticketIds": [main] if main else [], "inputs": {"note": "seed"}})
    runs = (make("GET", f"/v1/automation/rules/{rule}/runs") or {}).get("runs")
    keep("/v1/automation/runs/{id}", item(runs))

    if other and them != me:
        make("PUT", f"{p}/grants/{them}", {"role": "EDITOR"})
        other.make("POST", f"{t}/comments", {"bodyMd": "a comment on your ticket"})
        api.wait_for_inbox(w)
    keep("/v1/inbox/{id}", item((make("GET", f"{w}/inbox") or {}).get("items")))
    public = os.environ.get("SEED_VAPID_PUBLIC")
    if public:
        keys = {"p256dh": public, "auth": base64.urlsafe_b64encode(secrets.token_bytes(16)).decode().rstrip("=")}
        keep("/v1/me/push-subscriptions/{id}", make(
            "POST", "/v1/me/push-subscriptions",
            {"endpoint": f"https://fcm.googleapis.com/fcm/send/{tag}", "keys": keys}))
    api.connect_app(ids)
    keep("/v1/me/sessions/{id}", item(make("GET", "/v1/me/sessions")))
    ids["/v1/auth/{provider}"] = ids["/v1/me/reauth/{provider}"] = ids["/v1/me/identities/{provider}"] = "google"
    return ids


def pin(spec, ids):
    """Gives every path parameter whose position has an id that one value. Returns the positions left open."""
    unpinned = set()
    for path, item_ in spec["paths"].items():
        values = {}
        for match in re.finditer(r"\{(\w+)\}", path):
            position = re.sub(r"\{\w+\}", "{}", path[: match.start()]) + "{" + match.group(1) + "}"
            if position in ids:
                values[match.group(1)] = ids[position]
            elif position == "/v1/inbox/{}/commands/{command}":
                continue
            elif not position.endswith("/{command}"):
                unpinned.add(position)

        def resolve(parameter):
            while "$ref" in parameter:
                parameter = spec["components"]["parameters"][parameter["$ref"].split("/")[-1]]
            if parameter.get("in") != "path" or parameter["name"] not in values:
                return parameter
            value = values[parameter["name"]]
            schema = {"type": "integer" if isinstance(value, int) else "string", "enum": [value]}
            return dict(parameter, schema=schema)

        for name, operation in item_.items():
            if name == "parameters":
                item_[name] = [resolve(x) for x in operation]
            elif isinstance(operation, dict) and "parameters" in operation:
                operation["parameters"] = [resolve(x) for x in operation["parameters"]]
    return sorted(unpinned)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base", required=True)
    parser.add_argument("--out", required=True, type=Path)
    args = parser.parse_args()
    if urlparse(args.base).hostname not in ("127.0.0.1", "localhost", "::1"):
        sys.exit(f"refusing {args.base}: this writes data, only a loopback server is allowed")
    api = Api(args.base.rstrip("/"))
    api.sign_in(os.environ["SEED_EMAIL"], os.environ["SEED_PASSWORD"])
    other = None
    if os.environ.get("SEED_EMAIL_2"):
        other = Api(api.base)
        other.sign_in(os.environ["SEED_EMAIL_2"], os.environ["SEED_PASSWORD_2"])
        other.failed = api.failed
    ids = seed(api, other)
    spec = json.loads((REPO / "server/api/openapi.json").read_text())
    unpinned = pin(spec, ids)
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "openapi.json").write_text(json.dumps(spec))
    cookie = args.out / "cookie"
    cookie.touch(mode=0o600)
    cookie.write_text(api.cookie)
    print(f"pinned {len(ids)} id positions")
    for line in api.failed:
        print("not made:", line)
    for position in unpinned:
        print("unpinned:", position)


if __name__ == "__main__":
    main()
