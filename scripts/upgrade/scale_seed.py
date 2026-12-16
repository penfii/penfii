"""Bulk synthetic data for the upgrade rehearsal at scale (PFI-111), written through the v0.5.4 HTTP API.

Everything is derived from a fixed seed, so a run can be repeated and compared: the same seed and profile make the same
titles, bodies, shapes and order of operations (identifiers and timestamps are the server's). Each body carries a word
`zq<seed><kind><n>` that the rehearsal finds again, in the Markdown of the same row, after the upgrade.
"""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import random
import threading
import time
import uuid

from seed_v054 import block, document, inline, paragraph, richtext

# Counts per profile. `full` is of the order of the PFI-081 measurement (about 20,000 Docs); the 2 M events of that
# measurement are not reproduced (the events here are those the writes make). `receipts` are rows in penfii.commands.
PROFILES = {
    "smoke": dict(projects=2, docs=60, doc_extra_saves=20, doc_versions=10, doc_comments=40, tickets=60,
                  ticket_patches=20, ticket_comments=60, channels=2, messages=200, edits=10, deletes=10,
                  small_files=6, big_files=1, big_bytes=3_000_000, receipts=3000, mixed_trees=4, people=3),
    "mid": dict(projects=6, docs=2000, doc_extra_saves=800, doc_versions=400, doc_comments=2000, tickets=3000,
                ticket_patches=1000, ticket_comments=6000, channels=8, messages=12000, edits=600, deletes=600,
                small_files=150, big_files=4, big_bytes=8_000_000, receipts=60000, mixed_trees=30, people=20),
    "full": dict(projects=12, docs=20000, doc_extra_saves=8000, doc_versions=4000, doc_comments=20000,
                 tickets=20000, ticket_patches=7000, ticket_comments=40000, channels=20, messages=100000,
                 edits=5000, deletes=5000, small_files=1500, big_files=12, big_bytes=30_000_000,
                 receipts=300000, mixed_trees=200, people=100),
}


