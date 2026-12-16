# Workflow / Transition design (PFI-062 for 060, 063, 064; hand-offs to 054 and 061)

Author: workflow worker. Base: `pfi6/workflow` at 334d5e3 (= main 5ad0f85). Migration: `0010_pfi6_workflow.sql` (working name; shipped as the "workflow" section of `database/migrations/0008_after_v0_5_4.sql`).
Product policy ("확정 제품 정책 2026-12-09") is taken as given; this note only decides technical details.

## 1. What the code does today (evidence)

| Fact | Where |
|---|---|
| One status-change engine: `apply_status_change(tx, actor, old, expected_revision, status_id, command_id)`. Callers: `change_status` (REST `PATCH` status, MCP `ticket_change_status`, bulk `STATUS` item via `scope::bulk_change` → `work::change_status`) and `move_ticket` (board drop; MCP `ticket_move` with `statusId`). | `server/crates/core/src/work/tickets.rs` ~720–825, 880–1000; `scope.rs:350` |
| Order of checks inside it: revision → target state active → path check → open Subtasks (TASK→DONE) → **same state returns `Unchanged`** (so same-state reorder is not a transition) → archived-parent reopen block (target not DONE/CANCELED) → open blockers (target DONE; `planning::open_blockers`, waived edges excluded) → `UPDATE … revision_no+1` → snapshot → `record_change("ticket.status_changed")`. | same |
| Path check = per **source** state: `restricted = EXISTS(workflow_transitions WHERE from_status_id = old)`; if restricted the pair must exist, else `forbidden("workflow transition is not allowed")` (HTTP 403). No rule outside the pair check; table is `(from_status_id, to_status_id)` PK, no id/name/project column. | tickets.rs 744–760; `0001_initial.sql:1131` |
| **Nothing writes `workflow_transitions`**: no REST, MCP, admin-cli, seed or test inserts. Only `delete_state` deletes rows touching a retired state. So the "existing effective policy" can exist only in databases edited by hand; for every product-created project it is "free". The migration must still preserve whatever rows exist. | grep over `server`, `database`, `tools` |
| Workflow version: `workflows(project_id, version)`; states commands take `expectedWorkflowVersion`, lock the row `FOR UPDATE`, bump version, conflict code `workflow_version_conflict` with `currentVersion`. Admin check `require_project_admin` (role ADMIN/legacy OWNER). Create-project seeds Todo/In Progress/Done/Canceled. | `work/states.rs`, `organization/mod.rs:1429` |
| Create: only the initial state is accepted (`status_id` other than initial → validation error). Not a transition. | tickets.rs ~455–468 |
| Restore of a revision: `RESTORABLE_FIELDS` = title, description, type, priority, assignee, dueOn, labels, estimate, schedule. **Status is not restorable**, so restore never moves status. | `work_history.rs:28` |
| Sprint close/baselines read `status_id` but never write it. Reorder-only drop produces `ticket.reordered`, not a status event. | `planning/sprints.rs`, tickets.rs |
| Events: `record_change` writes `activity_entries` + `domain_events` + `outbox` in the command's transaction and adds `before`/`after` (filterable fields incl. statusId/statusCategory) to the facts; `ticket.status_changed` facts today: ticketId, fromStatusId, toStatusId, revisionNo (+before/after). Consumers (notify, inbox, push) are outbox receipts, at-least-once. | `events.rs`, `work/changes.rs` |
| UI: Work screen `WorkflowButton` + `WorkflowUiProvider` (modal, intent `{openWorkflow: projectId}` in `location.state`), project settings `WorkflowCard` sends the same intent. | `modules/work/workflowUi.tsx`, `attention/ProjectSettings.tsx` |

Consequence: every entry point (web, REST, MCP, bulk, board, automation-as-user) already funnels through `apply_status_change`. The new policy is implemented **once, inside that function** (+ one preflight query), not per entry point.

## 2. Modes and migration of existing projects

`workflows.mode text NOT NULL DEFAULT 'FLEXIBLE' CHECK (mode IN ('FLEXIBLE','CONTROLLED'))`.

Effective-policy function, for ticket T (type, hierarchy) moving X → Y, X ≠ Y:

