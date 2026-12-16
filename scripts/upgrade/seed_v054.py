"""Legacy fixtures written solely through the v0.5.4 HTTP API."""

from dataclasses import dataclass
import time
import uuid


def inline(text, **styles):
    return {"type": "text", "text": text, "styles": styles}


def block(kind, content=None, **props):
    row = {"id": str(uuid.uuid4()), "type": kind, "props": props, "children": []}
    if content is not None:
        row["content"] = content
    return row


def document(*blocks):
    return {"schema": "penfii.doc", "version": 1, "blocks": blocks}


def paragraph(text):
    return block("paragraph", [inline(text)])


def richtext(text="", *nodes):
    content = ([{"type": "text", "text": text}] if text else []) + list(nodes)
    return {"type": "doc", "content": [{"type": "paragraph", "content": content}]}


@dataclass
class Fixture:
    page: str
    target: str
    restricted: str
    ticket: str
    channel: str
    root: str
    reply: str
    dm: str
    gone: str
    deleted_page: str
    webhook: str
    files: dict
    deleted_comment: str
    marked_comment: str
    widget_comment: str


# PFI-106: short fields that were plain text. Typed before the release with Markdown characters in them, each must read back
# literally after `migrate` (written as its escaped form, once). (field, plain text, text after the upgrade)
SHORT_TEXT = {
    "sprint goal": ("*ship* it_now", "\\*ship\\* it\\_now"),
    "milestone description": ("# plan *B*", "\\# plan \\*B\\*"),
    "team description": ("# team *note*", "\\# team \\*note\\*"),
    "channel description": ("a_b *c*", "a\\_b \\*c\\*"),
    "status reason": ("*plain* reason_", "\\*plain\\* reason\\_"),
}