class Bulk:
    def __init__(self, login, workspace, owner, member, profile, seed):
        self.login = login
        self.workspace = workspace
        self.owner = owner
        self.member = member
        self.p = profile
        self.seed = seed
        self.shared = None
        # v0.5.4 takes a Project's row lock with FOR UPDATE: two writers in one Project can deadlock (fixed in 0.6, PFI-070).
        # The seeder therefore writes one Project at a time and spreads its workers across Projects.
        self.project_locks = {}
        self.lock = threading.Lock()
        self.files = {}  # file id -> (sha256, byte size)
        self.docs = []
        self.tickets = []
        self.channels = []
        self.projects = []
        self.counts = {}

    def api(self):
        # One signed-in session shared by every worker: sign-in is rate limited, requests are not.
        with self.lock:
            if self.shared is None:
                self.shared = self.login()
        shared = self.shared

        def call(*args, **kwargs):
            # v0.5.4 answers 503 db_unavailable when its small connection pool is busy: wait and ask again.
            for attempt in range(25):
                try:
                    return shared(*args, **kwargs)
                except RuntimeError as error:
                    # 503 (deadlock, pool) and 500 (a 30 s statement timeout under load on a shared machine) both roll the
                    # request back: it is asked again. A request that never completes is an error after 25 tries.
                    if ("503" not in str(error) and "HTTP 500" not in str(error)) or attempt == 24:
                        raise
                    self.count("503/500 retries")
                    time.sleep(min(5, 0.2 * (attempt + 1)))
        return call

    def project_lock(self, project):
        with self.lock:
            return self.project_locks.setdefault(project, threading.Lock())

    def count(self, name, number=1):
        with self.lock:
            self.counts[name] = self.counts.get(name, 0) + number

    def word(self, kind, n):
        # One term of 14 letters taken from a hash: the analyzer keeps it whole (a letter-digit mix is split) and no two
        # words are alike, so search (which also matches near terms) has exactly one best hit for each.
        digest = hashlib.sha256(f"{self.seed}/{kind}/{n}".encode()).digest()
        return "zq" + "".join(chr(97 + byte % 26) for byte in digest[:14])

    def rng(self, kind, n):
        return random.Random(f"{self.seed}/{kind}/{n}")

    def text(self, rng, words):
        vocabulary = ("room", "plan", "review", "budget", "schedule", "release", "customer", "notes", "design",
                      "회의", "일정", "검토", "예산", "릴리스", "고객", "정리", "품질", "확인")
        return " ".join(rng.choice(vocabulary) for _ in range(words))

    def doc_body(self, kind, n):
        """Blocks of every shape the converter handles: headings, lists, check items, tables, code, references."""
        rng = self.rng(kind, n)
        blocks = [block("heading", [inline(f"{self.word(kind, n)} {self.text(rng, 3)}")], level=rng.randint(1, 3))]
        for i in range(rng.randint(1, 6)):
            shape = rng.choice(("paragraph", "bullet", "number", "check", "code", "table", "styled"))
            line = self.text(rng, rng.randint(3, 25))
            if shape == "paragraph":
                blocks.append(paragraph(line))
            elif shape == "bullet":
                blocks.append(block("bulletListItem", [inline(line)]))
            elif shape == "number":
                blocks.append(block("numberedListItem", [inline(line)]))
            elif shape == "check":
                blocks.append(block("checkListItem", [inline(line)], checked=bool(rng.getrandbits(1))))
            elif shape == "code":
                blocks.append(block("codeBlock", [inline(f"let x{i} = {rng.randint(0, 99)};")], language="rust"))
            elif shape == "styled":
                blocks.append(block("paragraph", [inline(line, bold=True), inline(" "),
                                                  inline("color", textColor="red", underline=True)]))
            else:
                blocks.append(block("table", {"type": "tableContent", "rows": [
                    {"cells": [[inline(f"a|{i}")], [inline(line[:20])]]},
                    {"cells": [[inline("b")], [inline("*c*")]]},
                ]}))
        return document(*blocks)

    def run(self, label, count, action, workers):
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for _ in pool.map(action, range(count)):
                pass
        self.count(label, count)

    def seed_all(self, workers=12):
        ws = f"/v1/workspaces/{self.workspace}"
        api = self.api()
        p = self.p
        for i in range(p["projects"]):
            self.projects.append(api("POST", f"{ws}/projects", {"name": f"qa-scale-project-{i:02d}", "teamIds": []})["id"])
        for i in range(p["channels"]):
            self.channels.append(api("POST", f"{ws}/channels", {
                "name": f"qa-scale-channel-{i:02d}", "visibility": "PUBLIC"})["id"])
        self.count("projects", p["projects"])
        self.count("channels", p["channels"])

        # Docs: a tree (each page under a random earlier page of its group), some restricted, some in a Project.
        def make_doc(n):
            rng = self.rng("doc", n)
            body = {"title": f"qa-scale-doc-{n:06d} {self.text(rng, 2)}",
                    "visibility": "RESTRICTED" if rng.random() < 0.05 else "WORKSPACE",
                    "content": self.doc_body("d", n)}
            if body["visibility"] == "RESTRICTED":
                body["participants"] = []
            with self.lock:
                if self.docs and rng.random() < 0.6:
                    body["parentId"] = rng.choice(self.docs)[0]
            if rng.random() < 0.3 and "parentId" not in body:
                body["projectId"] = rng.choice(self.projects)
            with self.project_lock(body.get("projectId")):
                page = self.api()("POST", f"{ws}/docs", body)
            with self.lock:
                self.docs.append((page["id"], page["revisionNo"], body["title"]))
        self.run("docs", p["docs"], make_doc, workers)

        # One writer per page keeps each page's revision chain valid.
        extra = min(p["doc_extra_saves"], len(self.docs))
        for n in range(extra):
            doc, revision, title = self.docs[n]
            self.api()("PUT", f"/v1/docs/{doc}/content", {
                "expectedRevisionNo": revision, "title": title, "content": self.doc_body("e", n)})
            self.docs[n] = (doc, revision + 1, title)
        self.count("doc saves", extra)
        for n in range(min(p["doc_versions"], len(self.docs))):
            doc, revision, _ = self.docs[n]
            self.api()("POST", f"/v1/docs/{doc}/versions", {"expectedRevisionNo": revision})
        self.count("doc versions", min(p["doc_versions"], len(self.docs)))

        def doc_comment(n):
            doc = self.rng("dc", n).choice(self.docs)[0]
            self.api()("POST", f"/v1/docs/{doc}/comments", {"body": richtext(f"{self.word('c', n)} {self.text(self.rng('dc', n), 8)}")})
        self.run("doc comments", p["doc_comments"], doc_comment, workers)

        def make_ticket(n):
            rng = self.rng("ticket", n)
            project = self.projects[n % len(self.projects)]
            with self.project_lock(project):
                ticket = self.api()("POST", f"/v1/projects/{project}/tickets", {
                    "title": f"qa-scale-ticket-{n:06d} {self.text(rng, 3)}", "hierarchyKind": "TASK",
                    "priority": rng.choice(("LOW", "MEDIUM", "HIGH")),
                    "description": self.doc_body("t", n)})
            with self.lock:
                self.tickets.append((ticket["id"], ticket["revisionNo"], project))
        self.run("tickets", p["tickets"], make_ticket, workers)
        for n in range(min(p["ticket_patches"], len(self.tickets))):
            ticket, revision, project = self.tickets[n]
            self.api()("PATCH", f"/v1/tickets/{ticket}", {
                "expectedRevision": revision, "description": self.doc_body("u", n)})
        self.count("ticket edits", min(p["ticket_patches"], len(self.tickets)))

        def ticket_comment(n):
            ticket, _, project = self.rng("tc", n).choice(self.tickets)
            with self.project_lock(project):
                self.api()("POST", f"/v1/tickets/{ticket}/comments", {"body": richtext(f"{self.word('k', n)} {self.text(self.rng('tc', n), 8)}")})
        self.run("ticket comments", p["ticket_comments"], ticket_comment, workers)

        sent = []

        def send(n):
            rng = self.rng("msg", n)
            channel = self.channels[n % len(self.channels)]
            fields = {"bodySchemaVersion": 1, "body": richtext(f"{self.word('m', n)} {self.text(rng, rng.randint(2, 30))}")}
            if rng.random() < 0.05:
                fields["body"] = richtext(f"{self.word('m', n)} ", {"type": "mention", "attrs": {
                    "occurrenceId": str(uuid.uuid4()), "kind": "USER", "userId": self.member}})
            with self.lock:
                if sent and rng.random() < 0.1:
                    root = rng.choice(sent)
                    fields.update(threadRootId=root[1], replyToId=root[1]) if root[0] == channel else None
            message = self.api()("POST", f"/v1/conversations/{channel}/messages", fields)
            with self.lock:
                if "threadRootId" not in fields:
                    sent.append((channel, message["id"]))
        self.run("messages", p["messages"], send, workers)
        for n in range(min(p["edits"], len(sent))):
            self.api()("PATCH", f"/v1/messages/{sent[n][1]}", {
                "expectedVersion": 1, "body": richtext(f"{self.word('x', n)} edited")})
        self.count("message edits", min(p["edits"], len(sent)))
        for n in range(p["edits"], min(p["edits"] + p["deletes"], len(sent))):
            self.api()("DELETE", f"/v1/messages/{sent[n][1]}")
        self.count("message deletes", min(p["deletes"], max(0, len(sent) - p["edits"])))

        # Files: small ones attached to Docs, a few big ones (bytes derived from the seed, hashed here).
        def upload(n, size):
            rng = self.rng("file", n)
            digest = hashlib.sha256(f"{self.seed}/{n}".encode()).digest()
            data = (digest * ((size or 500) // 32 + 1))[:size or rng.randint(1, 500)]
            api = self.api()
            fid = api("POST", f"{ws}/files", {"filename": f"qa-scale-{n:05d}.bin", "byteSize": len(data)})["id"]
            api("PUT", f"/v1/files/{fid}/content", data)
            with self.lock:
                self.files[fid] = (hashlib.sha256(data).hexdigest(), len(data))
            return fid
        for n in range(p["small_files"]):
            fid = upload(n, 0)
            doc = self.docs[n % len(self.docs)][0]
            self.api()("POST", f"/v1/docs/{doc}/files", {"fileId": fid})
        for n in range(p["big_files"]):
            upload(100000 + n, p["big_bytes"] + n * 4099)
        self.count("files", p["small_files"] + p["big_files"])
        return self.counts