```
scoped(Z)   = transitions whose type/hierarchy filter matches T
explicit(X) = scoped transitions with from = X          (from-specific)
global      = scoped transitions with from = ALL        (from NULL)
restricted(X) = FLEXIBLE:   explicit(X) is non-empty    (== legacy rule when no filters/globals exist)
                CONTROLLED: always true
candidates(X→Y) = scoped transitions with (from = X or from = ALL) and to = Y
allowed       = !restricted(X) or candidates non-empty
```

- **Migration preserves the effective policy with zero data conversion:** all existing projects get `FLEXIBLE`; legacy rows become from-specific, filter-less transitions, so `restricted(X)` and `allowed` are identical to the old query for every (X, Y). A project that today has rows on some source states keeps exactly those restrictions; states without rows stay free. No project becomes CONTROLLED by migration.
- New projects: `FLEXIBLE`, no transitions (= free), as the policy says.
- `from = ALL` transitions never create restriction in FLEXIBLE (they are additive paths/rules, e.g. "anything → Done needs a comment"); in CONTROLLED they are explicit paths.
- Same-state "move" is never a transition: not checked, no rules, no event, no revision.
- Switching FLEXIBLE → CONTROLLED (validate/apply report, not blocking): lists states that would have **no outgoing path** (tickets there can only be reopened by an admin editing the workflow), counts of live tickets in them, and states with no incoming path. Apply is allowed; tickets keep their state and history. CONTROLLED → FLEXIBLE lists states that would turn free (those with no explicit paths) — this is a loosening and is shown as such.
- **System rules are not rules in the table.** They stay hard-coded in `apply_status_change`, run for every transition including free moves, and run **before** admin rules so admin rules cannot weaken or reorder them: (S1) TASK→DONE-category with unfinished Subtasks; (S2) reopening (target not DONE/CANCELED) under an archived parent; (S3) target DONE-category with open blockers (waived edges excluded). Admin `Validate` rules may add stricter equivalents (e.g. "no open blockers" for target Review) but the editor shows S1–S3 as locked rows, and the API has no field to switch them off.

## 3. Transition data model (migration 0010, shipped in 0008_after_v0_5_4)

`workflow_transitions` is extended in place (existing rows are kept):

```
id uuid PK (backfilled gen_random_uuid(); old composite PK dropped)
project_id uuid NOT NULL (backfilled from from_status.project_id)  -- + FK workflows
name text NOT NULL (backfilled "<from name> → <to name>"), UNIQUE (project_id, lower(name)) where not retired
from_status_id uuid NULL        -- NULL = all states; CHECK (from_status_id IS NULL OR from_status_id <> to_status_id)
to_status_id uuid NOT NULL
type_ids uuid[] NULL            -- NULL = all ticket types
hierarchy_kinds text[] NULL     -- NULL = all (EPIC/TASK/SUBTASK)
rules jsonb NOT NULL DEFAULT '[]'
position int NOT NULL, created_at, updated_at
UNIQUE (project_id, from_status_id, to_status_id, name) is implied by name uniqueness
```
`delete_state` keeps deleting transitions touching a retired state (and, new, reports them in the delete impact).

`workflows` gains `mode`, `updated_at`, `updated_by`.
New `workflow_drafts(project_id, author_id, base_version bigint, body jsonb, updated_at, PK(project_id, author_id))` — a private draft per admin; `body = {mode, transitions:[…]}` (state edits are not part of the draft, see §8).
Status history for "was in state X" validators: derived from `ticket_revisions.snapshot->>'statusId'` (already stored per revision) — no new table; an index on `(ticket_id, revision_no)` exists.

### Rule model (`rules` JSON, typed in Rust with serde, unknown kinds rejected; ≤ 20 rules, ≤ 16 KiB per transition)

Four groups, matching the design (Restrict / Request input / Validate / Perform action):

