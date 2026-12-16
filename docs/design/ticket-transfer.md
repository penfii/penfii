# Ticket transfer (PFI-055): Copy, Move, Mirror — design contract

Owner: `tickets` worker. Base: `pfi6/tickets` at 334d5e3 (main 5ad0f85). Status: **decided**, apart from the open points in section 13.
Product policy ("확정 제품 정책 2026-12-09") on PFI-055..058 is taken as given and not re-argued here.
Migration: `database/migrations/0009_pfi6_tickets.sql` (section 10; working name, shipped as the "tickets" sections of `database/migrations/0008_after_v0_5_4.sql`). Stakeholders / field settings (PFI-084): `design/ticket-stakeholders.md`.

## 0. What the code does today (evidence, main 5ad0f85)

| Area | Fact | Consequence |
|---|---|---|
| Create (`work/tickets.rs::create_ticket`) | One transaction: role check, channel gate, labels/type/parent/assignee/estimate validation, **new tickets must be in the initial state**, `UPDATE projects SET ticket_seq=ticket_seq+1` (row lock), key `PREFIX-NNN`, insert, order append, snapshot (revision 1), `record_change` (feed + activity + event), `platform::replay/finish` idempotency | Copy reuses this path (refactor to `create_in_tx`), keeping numbering/order/revision/event/idempotency guarantees |
| Keys | `tickets.public_key` unique per workspace; prefix unique per workspace and fixed; `ticket_seq` only grows. **Nothing resolves a key to a ticket**: web/API/MCP use ids; keys are display + search text | Old keys are texts in docs/messages/search. Alias resolution = new key lookup API + search/reference-candidates matching old keys |
| Project-bound columns of `tickets` | `project_id`, `status_id` (composite FK `(project_id,status_id)`), `ticket_type_id`, `ticket_labels` (labels per project), `channel_id` (project channel), `parent_id` (same project, enforced in code), `project_sequence`, `assignee_id` (must take part in project) | Move must rewrite all of them in one transaction |
| Tables keyed by project | `project_ticket_order(ticket_id,project_id,sort_key)`, `project_ticket_changes` (per-project change feed, seq under the project row lock), `ticket_dependencies.project_id` (= successor's project), `dependency_waiver_history.project_id`, `sprint_assignments`→`sprints.project_id`, `ticket_milestones`→`milestones.project_id`, `project_pins`, `activity_entries.origin_project_id`, `ticket_revisions.security_context.projectId` | See per-table decisions in section 3 |
| Not project bound | `ticket_comments`, `ticket_attachments`→`files` (workspace level; reading follows the ticket), `subscriptions` (TICKET target by user), `ticket_origins` (message), docs references by ticket id, `reminders`/`later` by id | Survive a Move untouched; access re-evaluated on read |
| Cross-project dependencies | Already allowed and hidden per viewer | Kept on Move |
| Permission core (`project_role.rs`) | role per project (ADMIN>EDITOR>VIEWER, none ⇒ NotFound), `channel_allowed(channel,user)`; `require_ticket_editor` | Matrix in section 5 |
| Board (`work/board.rs`) | per project: states, tickets in `project_ticket_order`; counts = tickets in the state; `wip_limit` is a display value | Mirror cards are a separate list; counts stay real-ticket counts |
| Status change | `apply_status_change` (workflow-owned) | Not touched; Move/Mirror use documented exceptions (section 2.3, 4) |
| `delete_state` | refuses while `tickets` still use the state | Needs a hook for mirror placements (section 4.8, open point 2) |
| Restore from revision | fields: title, description, type, priority, assignee, dueOn, labels, estimate, schedule | Project-bound ids in an old snapshot may belong to another project after a Move (section 3.8) |
| Notifications (`notify.rs`) | diffs `before/after` facts of any `ticket.*` event into status/field notices | New kinds need explicit handling so a Move is not reported as "status changed" to people who lost access |
| Project activity feed | `activity_entries WHERE origin_project_id=$1` joined to tickets | After a Move the source project must not keep reading the ticket's later history (3.7) |

## 1. Shared model

- Three commands, one preview. All run in one transaction, check the **current** permission, and are idempotent through `platform::replay` (Idempotency-Key header / MCP `idempotencyKey`; same key ⇒ first result).
- **Preview (dry run)**: `POST /v1/tickets/{id}/commands/transfer-preview` computes the same plan the command would execute and returns it without writing. Execution re-validates everything; a preview is never trusted.
- Field mapping classes (used in preview and in errors):
  `AUTO` (compatible, applied), `CHOICE_REQUIRED` (explicit input needed, never defaulted), `EXCLUDED` (not carried, reported), `BLOCKED` (the action cannot run).
  An unresolved `CHOICE_REQUIRED` ⇒ the command fails with `mapping_required` and changes nothing. No automatic guess, no partial transfer.
- Target projects: same workspace, not archived, caller has at least EDITOR role. `GET /v1/tickets/{id}/transfer-targets?action=COPY|MOVE|MIRROR` lists them (Move/Mirror exclude the current project; Copy includes it).
- Nothing in a target project is ever created (no labels, types, states): missing counterparts are choices or exclusions.
- Existing `ticket_move` (MCP) / `POST .../commands/move` (in-project order + status) **keep their meaning**. New names below; the MCP description of `ticket_move` gets one sentence pointing to `ticket_move_to_project`.

## 2. Move (PFI-057)

### 2.1 Result
Same ticket id, comments, attachments, activity, revisions, creator, requester, watchers. New key in the target project; old key(s) keep resolving. A new revision records the move. The ticket leaves the source board and list and appears in the target; it is never shown as a normal ticket in both.

### 2.2 Per-field mapping

| Field | Class | Rule |
|---|---|---|
| id, title, description, comments, attachments, created_by/at, requester, revisions, activity | AUTO (unchanged) | |
| key / `project_sequence` | AUTO | next number of the target (`ticket_seq+1`, row-locked); old key kept as alias; numbers never reused |
| priority, due_on | AUTO | project independent |
| schedule (start, duration, milestone flag) | AUTO | planned end is derived from the target calendar; preview says "end recalculated" |
| estimate | AUTO if target `estimate_unit` equals the ticket's unit (or ticket has none); otherwise `CHOICE_REQUIRED`: `CLEAR` or `KEEP_VALUE` (same number, target unit; never converted). Target unit `NONE` ⇒ `CLEAR` only | |
| status | `CHOICE_REQUIRED` unless the target has exactly one active state with the same name (case-insensitive) as the source state ⇒ `AUTO`. Mapping must **preserve openness**: open (`NOT_STARTED`,`IN_PROGRESS`) → open, closed (`DONE`,`CANCELED`) → closed. Request carries `statusMap{sourceStateId→targetStateId}` covering every distinct source state in the moved set; preview lists suggestions (same name, else same category, else initial for open states). Target without a legal option ⇒ `BLOCKED no_compatible_state`. Retired states are never offered | |
| type | AUTO if an active target type has the same name (case-insensitive); no type ⇒ none; otherwise `CHOICE_REQUIRED` (`typeId` of the target or `null`) | |
| labels | each label AUTO by name match among active target labels; unmatched ⇒ `CHOICE_REQUIRED` per label via `labelMap{sourceLabelId→targetLabelId|null}` | |
| assignee | AUTO if the person is an active member who takes part in the target project (`in_share_scope`). Otherwise `CHOICE_REQUIRED`: `CLEAR` (explicit). The move never grants access to the target | |
| channel (`channel_id`) | A ticket in a **PRIVATE** channel ⇒ `BLOCKED channel_restricted` (the target cannot guarantee the same audience). In a PUBLIC channel ⇒ `AUTO`: channel cleared, reported | |
| parent / children | see 2.4 | |
| dependencies (BLOCKS/RELATED) | AUTO kept (cross-project edges are already supported); `ticket_dependencies.project_id` follows the successor; waiver history rows keep their original project id (history) | |
| sprint | Open assignment (`ended_at IS NULL`) in a PLANNED/ACTIVE sprint: ended with `end_reason='MOVED'`, same accounting as `REMOVED` in sprint results. **Loss ⇒ needs `acknowledgeLoss`.** Closed sprints (COMPLETED/CANCELED assignments, baselines, outcomes): untouched, so historical results are not rewritten | |
| milestones | Links to source-project milestones are removed (milestones are per project). Loss ⇒ `acknowledgeLoss` | |
| project pins of the ticket (source project) | removed (a pin names a ticket in its project). Loss ⇒ `acknowledgeLoss` | |
| order | appended to the end of the target's shared order, subtree order preserved | |
| mirrors | A mirror of this ticket in the **target** project is deleted (it would show the same ticket twice); mirrors in other projects stay. Reported | |
| watchers (subscriptions) | untouched. Whether someone is still told about it is decided at delivery by the visibility service. Nobody's `OPT_OUT` is touched, nobody gains access | |

`acknowledgeLoss=true` is required whenever the plan has a non-empty `loss` list; otherwise `confirmation_required` with the list.

### 2.3 Status exception (needs workflow agent, via lead)
Move is not a transition of one workflow, so `workflow_transitions`, required inputs and automation `status_changed` do **not** run. It writes `status_id` directly under the openness-preserving mapping above and emits `ticket.project_moved` (not `ticket.status_changed`). System rules cannot be broken by it: openness is preserved, so no DONE target with open subtasks/blockers is created that did not already exist in the moved set, and dependency/subtask rules keep applying to later changes. WIP limits are display only. If the workflow agent wants required-input on entry into the target, that belongs to a later "entry rule" feature; it is out of scope.

### 2.4 Hierarchy (subtree)
Hierarchy rules: Epic ⊃ Task ⊃ Subtask, parent in the same project. `hierarchyMode`:
- `SUBTREE` — the ticket and **all descendants** move together (Epic: its tasks and their subtasks; Task: its subtasks). Default proposal when there are descendants.
- `DETACH` — only this ticket moves; its **children stay** in the source as `TASK`s with no parent (Subtask→Task kind change, Task under an Epic keeps being a Task, parent cleared). For a ticket **with a parent**, the moved ticket leaves the parent: a Subtask becomes a `TASK`, a Task simply has no parent. Always an explicit choice.
- If the ticket has a parent or children and `hierarchyMode` is absent ⇒ `hierarchy_split_requires_confirmation` listing the affected tickets (`SUBTREE` is only available when the ticket has no parent; a child cannot drag its parent along). Never an implicit split, never a partial move.
- Preview and execution use the same descendant set. The request carries `subtreeIds` (from the preview); if the set changed ⇒ `subtree_changed`. Root `expectedRevision` is mandatory.
- Descendants must all be readable by the caller (channel gate) and live (not trashed). A trashed descendant ⇒ `BLOCKED subtree_has_trashed` (admin restores or purges first). More than **200** tickets ⇒ `subtree_too_large`. A descendant in a private channel ⇒ `channel_restricted` for the whole move. Archived descendants of a live parent move with it and stay archived.
- Mapping (status, type, labels, assignee, estimate) is computed per distinct source value over the whole set; any unresolved one blocks everything.

### 2.5 Key aliases
`ticket_key_aliases(workspace_id, alias_key, ticket_id, from_project_id, moved_at, moved_by)`, PK `(workspace_id, alias_key)`, keys upper-cased. One row per previous key (a ticket moved twice has two). `GET /v1/workspaces/{ws}/tickets/by-key/{key}` resolves `tickets.public_key` first, then aliases, then applies the **normal read check for the actor on the current project/channel**; hidden/unknown ⇒ 404 with no hint. Response: `{ticket, requestedKey, matchedBy: "CURRENT"|"PREVIOUS"}`. Search and reference candidates also match previous keys (the search document gets `previousKeys`). Ids and id-based links are unaffected. No alias is ever reissued: aliases are never deleted by the product (purge keeps the marker row and its aliases pointing at it ⇒ 404 on read).

### 2.6 History, revisions, restore
- Each moved ticket gets revision `n+1` (snapshot now contains the new `projectId`, key, state); `ticket_revisions.security_context` of the new revision names the target project, old revisions keep theirs. Reads of revisions/activity use the ticket's **current** project permission (verify in `work/activity.rs` while implementing; fix if some path uses the stored project).
- `restore_ticket` (revision restore) must not move a ticket back: project-bound fields (`type`, `labels`, `assignee`) are restored **only if the snapshot's `projectId` equals the ticket's current project**; otherwise those fields are refused with `field_not_restorable_after_move` and the rest (title, description, priority, dueOn, estimate, schedule when valid) restore normally. Restore never changes project, key or state.
- Activity entries: `ticket.project_moved` (origin = target project) and `ticket.moved_out` (origin = source project, facts: ticket id, old key only, no target name). The source project's activity query shows an entry only while `ticket.project_id = origin_project_id` **or** the entry is `ticket.moved_out`, so the source never reads later history of a ticket it no longer holds.
- Reports/velocity are computed from the tickets table per current project: a moved ticket leaves the source's reports of the past. Closed sprint results keep it (baseline + assignments), shown with key/title only to people who can read the ticket now. Documented limitation, same as other trackers.

### 2.7 Atomicity, concurrency, idempotency
1. `BEGIN`; lock both project rows `FOR UPDATE` in **ascending uuid order**, then the moved tickets `FOR UPDATE` in id order. (Create locks only one project row; Move is the only two-project writer, so ordering is enough to avoid deadlocks.)
2. Validate everything (permissions, mapping, hierarchy, channel, subtree set, expected revision). Any failure ⇒ rollback ⇒ nothing changed.
3. For each ticket in deterministic order (root first, then `created_at,id`): next key, alias row, `UPDATE tickets` (project, key, sequence, status, type, channel→NULL, assignee, estimate, parent/kind for detach, `revision_no+1`), labels, order row, link tables as in 2.2, snapshot, activity, feed rows (source `ticket.moved_out`, target `ticket.project_moved`), event.
4. `platform::finish` stores the response. A retry with the same key returns the first result; a retry without a key after commit finds the ticket already in the target ⇒ `same_project`.
Errors for non-interactive callers are always machine-readable: `code`, `message`, and `extra{fields|tickets|loss}` naming exactly what is missing.

### 2.8 Realtime and notifications
- Feed rows: source project gets `ticket.moved_out` (carries only ticket id and revision), target `ticket.project_moved`. `ticket_change_visible(project, ticket, actor)` today returns false when `tickets.project_id` differs; it must also return true for a `ticket.moved_out` entry of that project, so the source board removes the card. Moved-out notices carry no data.
- `ChangeNotice` list: one per moved ticket per project. Commands return `Vec<ChangeNotice>`; the HTTP layer publishes them like it does now.
- `notify.rs`: `ticket.project_moved` is excluded from the generic before/after diff; one notice `ticket.moved` goes to assignee, requester and followers **who can read the ticket in the target** (visibility service). Nobody is told that someone lost access.
- Search: index consumer re-indexes on `ticket.project_moved` (it already handles any `ticket.*`); document now has the new project, key and `previousKeys`.

## 3. Per-table summary for Move (what the implementation must touch)
`tickets`, `ticket_labels`, `project_ticket_order`, `project_ticket_changes` (+ new rows in both projects), `ticket_dependencies.project_id`, `sprint_assignments` (end open ones), `ticket_milestones` (delete), `project_pins` (delete in source), `activity_entries` (new rows), `ticket_revisions` (new revision), `ticket_key_aliases` (new), `ticket_mirrors` (delete target's mirror of the moved ticket), `domain_events`. Untouched: comments, attachments, files, subscriptions, origins, doc references.

## 4. Mirror (PFI-058)

### 4.1 Data model
Mirrors are **not tickets**. A placement is one row in `ticket_mirrors`:
`(id, workspace_id, ticket_id → source, project_id → placement project, status_id → state of that project's workflow, sort_key, version, created_by, created_at, updated_at)`, `UNIQUE(ticket_id, project_id)`, composite FK `(project_id,status_id)` to `workflow_statuses`, composite FK `(project_id,workspace_id)` to projects; code enforces `project_id <> tickets.project_id`.
Consequences by construction: counts, completion rate, estimate, sprint, plan, statistics, WIP, search, My Work, lists and saved views read `tickets` and therefore never double count. Only the board and the ticket detail read `ticket_mirrors`.

### 4.2 Behaviour
- **Create** (`ticket_mirror_add`): target project (not the source's current project), a placement state that is an active state of the target. Source and target visible to the caller: caller needs read access to the source (project role + channel gate) and EDITOR in the target. A source that is archived/trashed ⇒ `source_not_live`. Second mirror into the same project ⇒ `mirror_exists`. Mirroring a mirror card = the same ticket id ⇒ it always refers to the real source.
- **Placement** (`ticket_mirror_place`): state and/or position in the target board. Needs EDITOR in the target. **Not a status transition**: no transition rules, no workflow required input, no `ticket.status_changed`, no effect on the source or other mirrors. Optimistic `version` optional; position uses the same `Placement` (anchor) semantics and `stale_anchor` as real cards.
- **Remove** (`ticket_mirror_remove`): deletes the placement only. Allowed to EDITOR of the target project and to ADMIN of the source project. Source untouched.
- **Visibility per viewer**: a card/placement is shown only if the viewer has a role in the placement project **and** can read the source (source project role + channel gate). Mirrors are never a way to share access: someone who can open the target board but not the source sees nothing, not even in the counts (`mirrorCount` counts visible cards only).
- **Stakeholders**: requester, assignee, watchers, creator are the source's; nothing is duplicated.

### 4.3 Board contract (additive, for ui agent)
`BoardColumn` gains `mirrorCount` (visible placements in that column) and `mirrors: [MirrorCard]`; existing `ticketCount`/`tickets` stay real tickets only. UI shows "5 + 2 Mirror". `MirrorCard = { mirrorId, ticket (the usual card DTO from the source, read with the viewer's permission), sourceProject{id,name}, sourceStatus{id,name,category}, placementStatusId, sortKey, canPlace, canRemove }`. Detail: `GET /v1/tickets/{id}/mirrors` lists placements the viewer may see (project, column, whether they may place/remove); detail shows "Source status" (source workflow) separately from "Mirror placement".

### 4.4 Ordering
Mirror `sort_key` lives in the **same numeric order domain as `project_ticket_order` of the target project**, so real cards and mirror cards interleave in a column and one drag works across both. Implementation generalises `planning::order` anchors/midpoint/rebalance to a union of both tables (rebalance renumbers both). *Fallback if the union turns out risky:* show mirror cards after the real cards in a column; the API does not change.

### 4.5 Lifecycle
| Event | Rule |
|---|---|
| Source status/field change | Mirror shows the new data; placement unchanged. The source change is also written to the feed of every project that holds a visible placement (kind `ticket.source_changed`, ids only) so those boards refresh |
| Source moved (Move) | Placements stay; source info updated. A placement in the **new owner project** is deleted (event `ticket.mirror_removed`, reason `SOURCE_MOVED_HERE`) |
| Source archived | Placements stay and are hidden from default boards (like any archived ticket); the source detail lists them as "source archived"; unarchive shows them again |
| Source trashed | Placements hidden (no read path for a trashed ticket); rows kept |
| Source restored from trash | Placements reappear **if still valid**: target project not archived, state still active. Invalid ones are relocated to the target's initial state (below) or dropped when the project is gone, never an error |
| Source purged | Placements deleted in `purge_ticket` (events `ticket.mirror_removed`, reason `SOURCE_PURGED`) |
| Target state deleted/retired | Workflow's `delete_state` relocates the placements of that state to the target's initial state (placements are not work, so they must not block deleting a column). Needs one call to `mirror::relocate_placements` in workflow-owned `states.rs` — **open point 2** |
| Viewer loses access to target or source | Card disappears for that viewer on the next read/realtime refresh; rows kept |
| Target project archived | Placements hidden with the project |
| Copy of a mirrored ticket | Mirrors are not copied |

### 4.6 Events (names fixed by CONTRACTS.md)
`ticket.mirror_added` (target = source ticket; facts `mirrorId, mirrorProjectId, statusId, statusName`), `ticket.mirror_removed` (`mirrorProjectId, mirrorId, reason`), `ticket.mirror_placed` (`mirrorProjectId, fromStatusId, toStatusId`). `security_context.projectId` = the placement project, plus `sourceProjectId`, so consumers filter by the project whose board changed. They never use `ticket.status_changed`. Mirror events produce **no** notifications by default. Feed rows: placement project gets `ticket.mirror_added|removed|placed` for the board; the source's activity records them only for viewers who can read the placement project (activity entry with `origin_project_id` = placement project).

## 5. Permission matrix

| Action | Source ticket | Target project | Notes |
|---|---|---|---|
| Copy | read (project role ≥ VIEWER + channel gate); archived source allowed, trashed not found | EDITOR | assignee/labels/type validated against the target and the actor's rights |
| Move | live ticket, EDITOR + channel gate in the source; all descendants readable | EDITOR | private-channel tickets blocked; target not archived |
| Mirror add | read (as Copy), live | EDITOR | |
| Mirror place | — (viewer must still read the source) | EDITOR | |
| Mirror remove | — | EDITOR **or** ADMIN of the source project | |
| Targets / preview | same as the action; preview reveals target workflow/labels/types only to someone with a role in the target (any role) |  | Hidden source/target ⇒ 404 |

Errors: not visible ⇒ `404`; visible but lacking the right ⇒ `403 target_editor_required` / `project editor required`.

## 6. Copy (PFI-056)

- Creates an independent new ticket through `create_in_tx` (the shared core of `create_ticket`): number, order (end of target order), revision 1, `ticket.created`, idempotency all as in a normal create. Creator = requester = the actor; watchers not copied; the normal creation behaviour for auto-follow is unchanged. No comments, activity, revisions, dependencies, sprint, milestones, channel, origin message, mirrors.
- Input: `targetProjectId` (default source project), `title` (default: source title), `statusId` (default: target initial), `include{priority, type, labels, assignee, estimate, schedule, attachments}` — defaults `true,true,true,false,false,false,false`; `schedule` covers due date and planned schedule. Incompatible values are **EXCLUDED and reported** (response `excluded[{field,reason}]`), they do not fail the copy, because a copy is a new ticket: type/labels without a name match, assignee not taking part / not able to open, estimate unit mismatch.
- Kind: Epic→Epic; Task/Subtask keep their parent only when the target is the **same project** (a Subtask copy keeps the parent, a Task its Epic); across projects the copy has no parent and a Subtask becomes a Task (reported). Children are not copied (Epic tree copy is out of scope).
- Initial status: the creation invariant "new tickets start in the initial state" stays the default. `statusId` may name another active state of category `NOT_STARTED` or `IN_PROGRESS` of the target (creation, not a transition; DONE/CANCELED never, so no completion bypass). **Open point 1** (workflow agent must agree).
- Description and files: a copied description may contain file blocks. With `include.attachments=true`: the ticket's body attachments are duplicated (new `files` rows + object copy, created_by = actor) and the description's file URLs are rewritten to the new ids; total size capped (64 MiB; above ⇒ `attachments_too_large`, never partial). With `false`, or for file blocks that are not body attachments of the source (doc/message files), the block is **replaced by a paragraph with the file name** so no dangling or foreign file reference remains. Restricted access: source in a **PRIVATE** channel ⇒ `BLOCKED channel_restricted` (body/attachment audience cannot be kept). Public channel: channel is dropped.
- Provenance: `ticket_copies(ticket_id, source_ticket_id, source_project_id, copied_by, copied_at)`; the ticket exposes `copiedFrom{id,key,title}` **only to readers who can read the source now**; the event/audit facts hold ids.
- Events: `ticket.created` (facts add `copiedFromTicketId`, so automation/notify can tell a copy from a fresh create) and `ticket.copied` (target = new ticket; facts `sourceTicketId, sourceProjectId`), same command id. Rules that bind both must treat `ticket.created` with `copiedFromTicketId` as the same operation (documented for automation, PFI-067).
- Response: `{ticket, excluded[], source{id,key}}`; HTTP 201.

## 7. API
```
GET  /v1/tickets/{id}/transfer-targets?action=COPY|MOVE|MIRROR            -> [{project{id,name,prefix}, role, ...}]
POST /v1/tickets/{id}/commands/transfer-preview   {action, targetProjectId, ...options of the action}
POST /v1/tickets/{id}/commands/copy               {targetProjectId, title, statusId?, include{...}}
POST /v1/tickets/{id}/commands/move-project       {targetProjectId, expectedRevision, hierarchyMode?, subtreeIds?, statusMap, typeId?, labelMap?,
                                                  assignee? "CLEAR", estimate? "CLEAR"|"KEEP_VALUE", acknowledgeLoss?}
GET  /v1/workspaces/{ws}/tickets/by-key/{key}
GET  /v1/tickets/{id}/mirrors
POST /v1/tickets/{id}/mirrors                     {projectId, statusId, placement?}
PATCH  /v1/tickets/{id}/mirrors/{mirrorId}        {statusId?, placement?, expectedVersion?}
DELETE /v1/tickets/{id}/mirrors/{mirrorId}
```
`GET /v1/projects/{id}/board` adds `mirrorCount` / `mirrors` per column (additive). Preview response: `{action, allowed, blockers[{code,field?,message}], mappings[{field,class,source,target?,options?}], subtree[{id,key,title,kind,statusId}], loss[], excluded[], targetStates[], estimateUnits}`. All with the Idempotency-Key header on commands, `openapi.json` and generated types extended.

## 8. MCP (new tools; `ticket_move` unchanged)
`ticket_transfer_preview`, `ticket_copy`, `ticket_move_to_project`, `ticket_mirror_add`, `ticket_mirror_place`, `ticket_mirror_remove`, `ticket_mirrors_list`, `ticket_find_by_key` (8 tools). Scopes: reads `ticket:read`, writes `ticket:write`; WorkspaceResolver::Ticket (or Argument for by-key). Same errors as the API (`mapping_required` etc. with `extra`), so an agent can repair its call. Descriptions kept short (catalog-size test; sizes reported when built).

## 9. Error codes (non-interactive)
`mapping_required{fields[]}`, `confirmation_required{loss[]}`, `hierarchy_split_requires_confirmation{tickets[]}`, `channel_restricted`, `subtree_changed`, `subtree_has_trashed`, `subtree_too_large`, `no_compatible_state`, `target_project_archived`, `target_editor_required`, `same_project`, `version_conflict{currentRevision}`, `source_not_live`, `mirror_exists`, `mirror_same_project`, `stale_anchor`, `attachments_too_large`, `field_not_restorable_after_move`, plus the existing `validation`/`not_found`.

## 10. Migration `0009_pfi6_tickets.sql` (tables of 0001-0007 only; shipped in `database/migrations/0008_after_v0_5_4.sql`)
```
ticket_key_aliases(workspace_id, alias_key, ticket_id→tickets, from_project_id, moved_at, moved_by→users, PK(workspace_id, alias_key), INDEX(ticket_id))
ticket_copies(ticket_id PK→tickets, source_ticket_id→tickets, source_project_id, copied_by→users, copied_at)
ticket_mirrors(id PK, workspace_id, ticket_id→tickets, project_id, status_id, sort_key numeric, version, created_by→users, created_at, updated_at,
               UNIQUE(ticket_id,project_id), FK(project_id,status_id)→workflow_statuses(project_id,id), FK(project_id,workspace_id)→projects(id,workspace_id), INDEX(project_id,status_id,sort_key))
sprint_assignments.end_reason accepts 'MOVED' (no CHECK on values today; sprint results code lists MOVED next to REMOVED)
+ PFI-084 objects (ticket-stakeholders.md): tickets.requester_id, workspace_ticket_fields
```

## 11. Test plan
Server integration (`server/tests/integration/`, one module `transfer.rs` + `mirror.rs`):
- **Copy**: same/different workflow project; defaults on/off; type/label/assignee/estimate mismatch excluded and reported; independence (edit copy, source unchanged and vice versa); requester=author, no watchers; private channel blocked; body file block stripped vs attachments duplicated (objects exist, source delete does not break copy); attachments over cap; idempotent retry; viewer in target ⇒ 403; hidden source ⇒ 404; events `ticket.created`+`ticket.copied`; numbering under concurrent copies.
- **Move**: same id/history/comments/attachments after move; new key unique and old key resolves (and 404 without permission); two moves ⇒ two aliases; back-move gets a new number; statusMap/typeId/labelMap/assignee/estimate matrix incl. `mapping_required`; openness rule; hierarchy: SUBTREE, DETACH, split without confirmation, subtree changed between preview and run, trashed descendant, >200; private channel; sprint end (`MOVED`) and closed sprint results unchanged; milestone/pin loss needs `acknowledgeLoss`; dependencies kept and `project_id` updated; mirror in target deleted; failure injected mid-subtree ⇒ nothing changed; concurrent move/edit ⇒ `version_conflict`; concurrent opposite moves A→B and B→A (lock order, no deadlock); restore of an old revision does not move back and refuses project-bound fields; source/target project activity visibility; realtime: source gets `moved_out`, target `project_moved`, `ticket_change_visible`; notifications go only to people who can read the target; search finds new and previous key.
- **Mirror**: create/duplicate/same-project/viewer-only target/hidden source; placement independence both ways (source status change leaves placement, placement change leaves source and other mirror); counts, WIP, estimate, completion and reports unchanged with mirrors present; search/My Work/list show the ticket once; permission loss on either side hides it; source archive/unarchive/trash/restore/purge; source move into the mirror project; state deletion relocates placements; ordering interleave and stale anchor; remove by target editor and by source admin, not by others; two target projects with different workflows; no notifications; board payload for a viewer without source access has no card and no count.
- **API/MCP**: openapi/contract check, MCP catalog size, error shapes for each code.
Client (vitest + component): More(⋯) menu entries by permission; Copy dialog defaults; Move dialog (target, status map, hierarchy confirm, loss confirm); Mirror dialog and board "5 + 2 Mirror"; failure keeps input; no double submit; Esc order; old-key link resolution. Playwright smoke at integration (lead, PFI-059).

## 12. Documentation and ticket notes to deliver with the code
`docs/api.md`, `docs/mcp-tools.md`, user guide (ko/en), CHANGELOG, known limitations (reports of moved tickets; trashed descendants; mixed order fallback).

## 13. Open points for the lead
1. **Workflow agent**: (a) Copy may create in a non-initial `NOT_STARTED`/`IN_PROGRESS` state (creation, not transition). (b) Move writes status directly under an openness-preserving map and emits `ticket.project_moved`, not `ticket.status_changed` (2.3). Please confirm or give a different rule; both are isolated in one function each.
2. **Workflow agent / lead**: `states.rs::delete_state` (and any "retire state") must call `work::mirror::relocate_placements(tx, project_id, state_id, initial_state_id)` which I will provide. I will not edit `states.rs`.
3. **ui agent**: additive board/ticket DTO fields (`mirrorCount`, `mirrors[]`, `requester`, `creator`, `copiedFrom`, per-card `mirror` meta) and the three More(⋯) flows; I implement the transfer dialogs from existing components unless ui publishes primitives first.
4. **automation agent**: kinds and facts in sections 2.8/4.6/6; `ticket.created` with `copiedFromTicketId` for copies; mirror/move events carry `security_context.projectId` of the board that changed.
5. Product-level choice made here for review: Move needs only EDITOR in the source (not ADMIN).