def seed(api, workspace, owner, member):
    ws = f"/v1/workspaces/{workspace}"
    team = api("POST", f"{ws}/teams", {
        "name": "qa-upgrade-team", "members": [{"userId": owner, "role": "MANAGER"}],
        "description": SHORT_TEXT["team description"][0],
    })["id"]
    project = api("POST", f"{ws}/projects", {
        "name": "qa-upgrade-project", "teamIds": [team],
    })["id"]
    ticket = api("POST", f"/v1/projects/{project}/tickets", {
        "title": "qa-upgrade-ticket", "hierarchyKind": "TASK",
        "description": document(paragraph("quartzrevision")),
    })
    tid = ticket["id"]
    api("POST", f"/v1/projects/{project}/sprints", {
        "name": "qa-upgrade-sprint", "goal": SHORT_TEXT["sprint goal"][0],
        "startsOn": "2026-11-23", "endsOn": "2026-12-04",
    })
    api("POST", f"/v1/projects/{project}/milestones", {
        "name": "qa-upgrade-milestone", "description": SHORT_TEXT["milestone description"][0],
    })
    api("PATCH", f"/v1/tickets/{tid}", {
        "expectedRevision": ticket["revisionNo"],
        "description": document(paragraph("quartzdescription")),
    })
    workflow = api("GET", f"/v1/projects/{project}/workflow")
    done = next(state["id"] for state in workflow["states"] if state["category"] == "DONE")
    api("POST", f"/v1/tickets/{tid}/commands/change-status", {
        "expectedRevision": ticket["revisionNo"] + 1, "statusId": done,
    })
    api("POST", f"/v1/tickets/{tid}/comments", {"body": richtext("quartzcomment")})

    def comment(body):
        return api("POST", f"/v1/tickets/{tid}/comments", {"body": body})["id"]

    # What else v0.5.4 kept as a comment (PFI-151): a deleted one (its body becomes `{}`), a block document (the API took any
    # object), bold text around code, and a node no editor of v0.5.4 knew.
    deleted_comment = comment(richtext("quartzdeletedcomment"))
    api("DELETE", f"/v1/tickets/{tid}/comments/{deleted_comment}")
    comment(document(paragraph("quartzblockcomment"), block("codeBlock", [inline("quartzblockcode")], language="text")))

    def marked(text, *marks):
        return {"type": "text", "text": text, "marks": [{"type": mark} for mark in marks]}

    marked_comment = comment({"type": "doc", "content": [{"type": "paragraph", "content": [
        marked("quartzbold ", "bold"), marked("quartzcodeword", "bold", "code"), marked(", quartzend", "bold")]}]})
    widget_comment = comment({"type": "doc", "content": [
        {"type": "legacyWidget", "attrs": {"label": "quartzwidget"}, "content": []}]})

    def page(title, text, visibility="WORKSPACE"):
        return api("POST", f"{ws}/docs", {
            "title": title, "visibility": visibility, "content": document(paragraph(text)),
        })

    target = page("qa-upgrade-target", "quartztarget")["id"]
    restricted = page("qa-upgrade-restricted", "quartzprivate", "RESTRICTED")["id"]
    deleted = page("qa-upgrade-trash", "quartzdeleted")["id"]
    api("DELETE", f"/v1/docs/{deleted}")
    original = page("qa-upgrade-page", "quartzpagebefore")
    did = original["id"]

    files = {}

    def upload(name, content):
        fid = api("POST", f"{ws}/files", {"filename": name, "byteSize": len(content)})["id"]
        api("PUT", f"/v1/files/{fid}/content", content)
        files[fid] = content
        return fid

    doc_file = upload("qa-upgrade-doc.txt", b"qa-v054 document bytes\n")
    api("POST", f"/v1/docs/{did}/files", {"fileId": doc_file})
    mention = {"type": "mention", "attrs": {
        "occurrenceId": str(uuid.uuid4()), "kind": "USER", "userId": member,
    }}
    table = block("table", {
        "type": "tableContent",
        "rows": [
            {"cells": [
                {"type": "tableCell", "props": {"colspan": 2}, "content": [inline("quartzmerged")]},
                [inline("quartzcell")],
            ]},
            {"cells": [[inline("quartz|pipe")], [inline("quartztail")]]},
        ],
    })
    saved = api("PUT", f"/v1/docs/{did}/content", {
        "expectedRevisionNo": original["revisionNo"], "title": "qa-upgrade-page",
        "content": document(
            block("heading", [inline("quartzheading")], level=2),
            block("bulletListItem", [inline("quartzbullet")]),
            block("numberedListItem", [inline("quartzordered")]),
            block("checkListItem", [inline("quartzchecked")], checked=True),
            block("checkListItem", [inline("quartzunchecked")], checked=False),
            table,
            block("codeBlock", [inline("fn quartzcode() {}")], language="rust"),
            block("codeBlock", [inline("graph TD; quartznode --> B")], language="mermaid"),
            block("file", url=f"/v1/files/{doc_file}/content", name="qa-upgrade-doc.txt"),
            block("paragraph", [
                inline("quartzcolour ", textColor="red", backgroundColor="yellow", underline=True),
                {"type": "reference", "props": {"kind": "DOC", "id": target}},
                inline(" "),
                {"type": "reference", "props": {"kind": "TICKET", "id": tid}},
                inline(" "),
                {"type": "reference", "props": {"kind": "DOC", "id": restricted}},
            ]),
        ),
    })
    api("POST", f"/v1/docs/{did}/versions", {"expectedRevisionNo": saved["revisionNo"]})
    api("POST", f"{ws}/doc-templates", {"name": "qa-upgrade-template", "fromDocId": did})
    api("POST", f"/v1/docs/{did}/comments", {"body": richtext("quartzdoccomment ", mention)})

    cid = api("POST", f"{ws}/channels", {
        "name": "qa-upgrade-channel", "visibility": "PUBLIC",
        "description": SHORT_TEXT["channel description"][0],
    })["id"]
    dm_id = api("POST", f"{ws}/dms", {"userIds": [owner, member]})["id"]

    def send(conversation, body, **fields):
        return api("POST", f"/v1/conversations/{conversation}/messages", {
            "bodySchemaVersion": 1, "body": body, **fields,
        })["id"]

    root = send(cid, richtext("quartzmessagebefore ", mention))
    api("PATCH", f"/v1/messages/{root}", {
        "expectedVersion": 1, "body": richtext("quartzmessageafter ", mention),
    })
    reply = send(cid, richtext("quartzthread"), threadRootId=root, replyToId=root)
    dm = send(dm_id, richtext("quartzdm"))
    gone = send(cid, richtext("quartztombstone"))
    api("DELETE", f"/v1/messages/{gone}")
    chat_file = upload("qa-upgrade-chat.txt", b"qa-v054 chat bytes\n")
    send(cid, {"type": "doc", "content": [{"type": "paragraph", "content": []}]}, fileIds=[chat_file])

    for ordinal, (kind, context, word) in enumerate((
        ("CHANNEL_COMPOSE", cid, "quartzdraft"),
        ("DM_COMPOSE", dm_id, "quartzdmdraft"),
        ("THREAD_COMPOSE", root, "quartzthreaddraft"),
    )):
        # v7 layout keeps the generation time-ordered just as the release client does.
        generation = str(uuid.UUID(
            int=(time.time_ns() // 1_000_000 << 80) | (0x7000 << 64) | (0x8000 << 48) | ordinal,
        ))
        draft = {"contextKind": kind, "contextId": context, "generation": generation}
        api("PUT", "/v1/drafts", {**draft, "payload": {"schemaVersion": 1, "body": richtext(word)}})
        if ordinal == 0:
            api("PUT", "/v1/drafts", {
                **draft, "expectedVersion": 1,
                "payload": {"schemaVersion": 1, "body": richtext("quartzdraftnew")},
            })
            conflict = api("PUT", "/v1/drafts", {
                **draft, "expectedVersion": 1,
                "payload": {"schemaVersion": 1, "body": richtext("quartzdraftconflict")},
            }, expected=409)
            if conflict["code"] != "draft_conflict":
                raise RuntimeError("The legacy API did not create a draft conflict")

    hook = api("POST", f"/v1/channels/{cid}/webhooks", {
        "name": "qa-upgrade-hook", "displayName": "qa-upgrade-bot", "authMode": "URL_SECRET",
    })
    webhook = api("POST", f"/v1/hooks/{hook['secret']}", {
        "text": "quartzwebhook *literal*",
    })
    if webhook["authorKind"] != "INTEGRATION":
        raise RuntimeError("The webhook did not create an integration-authored message")
    return Fixture(did, target, restricted, tid, cid, root, reply, dm, gone, deleted,
                   webhook["id"], files, deleted_comment, marked_comment, widget_comment)