1. **Restrict** (who may execute; evaluated first, failure reveals nothing but `transition_forbidden`):
   `{kind:"ROLE", atLeast:"EDITOR"|"ADMIN"}`, `{kind:"USERS", userIds:[…]}`, `{kind:"ASSIGNEE"}` (actor is the ticket assignee), `{kind:"CREATOR"}`, `{kind:"REQUESTER"}` (needs PFI-084's requester column; implemented only once the tickets agent has published the column name — until then the validator rejects `REQUESTER` with `unsupported_rule`). Multiple restrict rules are OR-ed (any one suffices); no restrict rule = anyone who may edit the ticket. Viewer/non-participants never reach rules (edit permission is checked first).
2. **Request input** (`{kind:"INPUT", fields:[{field, required:true}], reason?:"REQUIRED", comment?:"REQUIRED"}`): fields ⊆ `assignee, priority, dueOn, estimate, labels, description, type, requester (084)`; `reason` = short text stored with the transition (event facts + activity data); `comment` = a normal ticket comment written in the same transaction by the actor.
3. **Validate** (checked on the state **after** the supplied inputs are applied): `{kind:"FIELD", field, op, value?}` with per-field operator sets (`NOT_EMPTY`, `EMPTY`, `EQ`, `NE`, `IN` for enums/ids; `GT/GTE/LT/LTE` for dates/numbers; value-less ops carry no value); `{kind:"WAS_IN_STATE", statusId, negate?}` (revision history); `{kind:"CHILDREN_FINISHED"}` and `{kind:"NO_OPEN_BLOCKERS"}` (the same predicates as S1/S3 but for any target).
4. **Perform action** — **not stored on the transition.** It is an Automation rule (PFI-066/067) whose trigger is `ticket.status_changed` with condition `transitionId = <id>`. The editor lists the rules bound to a transition (read through an automation-owned query, see §10) and links to the rule builder pre-filled with the project, trigger and transitionId. No second execution engine, no action list in `workflow_transitions`. Deleting a transition marks bound automation rules as needing attention (automation owns the reaction; contract §10).

Why one "INPUT" rule and not a separate "required field" validator: input requests are resolved against the ticket's *current* values (§5), validators only judge the final state; the editor shows both under one "필수 입력" heading when the same field is used.

## 4. Where it runs: one server pipeline

`apply_status_change` becomes (signature gains a `TransitionRequest { transition_id: Option<Uuid>, inputs, reason, comment }` and the caller kind for the event; existing callers pass a default):

1. revision check; target state active (unchanged); `status_id == old.status_id` → `Unchanged` **before anything else** (also before system rules, as today after S1; S1 for TASK→DONE on same state stays as it is today to keep behaviour byte-for-byte: it currently returns the error even when same-state; I keep that order).
2. Resolve policy: `restricted`, `candidates` (§2). No candidates and `!restricted` → free move (`transition_id = None`, no admin rules). No candidates and `restricted` → `forbidden "workflow transition is not allowed"` (same code/status as today, plus `code: transition_not_allowed`). One candidate → it (a supplied different `transitionId` → `transition_selection_invalid`). Several → `transitionId` required, else `409 transition_selection_required` with `candidates:[{id,name}]`.
3. System rules S1–S3 (unchanged queries, same error codes: `unfinished_subtasks`, `parent_archived`, `dependency_blocked`).
4. Admin rules of the chosen transition, collecting **all** failures: Restrict → Input (apply supplied values to an in-memory copy; fields with an existing valid value are satisfied and need no input) → Validate. All problems are returned together (§7).
5. Write: one `UPDATE tickets` (status + supplied field values, `revision_no+1`), labels/comment/reason in the same tx, `save_snapshot`, `record_change("ticket.status_changed", facts+transition)`. Field writes reuse the validation helpers of `update_ticket` (`check_assignee`, estimate/priority/labels resolvers) extracted into a shared `apply_field_inputs`; if an input fails them the whole transition fails (nothing written).
6. The caller's transaction commits (command idempotency record, `platform::finish`) — **post-transition actions are never in this transaction.**

Concurrency: the ticket row is already `FOR UPDATE`; the project row is locked by `move_ticket`/planning. For `change_status`/bulk the workflow row is read `FOR SHARE` in step 2 so a concurrent `apply` of a new definition (takes `FOR UPDATE` on `workflows`) is ordered strictly before or after the transition — a transition sees one definition version, and records it (`workflowVersion` in event facts).

Permissions order: workspace/project visibility (hidden ⇒ not found) → editor role → channel access → transition Restrict rules. Failure details never include rule parameters (user lists), only the rule kind that failed for validators/inputs; Restrict failure = `transition_forbidden` only.

## 5. Required inputs, existing values, hidden fields

- Per `INPUT` field the server computes `hasValue` from the ticket *as it will be* (existing value or supplied value). Missing = no value in either. Existing valid values are **never requested again**; a supplied value for a field that already has one **overwrites** it (UI offers it pre-filled "기존 값 자동 입력, 수정 가능"). Empty strings count as missing.
- `reason`/`comment` are requested only when the chosen transition's rules require them (never a global requirement).
- **Hidden fields** (PFI-084 display settings are a client display preference): the server ignores display settings; the options response always lists a rule-required field, the UI shows it in the transition dialog even if the detail panel hides it.
- Values the person may not see are not echoed: `currentValue` in options is only included for fields readable under the ticket's normal read access; assignee/requester display uses the existing OPT_OUT-safe person projection (no details of OPT_OUT persons, only an id-less "not shown" marker).
- Server-owned values (ids, author, time, executing principal, revision) are never accepted as inputs.

## 6. Create / copy / move / mirror / restore / bulk / multi-path semantics

| Operation | Rule |
|---|---|
| **Create** (`ticket_create`, REST, automation create action) | Not a transition. Lands in the initial state (existing rule kept); no admin rules, in FLEXIBLE and CONTROLLED. Same-state ⇒ nothing. |
| **Copy** (tickets agent) | A creation in the target project: initial state of the *target* workflow, never a transition, no rules, no `status_changed` event (`ticket.copied` only). Choosing a different non-initial start state is out of scope (existing invariant "new tickets start in the initial state" holds; automation Copy's "초기 상태 추천" = the target's initial state). |
| **Move to another project** | Not a transition in the source workflow. The target state is explicit in the move request and must be an active state of the **target** project; it is a *mapping*, not a path: no source/target admin rules, no `from→to` check, but S2 (archived parent) and S3 (target DONE + open blockers) are re-evaluated for the target state (a Move must not smuggle a ticket into DONE past a blocker). Event: `ticket.project_moved` (tickets agent) with from/to state ids; it does **not** also emit `ticket.status_changed`. Requested contract: tickets calls `workflow::check_system_rules(tx, ticket, target_state_category)`, which I will export from the same module (see §10). |
| **Mirror placement** | Per-project placement, not the source's state: no transition checks, no rules, never `ticket.status_changed`; events `ticket.mirror_*`. A source's real transition applies to the source ticket only and mirrors follow by reference. |
| **Restore revision** | Status is not a restorable field ⇒ no transition. If a future change adds status to `RESTORABLE_FIELDS`, it must go through `apply_status_change` as a normal transition (then inputs/rules apply). Documented here and pinned by a test. |
| **Trash restore / unarchive** | Do not change status. (Reopen under archived parent stays S2.) |
| **Bulk** | One transition per item through the same pipeline; each item reports its own result. A bulk status change cannot supply per-item inputs ⇒ items whose chosen transition needs input/reason/comment fail with `transition_input_required` (reported per item, others proceed — existing per-item semantics). Bulk may pass one `transitionId`/`inputs` set that applies to every item that has that transition. |
| **Board drop** | `move_ticket` with a state change: pipeline as above, **atomic with the reorder** (same tx as today). Pre-transition failure ⇒ no status change and **no reposition** (today a failed status change already aborts before `reposition`; kept). Drop in the same column = reorder only (no transition). |
| **Multi-path** | `candidates > 1` ⇒ caller picks `transitionId`. UI: dialog lists transition names only if > 1; exactly 1 ⇒ no picker (still shows input form if needed). Non-interactive: `transition_selection_required` (§7). Automation "change status" action: either names a `transitionId` or the target must resolve to exactly one candidate. |

## 7. Non-interactive error contract (REST/MCP/automation)

Status codes: keep `403` for "not allowed/forbidden", `409` conflicts, `422` for missing input/validation. Body always the existing error envelope (`code`, `message`) plus a typed `details` object (existing `conflict_extra` mechanism). All problems of one attempt are listed together.

| code | HTTP | details |
|---|---|---|
| `transition_not_allowed` | 403 | `fromStatusId, toStatusId, mode` (message text unchanged: "workflow transition is not allowed") |
| `transition_forbidden` | 403 | `transitionId, name` only |
| `transition_selection_required` | 409 | `candidates:[{id,name}]` |
| `transition_selection_invalid` | 422 | `transitionId`, `candidates` |
| `transition_input_required` | 422 | `missing:[{field, rule:"INPUT"}]`, `reasonRequired`, `commentRequired` |
| `transition_validation_failed` | 422 | `failures:[{ruleIndex, kind, field?, op?, expected?}]` (no values the caller cannot read) |
| existing system codes | 409 | `unfinished_subtasks`, `parent_archived`, `dependency_blocked` unchanged |
| `workflow_version_conflict` | 409 | `currentVersion` (draft/apply/states) |

MCP: `ticket_change_status` and `ticket_move` accept optional `transitionId`, `inputs` (object keyed by field), `reason`, `comment`; errors are returned as structured tool errors with the same `code`/`details`. Nothing is UI-only: validation lives in the core function.

Preflight (UI needs it, MCP/API may use it): `GET /v1/tickets/{id}/transitions?toStatusId=` → `{fromStatusId, mode, options:[{transitionId|null, name, toStatusId, allowed, blocked:{code,…}|null, inputs:[{field, required, hasValue, current?}], reasonRequired, commentRequired}]}`. Computed by the same resolver as step 2/4 (a dry run that never writes); the real command re-validates (server is the authority; a stale preflight just fails with the codes above). MCP tool `ticket_transition_options` (read).

## 8. Events and commit boundaries (CONTRACTS §1)

- `ticket.status_changed` keeps `ticketId, fromStatusId, toStatusId, revisionNo, before, after` and adds `transitionId` (null for a free move), `transitionName`, `workflowVersion`, `inputs` = `{fields:[names of fields set by the transition], reasonProvided:bool, commentId?}` (no values, so nothing hidden/private leaks into the event bus; the reason text is stored in `activity_entries.data` which is permission-scoped like other activity).
- New `project.workflow_changed` (`target_kind=PROJECT`, facts `projectId, version, mode, transitionsAdded/Removed/Changed:int, statesTouched`). Emitted by `apply` (and by state commands? — **no**: state create/update/delete keep today's behaviour and emit nothing new; I will add the same event for them only if the lead wants it, as a cheap addition). Audit: written to the audit log like other admin changes.
- Actor: transitions by a person/MCP are `USER` events as today. Automation-driven transitions are executed through the same function with `actor_user_id = rule's approving principal` and `actor_kind = AUTOMATION` + `automationRuleId/RunId` (PFI-070 contract); the pipeline takes an `Origin` argument for that and applies Restrict rules against **that principal**, not a superuser.
- Order: pre-transition checks → single DB transaction commit (status + inputs + comment + snapshot + activity + event + outbox) → outbox consumers (notifications, **automation**) run afterwards with at-least-once delivery. A failing action cannot roll back the status. Automation records the failure as its own run row; recovery = rerun from the failed action (automation owns idempotency keys per `(runId, actionIndex)` so a successful action is never repeated).
- Loop guard stays in automation (depth, no reaction to own events by default). The workflow pipeline adds nothing that re-enters itself.

## 9. Editor, draft, validate, apply (PFI-063)

States stay **instant commands** (existing `POST/PATCH/DELETE …/workflow/states`, version-checked, unchanged semantics), because tickets depend on them immediately. The *draft* covers `mode` + `transitions` (incl. rules). Editor flow: open → `GET …/workflow` (extended: `mode`, `transitions`, `draft` for the caller) → edit locally → `PUT …/workflow/draft` (save, `baseVersion`) → `POST …/workflow/validate` → `POST …/workflow/apply`.

- `validate` (read-only, admin): structural checks (names unique, from≠to, states active, rules parse and are supported, ≤ limits, no rule that tries to disable S1–S3 — there is no such field), plus **impact** computed from the live DB: transitions added/removed/changed; per state the count of live tickets, states left without outgoing path under CONTROLLED, free→restricted and restricted→free source states, tickets whose current state is no longer reachable from anywhere (info only), transitions referencing retired states (blocking error), Automation rules bound to removed transitions (from automation query). Result: `{valid, errors:[…], warnings:[…], impact:{…}}`; errors block apply, warnings need explicit `acknowledge:true` (not a separate round trip: apply takes `acknowledgedWarnings:[codes]`).
- `apply` (admin, single tx): lock `workflows` row; compare `expectedWorkflowVersion` (conflict ⇒ 409 `workflow_version_conflict` with `currentVersion` **and the current definition** so the UI can show "최신 상태 비교" without a second request); re-run validation inside the tx; diff-apply (unchanged transitions keep ids so automation bindings survive; renamed = same id); set mode; bump version; delete the caller's draft; emit `project.workflow_changed`; return new version + definition. Idempotent via `Idempotency-Key`.
- Draft rebase: after a conflict the UI shows my draft vs. latest; "최신 기준으로 다시 검증" = `PUT draft` with the new `baseVersion` after the admin confirmed (no automatic overwrite, no auto-merge). State edits made from inside the editor bump the version; the editor adopts the returned version as the draft's `baseVersion` (the draft's references are by id, validated again at apply).
- Draft table is per admin; at most 1 draft per (project, admin), 256 KiB; drafts of removed admins are ignored/cleaned at next save. Draft body is untrusted: re-validated at apply, never applied directly.
- Permissions: read `workflow` = any project participant as today (rules shown with restrict parameters only to admins; others see names/paths only); draft/validate/apply/states = project ADMIN (`require_project_admin`); web/API/MCP the same.
- Delete impact: deleting a state/transition is shown before apply (counts above); `delete_state` itself keeps its guards (initial, last NOT_STARTED/DONE, tickets present).
- Client (063): full-area editor opened from the Work **Workflow button** and the settings **WorkflowCard** (both entries kept); existing intent `{openWorkflow: projectId}` generalises to a route + `returnTo` in `location.state` (exact URL decided against `router` in 063; direct link = that project's Work); list ↔ graph ↔ settings panes by available width (graph hidden on narrow ⇒ transition list); unsaved-change guard (save draft & leave / discard / continue); success stays on screen with the new version.

## 10. Cross-area contracts and requests

- **Tickets agent (054–058, 084):** (a) Copy/Create/Mirror never call `apply_status_change`; Move calls `workflow::check_system_rules` for the target state (I export it from `work/tickets.rs`; signature `(tx, ticket, target_state_id) -> Result<(), CoreError>` running S2+S3 only, no path/rules). (b) `requester` column name/type for the `REQUESTER` restrict rule and the `requester` input field — please publish in your design note; until then the field is rejected as unsupported. (c) `ticket.project_moved` carries `fromStatusId/toStatusId`; no extra `status_changed`.
- **Automation agent (066–073):** (a) Trigger `ticket.status_changed` filter fields: `fromStatusId, toStatusId, transitionId, before.*, after.*`; (b) a *transition* action calls `work::change_status`-equivalent with `{ticketId, expectedRevision, toStatusId|transitionId, inputs, reason, comment, origin: AUTOMATION(ruleId, runId, approver)}`; errors surface as the codes in §7 and are recorded as a run failure, never retried automatically unless the code is a version conflict; (c) workflow needs from automation: `rules_for_transition(tx, project_id, transition_id) -> Vec<{ruleId,name,status}>` (read) and a hook on transition deletion (`transition_removed(transition_ids)` → mark rules "needs attention"); I'll call these through a small trait/fn pointer module `workflow::automation_hooks` that defaults to "none" until automation merges, so neither branch blocks the other. Migration order is fine: 0010 references no automation table.
- **UI agent:** transition dialog should use the ui primitives (modal/form fields) once published; I'll ask for the exact names then.
- **Lead:** MCP catalog impact estimate (final numbers in the 063/064 report): +2 tools (`ticket_transition_options`, `workflow_apply` with `validateOnly`), extended `project_workflow` output and 4 optional properties on `ticket_change_status`/`ticket_move`; est. +2.5–3.5 KB. Open decision: whether state commands should also emit `project.workflow_changed` (default: no).

## 11. Hidden-target / empty-set conservative semantics (for 068/070 agreement)

Workflow side: validators and `CHILDREN_FINISHED` look at *all* children regardless of what the actor can read (it is a system integrity rule, not a view), but the **failure details** reveal only counts the actor may see, never titles/keys of children outside their read scope. For Automation conditions over target sets (PFI-068): proposal — a set condition evaluates over *all* targets the rule's approved scope may read; targets outside scope count as **not satisfying** a "all/any done" test (conservative: unknown ≠ done); an empty set satisfies `NONE` and fails `ALL`/`ANY` (explicit empty-set contract shown in the UI). Needs agreement from the automation agent.

## 12. Test plan

Server (integration, `server/tests/integration/`, one module `workflow_transitions.rs` + states tests kept):
1. Policy preservation: seed rows directly (as legacy), run migration-style fixture, assert for every (X,Y) in a 4–5 state project that new `allowed` == old query result; project without rows is free; mode default FLEXIBLE.
2. FLEXIBLE/CONTROLLED matrices incl. `from=ALL`, type/hierarchy filters, same-state reorder, source with no paths in CONTROLLED.
3. System rules S1–S3 still enforced for free moves, admin transitions and via every entry (REST, MCP, bulk, board drop), and admin rules cannot override (a transition rule set that "allows" never skips them).
4. Resolution: 0/1/N candidates, invalid `transitionId`, error codes/details of §7, all failures reported together.
5. Inputs: existing value satisfies (not requested), supplied value overwrites, empty counts missing, reason/comment required only for the chosen transition, comment created in same revision, hidden-field-required still requested, atomicity (validator fails ⇒ no status, no field, no comment, no reorder, no event/outbox rows, idempotency key not consumed).
6. Restrict rules per actor (viewer/editor/admin/assignee/creator/user list), hidden ticket ⇒ 404, forbidden leaks no rule data.
7. Events: `status_changed` facts (`transitionId`, `inputs` summary, no values), free move null transitionId, no event for same-state, reorder-only; `project.workflow_changed` on apply; actor kinds for automation origin; outbox consumer failure does not affect committed status.
8. Editor: draft save/load per admin, validate impact numbers vs DB, apply happy path, conflict returns current definition, stale draft rejected, two concurrent applies ⇒ exactly one wins (control order with the lock, no sleeps), state deleted while draft references it, retired state, limits, non-admin 403, idempotent apply.
9. Create/copy-hook/restore/trash-restore/unarchive do not change status or evaluate rules (pins §6).
10. Migration test: apply the workflow migration (planned as 0010, shipped in 0008_after_v0_5_4) on a DB with legacy rows (via `sqlx::test` fixture applying 0001–0007 then insert, then 0008 — or the repo's migration test helper), ids/names/project_id backfilled, constraint checks.
Client: component tests for the editor (list/graph/panel by width, draft guard, conflict compare), transition dialog (0/1/N paths, prefilled existing values, hidden-required field shown, failure keeps input, no double submit, Esc order), board drop rollback visual state; MCP catalog size test updated; `contract:check`. e2e (lead, at integration): board drop with required input, CONTROLLED rejection, conflict between two admins.

## 13. Delivery split (after lead's go-ahead)

Commit 1 migration 0010 (shipped in 0008_after_v0_5_4) + core model/resolver + system-rule refactor (behaviour-neutral, tests 1–3). Commit 2 transition pipeline (inputs, rules, errors, events) + REST/MCP params + preflight (064 server). Commit 3 definition/draft/validate/apply API + MCP `workflow_apply` (063 server). Commit 4 client editor (063). Commit 5 client transition dialog (064). `.sqlx` regenerated with own DB `pfi6_sqlx_3`.

## 14. Open items needing the lead

1. Confirm: Copy/Create stay "initial state only" (no choosing another start state) — consistent with the existing invariant and tickets' Copy design.
2. Confirm: `from = ALL` transitions do not make a FLEXIBLE source "restricted" (additive only).
3. Confirm: Perform-action is an Automation rule bound by `transitionId` (nothing stored in workflow), requiring the two hooks in §10 from the automation agent.
4. Confirm the REQUESTER restrict/input dependency on PFI-084 naming.
5. Whether state commands should also emit `project.workflow_changed` (default no).
