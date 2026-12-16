# Ticket stakeholders and field display settings (PFI-084) — design contract

Owner: `tickets` worker. Companion of `ticket-transfer.md` (migration `0009_pfi6_tickets.sql`, working name; shipped as the "tickets" sections of `database/migrations/0008_after_v0_5_4.sql`). Policy is the confirmed one on PFI-084; nothing below re-opens it.

## 1. Evidence (main 5ad0f85)
- `tickets.created_by` is stored and never changes, but the shared read columns (`work/mod.rs::TICKET_COLUMNS`) and the `Ticket` DTO do not carry it. The snapshot (`work/changes.rs::snapshot_value`) has no creator/requester.
- Assignee is a single user (`check_assignee`: active member, takes part in the project, can open the channel).
- Watching = `subscriptions(user_id, target_kind='TICKET', target_id, mode AUTO|EXPLICIT|OPT_OUT, version, options)`. `watch::set` is self-only (EXPLICIT/OPT_OUT, row kept), `follow_automatically` never changes an existing row, `followers()` lists AUTO/EXPLICIT; visibility is decided by `visibility::tickets` at delivery.
- No workspace-level display settings exist for tickets.

## 2. Stakeholder model (no duplicate models)
| Field | Storage | Rule |
|---|---|---|
| Creator | existing `tickets.created_by` | exposed in the DTO as `creator{id,name}`; never editable; server records it (for automation: the rule's logical principal per CONTRACTS.md) |
| Requester | **new** `tickets.requester_id uuid NOT NULL → users` | migration adds the column, backfills `requester_id = created_by`; new tickets: defaults to the creator; create and update accept `requesterId`; EDITOR of the project (+ channel gate) may change it; value must be an **active workspace member**. It is information only: it grants no access and receives nothing it could not read |
| Assignee | unchanged | single user |
| Watchers | existing `subscriptions` | see 3; no new table |
Snapshot/revisions gain `requesterId`/`requesterName`; `filterable()` facts gain `requesterId`, so a requester change is an ordinary `ticket.updated` with before/after (no new event kind for it; contract's "ticket.stakeholders_changed unless an existing kind fits": it fits). Watcher changes emit **`ticket.watchers_changed`** (facts: `userId`, `change: ADDED|REMOVED`, `by`) without creating a ticket revision (a subscription is not part of the ticket). Revision restore gets `requester` as a restorable field.
Copy: requester = creator = actor, watchers not copied. Move: all kept. Mirror: shares the source's. (ticket-transfer.md)

## 3. Watchers
- `GET /v1/tickets/{id}/watchers` → watchers (AUTO/EXPLICIT) that **can read the ticket now** (visibility service per user). `OPT_OUT` people are never listed, and nothing says that someone opted out. Needs read access to the ticket. Response also tells whether the caller watches (`me{mode}`) and may manage (`canManage` = EDITOR + channel gate).
- `POST /v1/tickets/{id}/watchers {userId}` — EDITOR adds another person: person must be an active workspace member who can read the ticket (project role + channel gate). Creates/keeps an `EXPLICIT` row (`options.addedBy`). If the person has `OPT_OUT`, cannot read it, or is not active, the answer is the **same generic `409 watcher_not_addable`** (no reason), so opt-out status is not revealed. No notification to the added person (no spam; they see it in their watch list).
- `DELETE /v1/tickets/{id}/watchers/{userId}` — EDITOR removes someone else's AUTO/EXPLICIT row (the row is deleted; it is **not** turned into `OPT_OUT`; a later AUTO follow after real participation is allowed). Self: the existing `watch::set` (`on` / `off`) endpoints, unchanged.
- Never overwrites `OPT_OUT`; automatic follow rules unchanged. Delivery keeps asking the visibility service, so a watcher who loses access receives nothing.

## 4. Workspace field display settings
Table `workspace_ticket_fields(workspace_id PK→workspaces, version bigint, items jsonb, updated_by→users, updated_at)`. Absent row = defaults = today's layout (all visible, current order) ⇒ existing workspaces unchanged.
Groups are fixed; order and visibility are per field **inside a group**:
- `basic`: status (locked, always visible), type, priority, labels
- `stakeholders`: creator, requester, assignee, watchers
- `planning`: dueOn, estimate, schedule, sprint, milestones
- `record`: createdAt, updatedAt
API: `GET /v1/workspaces/{ws}/ticket-field-settings` (any active member; returns `{version, groups[{key, fields[{key, visible, locked}]}]}`), `PUT` (workspace OWNER/ADMIN, `expectedVersion`, full ordered list; unknown/duplicate/missing field ⇒ validation error; hiding a locked field ⇒ `field_locked`; stale version ⇒ `version_conflict`). Audit entry `workspace.ticket_fields_updated`. Realtime: members' open detail views refresh through the existing workspace settings channel (to be checked at implementation; otherwise next read).
Semantics: **display only.** The Ticket DTO, API, MCP, create form, automation and workflow validation are unaffected; hidden-field values are still returned. A transition form that needs a hidden field still shows it (web contract, page 10). No per-project/type overrides, no required-field settings, no custom fields (out of scope).
MCP: no settings tool (a display policy); MCP create/update get `requesterId`, plus `ticket_watchers_list`, `ticket_watcher_add`, `ticket_watcher_remove` (3 tools). Existing self subscription tool unchanged.

## 5. Permissions
| Action | Rule |
|---|---|
| read stakeholders | read access to the ticket |
| set requester (create/update) | EDITOR of the project + channel gate; target an active workspace member |
| watchers add/remove others | EDITOR + channel gate; added person must be able to read it |
| watch/unwatch self | existing rule (must see the ticket) |
| field settings read / write | any member / workspace OWNER or ADMIN |

## 6. Web
- Create panel: creator not asked, requester defaults to the creator with an optional member search, assignee unchanged.
- Detail: requester and assignee search (existing member search), watch button + watcher list with add/remove for editors (errors generic, no opt-out hint), field groups rendered by the workspace settings.
- Settings: a "Ticket fields" category (PFI-082 entry) with up/down keyboard reordering and a visibility toggle; locked fields disabled; save/cancel returns to the previous work.

## 7. Tests
Server: backfill (existing tickets get requester = creator, migration test on a seeded row), create default and explicit requester, requester change revision/event/notice, hidden/viewer rights, watchers list hides opt-out and unreadable people, add generic error for opt-out/unreadable/inactive, remove does not create OPT_OUT, self watch unchanged, settings defaults/order/locked/version conflict/non-admin 403, DTO unchanged when fields hidden, MCP tools, copy/move/mirror interplay (requester reset / kept / shared).
Client: field order/visibility rendering, keyboard reorder, requester picker, watcher panel errors, Esc/unsaved handling.
