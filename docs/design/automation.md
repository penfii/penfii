# Automation platform — design (PFI-066 … 073, contract ticket PFI-070)

Branch `pfi6/automation`, migration `0011_pfi6_automation.sql` (working name; shipped as the "automation" section of `database/migrations/0008_after_v0_5_4.sql`). Based on main 5ad0f85 (+334d5e3). Policies marked **[confirmed]** come from
the tickets' "확정 제품 정책 (2026-12-09)"; everything else is my decision from the code and can be challenged by the lead.

## 0. What the code gives us today (investigated)

| Area | Fact (file) | Consequence |
|---|---|---|
| Events | `events::emit` writes `domain_events` + `outbox` in the command's transaction; `actor_kind` is `USER`/`SYSTEM` (or `INTEGRATION` via `emit_with_kind`); `actor_user_id` and `initiated_by_user_id` get the same value; `command_id` = MCP call id inside MCP (`origin.rs`). `domain_events.actor_kind` has **no** CHECK. | Adding `AUTOMATION` needs no DDL there; `emit_with_kind` must learn a separate `initiated_by`. |
| Delivery | `fan_out` → one `consumer_receipts` row per interested consumer; at-least-once; `PgConsumer` runs inside the receipt transaction (savepoint per event, retry/backoff/DEAD), `ExternalConsumer` uses a lease. Registry is a fixed list in `consumers.rs`; workers start in `core-api/main.rs` under `PENFII_WORKER`. | The automation consumer is registered there. A `PgConsumer` may not call commands (they own their transaction), so it only *matches and enqueues*; a separate runner executes. |
| Facts | `work/changes.rs::with_before_after` adds `before`/`after` of filterable fields (project, channel, status, statusCategory, type, priority, assignee, labelIds, dueOn, parentId, title, estimate, schedule) to ticket events; link/plan events carry identical before/after. | Event filters and "changed from/to" conditions need no new facts for current kinds. |
| Existing kinds | `ticket.created/updated/field_changed/status_changed/assigned/archived/unarchived/trashed/restored(_from_trash)/purged/reordered/commented/comment_edited/comment_deleted/dependency_added|removed|waived|restored/related_added|removed/milestones_changed/sprint_changed/file_attached|detached`, `sprint.started|closed`, `message.*`, `reminder.due`, `member.*`, `project.grant_*`, … | Trigger catalogue maps onto these (see §3). Round-6 kinds come from CONTRACTS.md §1. |
| Commands | All ticket commands take `(pool, actor_id, …, idem)`; permission is decided inside from `actor_id` (`require_project_role`, `require_ticket_editor`, `visibility::*`); idempotency via `platform::replay/finish` on `penfii.commands` (same transaction as the effect). | Exact "did this step apply?" probe is possible from `commands` (see §6). |
| Actors | `users.kind IN ('HUMAN','INTEGRATION')`, `integration_actors(user_id, workspace_id)`, trigger forbids integration actors as workspace members (0002). Webhooks use such an actor as message author. | Same pattern for an `AUTOMATION` actor. |
| Revisions | `ticket_revisions.actor_kind CHECK IN ('USER','SYSTEM')` and `save_snapshot` hard-codes `'USER'`. | Must widen the CHECK and let `save_snapshot` record the automation context. |
| Schedulers | `reminders::spawn`, `planning::spawn_archive_scheduler`: poll + row lock + `SKIP LOCKED`; `lifecycle::spawn_worker/pause`. | Reuse for the time trigger and the run executor. |

## 1. Rule model

```
automation_rules (identity, owner, scope, state)      one row per rule
  └─ automation_rule_versions                           1 mutable DRAFT row + immutable PUBLISHED rows (v1, v2 …)
        definition jsonb  = { trigger, branches[], settings }
  └─ automation_approvals                               who approved which version/scope when (history; re-approval adds a row)
  └─ automation_runs → automation_run_steps             execution records
```

* **Scope** (`scope_kind`): `PROJECT` (rule lives in a project's settings; scope = that project, automatic) or `WORKSPACE`
  (profile-settings "Automation"; explicit list of projects). Channels the rule may post to / read are an explicit part of the
  *approved scope* (`{projectIds[], channelIds[]}`), never implied. **[confirmed]**
* **Owner (책임자)** = `owner_user_id`: an active workspace member, suggested = current user, shown in the list, may be changed by a
  manager. **Approver** = the admin who activated the version (server-set from the session; never typed). Distinct fields. **[confirmed]**
* **Logical principal** = the workspace's "Penfii Automation" actor (§5). Read-only in UI.
* **Versions**: editing always touches the single DRAFT row (`draft_revision` for optimistic concurrency → `version_conflict`).
  `validate` and `preview` run against the draft. **Activate** = (a) validation passes, (b) current user holds the approval authority for the
  full scope, (c) the draft is copied to a new immutable `version_no`, an approval row is written, `active_version_id` moves, (d) the draft
  stays as the base for the next edit. The old active version keeps serving running runs; queued runs created from it still execute with
  *their* version (they are bound at enqueue time). Rollback = "restore version as draft" (no silent re-activation).
* **States** (`automation_rules.state`): `DRAFT` (never activated), `ACTIVE`, `DISABLED` (by a person), `SUSPENDED` (by the system:
  `APPROVAL_LOST`, `TARGET_ARCHIVED`, `REPEATED_FAILURES`, `SCOPE_INVALID`, `TRANSITION_REMOVED`) with `suspended_reason`, `DELETED` (soft). Only ACTIVE rules enqueue runs.
* **Disable/delete** **[decided]**: queued (not started) runs become `CANCELED(RULE_DISABLED)`; a running run finishes its *current step*
  and stops (`CANCELED`), already-successful steps are never undone. History stays readable until retention. Delete is soft; the rule
  name remains in history.
* **Templates (PFI-072)**: static Rust catalogue of definition skeletons + a `needs[]` list (project/state/channel/assignee). `instantiate`
  returns/creates a **DRAFT** rule using the same create path; never auto-activated; no engine of its own. Nine templates from the ticket.
  "Reviewer" = assignee or notify target (no new field). Parent-completion template just does a status change through the normal command, so
  open-subtask / blocking rules still apply.

### Definition JSON (versioned `schema: 1`, validated by Rust types, unknown keys rejected)

```jsonc
{ "schema": 1,
  "trigger": { "kind": "EVENT|SCHEDULE|DUE_DATE|MANUAL", … },
  "branches": [                                   // ordered; first match wins when mode=IF_ELSE, all matching when mode=ALL
    { "name": "…", "when": <Condition>|null, "else": false, "actions": [ <Action>… ] } ],
  "branchMode": "IF_ELSE|ALL",
  "settings": { "allowChain": false, "maxDepth": 3, "failureNotify": "OWNER|OWNER_AND_APPROVER|NONE", "timeZone": "Asia/Seoul" } }
```
Limits: ≤ 10 branches, ≤ 20 actions per rule, condition depth ≤ 5, ≤ 50 leaf conditions, text ≤ 4 000 chars. Server validates; non-interactive callers get
structured errors with a JSON pointer (`/branches/1/actions/0/params/statusId`, code `missing_input|invalid_reference|out_of_scope|…`) **[contract §5]**.

## 2. Execution principal and permissions (core of PFI-070)

**Principle: automation may do what its *approver may currently do*, only inside the *approved scope*, only with the allow-listed
action kinds, and is recorded as the logical actor "Penfii Automation".** No SYSTEM bypass, no inherited unlimited admin rights.

Mechanism (smallest sufficient change):
1. `AutomationContext { rule_id, run_id, version_no, approver_id, trigger_actor_id, depth, lineage }` in a task-local next to
   `origin::McpCall` (`origin::within_automation`). The executor calls the normal core command with `actor_id = approver`, **so every existing
   permission, revision, workflow, required-input and validation rule runs unchanged against the approver's *current* rights** (re-check at run time for free).
2. Before each step the executor additionally checks the **scope**: target project/channel ∈ `approved_scope` (else step `BLOCKED(OUT_OF_SCOPE)`), action kind is
   allowed (no permanent delete, no admin/role/grant/webhook/OAuth actions, no external HTTP), approval still valid (§4).
3. The **recording points** swap identity when a context is present: `events::emit*` writes `actor_kind='AUTOMATION'`, `actor_user_id` = the workspace's
   automation actor, `initiated_by_user_id` = approver, and adds facts `automationRuleId`, `automationRunId`, `automationVersion`,
   `automationDepth`, `triggeredByUserId`; `work::changes::save_snapshot` writes `actor_kind='AUTOMATION'` (+ `security_context.automation{ruleId,runId}`),
   `actor_user_id` = automation actor, `initiated_by` = approver; Activity entries, audit entries (`audit_data` gains `via:"automation"`, rule/run ids), ticket author of
   created tickets and comment/message author = the automation actor (honest: never the approver or the original actor). `command_id` = run id (step-level
   idempotency key is separate).
   Touch list in shared code: `events.rs`, `origin.rs`, `work/changes.rs`, `work/activity.rs`, author columns in `create_ticket`/`create_comment`/message send — each a
   one-line "if automation context" switch. **Needs the lead's OK because workflow/tickets agents edit neighbouring functions** (see Open questions Q1).
4. Why not run as the automation user with its own grants? It would need a second permission model (and a way to keep it equal to the approver's) on every path
   (`project_role`, `visibility`, channel checks). The approver-subject model reuses the one decided by the server today and guarantees "never more than the approver".

Reading for conditions/variables: loader functions take the approver id and use `visibility::tickets/channels/projects` plus the scope list. Anything
invisible or out of scope is **absent**, never an error that reveals existence.

**Information-leak rules (**[confirmed]** "권한 없는 데이터 우회 노출 금지"):**
* Condition over hidden targets is evaluated conservatively (§7). Run logs/previews mask values from targets the *viewer* cannot read ("비공개 대상 N건").
* A variable that expands ticket-derived text into a **channel message** is allowed only if the channel is a channel of an in-scope project, or the
  admin approved that channel with `disclosure_ack=true` (the approval screen states that members of that channel will see project information). Otherwise validation fails
  (`channel_disclosure_not_approved`). Variables are escaped: no `@mention`/`#channel` expansion from data, Markdown control characters escaped, length-capped (500/var).
* Private channel names/ids never appear in another project's rule UI: channel search is limited to channels the approver is a member of *and* the current editor may see.
* Restricted-channel tickets: Copy/Move blocked when the restricted-channel scope cannot be preserved (tickets agent's command refuses; automation surfaces it as `BLOCKED(WORKFLOW_OR_POLICY)`).

## 3. Triggers (PFI-067)

| Trigger | Config | Source |
|---|---|---|
| `EVENT` | `eventKind` (catalogue below), `filters` (project/type/status/priority/label/assignee … on `after`; "changed from X to Y" on `before`→`after`; `onlyFields[]` for `ticket.updated`/`field_changed`) | `domain_events` via the consumer |
| `SCHEDULE` | `every: DAILY|WEEKLY(days)|MONTHLY(day)|HOURLY(n)`, `time`, `timeZone` (IANA, suggest account → project), `missed: SKIP|RUN_ONCE`, `targetFilter` (optional; selects tickets in scope using the existing filter vocabulary, ≤ 50) | scheduler worker |
| `DUE_DATE` | `when: BEFORE(n days)|TODAY|OVERDUE(every day up to n)`, `time`, `timeZone`, `targetFilter` | scheduler worker over `tickets.due_on` |
| `MANUAL` | `buttonLabel` (default rule name), `targetKind: TICKET|PROJECT`, `runnableBy: EDITOR|ADMIN` (project role of the person pressing), `variables[]` (required inputs), `maxTargets` (≤ 25) | API/MCP/web button |

**Event catalogue** (binds to exact kinds; Round-6 kinds from CONTRACTS §1): ticket created, updated, field changed (per field: assignee, priority, type,
labels, schedule, due date, estimate, title/description), status changed (optional `transitionId`, from/to state or category), archived/unarchived, trashed/restored,
commented, relation added/removed, dependency added/removed, parent changed, sprint changed, milestones changed, `ticket.copied`, `ticket.project_moved`,
`ticket.mirror_added|removed|placed`, `ticket.stakeholders_changed`, `sprint.started|closed`. Source status change and mirror placement are **different kinds** and
never merge **[confirmed]**.

**Only successful changes**: events exist only after their command committed, so failed/rejected changes never trigger.

**Duplicate / nested events**: dedupe key per (rule, `command_id`, target): one command that emits several kinds a rule could match (copy → `ticket.created` + `ticket.copied`)
runs once, for the first kind in fixed priority (specific before generic). Moves emit only `ticket.project_moved` (not created). Request to the tickets agent: `ticket.created` facts get
`origin: NEW|COPY|FROM_MESSAGE` so rules can distinguish (Q3).

**Chain / loop** (**[confirmed]** default off): events with `actor_kind='AUTOMATION'` are *skipped by every rule* unless `settings.allowChain=true` on the rule being considered; then
the guard in §6 applies. Own-rule re-entry is always blocked (lineage contains the rule id → `BLOCKED_LOOP`), even with allowChain.

**Scheduling contract** (decides "누락·중복·재기동·시간대 경계"):
* One occurrence = (rule, version-independent local date-time `YYYY-MM-DDTHH:MM` in the rule's time zone); `dedupe_key = 'sched:' || occurrence`. `UNIQUE(rule_id, dedupe_key)` makes
  duplicates across ticks, restarts and multiple core-api instances impossible. Scheduler tick every 30 s, `FOR UPDATE SKIP LOCKED` on `automation_schedules.next_due_at`.
* The version in force **at fire time** runs the occurrence.
* Missed (process down, rule suspended and re-enabled): `RUN_ONCE` = a single catch-up run for the latest missed occurrence if it is within `min(24 h, one period)`; older
  occurrences are recorded as `SKIPPED(MISSED)` runs (visible in history, no actions); `SKIP` = all missed are recorded `SKIPPED(MISSED)`. **Default `RUN_ONCE`** (a weekly report after a restart still
  goes out, once). Enabling/activating a rule never back-fills before the activation time.
* DST: a nonexistent local time (spring gap) fires at the first valid instant after the gap; an ambiguous time (fall back) fires only for the first occurrence. Computation is in the rule's IANA zone (validated
  against `pg_timezone_names`, like reminders). Zone changes apply from the next occurrence.
* DUE_DATE key = `('due', ticket_id, due_on, kind, n)` → at most one run per ticket per due-date value; changing the due date re-arms it.

**Manual runs**: the person pressing must read the target (hidden ⇒ not found) and hold `runnableBy`; only rules whose `runnableBy` they satisfy are offered. Multi-target runs
(≤ `maxTargets`, one run per target, `dedupe_key = 'manual:'||request_id||target` for double-submit safety) are confirmed with the approved scope and count before start. The result is
"accepted" with run ids (async), not the action results.

## 4. Approval, loss of approval, re-approval **[confirmed]**

* **Authority to approve**: project admin → may approve a scope of projects where they hold ADMIN (+ channels of those projects they belong to);
  workspace OWNER/ADMIN → any projects/channels in the workspace they can access, and is the only one who may add a project/channel outside the rule's own project (cross-project/channel).
* **Validity check** `approval_valid(rule, version)` (pure DB read): approver is an active workspace member; still holds the required authority over **every** project in the approved scope;
  each approved channel exists and is not archived. Evaluated (a) at activation, (b) at the start of every run, (c) before each step (cheap, same query), (d) by a sweep when
  `member.removed|role_changed`, `project.grant_set|removed`, `project.team_*`, `team.member_*` events arrive (consumer enqueues a re-check of the rules approved by that user).
* **Loss** → rule `SUSPENDED(APPROVAL_LOST)`; the run that noticed it is `BLOCKED_PERMISSION` (steps already succeeded stay); nothing else is lost; owner and workspace admins get an Inbox item.
* **A closed target** (PFI-178): when the approver still holds the authority but a channel in the approved scope is archived or in the trash, the rule is `SUSPENDED(TARGET_ARCHIVED)` (`suspended_target_kind`/`suspended_target_id` name the channel) and the run that noticed it is `CANCELED(target_archived)`, not `BLOCKED_PERMISSION`. The sweep (once a minute) finds it without a run. The list and the Inbox item say so, and name the channel only to a person who may read it. Restoring the channel does not reactivate the rule and sends nothing that was queued (queued runs were cancelled when the rule stopped): a person approves it again. A lost approval wins when both are true. A project that is archived or in the trash does not suspend its rules: its runs are cancelled and the rules wait (PFI-156).
* **Re-approval**: only a person who currently has the authority, through `POST …/reapprove`: server returns the scope + diff (`GET`), the caller confirms (`confirmScopeHash`), a new `automation_approvals`
  row is written (approver = session user; no free input), rule returns to `ACTIVE` with the *same* version. History of previous approvals is kept, runs reference the approval id used.
* Changing the approved scope or the definition ⇒ new version ⇒ new approval.

## 5. Logical actor "Penfii Automation"

`users.kind` gets `'AUTOMATION'`; `automation_actors(workspace_id PK, user_id UNIQUE)`; one actor per workspace, created lazily at first activation (`display_name 'Penfii Automation'`, email `automation.<uuid>@actors.invalid`),
excluded from member lists/mentions/assignee search, cannot be a member (extend `reject_integration_membership`), cannot log in (no credentials/sessions). Shown wherever an author/actor is shown; UI strings "Penfii Automation · 규칙 <name>
v<n>". Audit/activity/revision rows additionally carry rule/run ids so they link to history.

## 6. Execution model

**Pipeline**
1. `AutomationConsumer` (`PgConsumer`, name `automation`, registered in `consumers.rs`) accepts only kinds some trigger can bind. `handle` (inside the receipt transaction, read-only apart from inserts):
   loads ACTIVE rules of the event's workspace whose `trigger.eventKind` and scope/project match (index on `(workspace_id, trigger_kind, event_kind)`), applies chain guard, dedupes, evaluates the cheap
   **trigger filters** on facts, and `INSERT … ON CONFLICT (rule_id, dedupe_key) DO NOTHING` into `automation_runs(state='QUEUED')`. Idempotent under redelivery.
2. `automation::runner` worker(s) (spawned with the others) claim runs with a lease (`QUEUED|RUNNING with expired lease`, `FOR UPDATE SKIP LOCKED`, attempts capped), and execute steps **outside any transaction**,
   each action = one existing core command with its own transaction.
3. Conditions are evaluated by the runner at run time (fresh data, approver's visibility), not at enqueue time. The run records the condition result and the chosen branch.

**Ordering**: runs have an `ordering_key = (rule_id, target_id)`; the claimer skips a run while an earlier (lower `seq`) run with the same key is not terminal → per-rule-per-ticket FIFO in event order. Different
keys run concurrently; workspace concurrency cap 8 (config), global batch 20.

**Steps**: `automation_run_steps(run_id, step_no, branch, action_kind, params_resolved, state, attempts, idempotency_key, result_refs, error_code, error_detail)`; states
`PENDING|RUNNING|SUCCEEDED|FAILED|BLOCKED|SKIPPED|CANCELED`. Steps run in order; a FAILED/BLOCKED step stops the run (later steps stay PENDING) → run `FAILED`/`PARTIAL` (some steps succeeded).
Step idempotency key = `auto:{run_id}:{step_no}` passed as the command's `idem`. A crash mid-step leaves RUNNING with an expired lease; the next claim **probes `penfii.commands`** by that key:
completed ⇒ record SUCCEEDED from `result_refs`; absent ⇒ safe to run again. Because the command's idempotency row commits with its effect, the answer is exact. Actions that don't go through
`commands` (notify, channel message) get their own unique-key row so the same probe works. Where no probe exists the step becomes `UNCERTAIN` (shown as FAILED with `outcome_unknown`) and **retry stays disabled** until a person confirms it from the
history after checking the target (explicit "I checked, run again" with audit) **[confirmed]**.

**Run states**: `QUEUED, RUNNING, SUCCEEDED, NO_MATCH (조건 불충족), PARTIAL (부분 성공), FAILED, BLOCKED_PERMISSION, BLOCKED_WORKFLOW (policy/validation refused, incl. required input missing), BLOCKED_LOOP (loop/depth/limit), SKIPPED (MISSED/…), CANCELED`.

**Who reads a step's text** (fix2): text built from tickets (`{{ticket.*}}` except `{{ticket.id}}`, `{{event.*}}`, `{{search.*}}`) goes out only when everyone who will read it may read every one of those tickets, by the product's own read rules (`visibility::tickets`; only a PRIVATE origin channel hides a ticket from its Project). Who will read it: the notice's recipient; everyone the channel read rule admits (`CHANNEL_READABLE`), so a workspace-wide channel is read by people outside the Project; everyone who may read the commented ticket; the Project's people for a new ticket. An accepted disclosure channel is allowed as approved. Otherwise the step is `BLOCKED` with `audience_cannot_read` and nothing is sent; five such runs in a row stop the rule like five failures and tell its owner. Validation does not warn about this when a rule is saved: a rule whose scope holds a private channel should send text about its tickets only to that channel, to named people who are in it, or to an accepted disclosure channel.

**Assignee codes** (PR-19): a step that assigns a person (`assign`, `create_ticket` with `assigneeId`) and is refused fails with the reason's stable code, not the bare `validation`: `assignee_not_member` (not an active workspace member), `assignee_not_in_project` (does not take part in the Project), `assignee_no_channel_access` (cannot open the ticket's channel). Validation reports a **fixed** assignee who cannot take the scope's tickets with the same code at `/branches/{b}/actions/{a}/params/assigneeId`; a `{{variable}}` is decided per run and not checked.

**Post-transition semantics** (**[confirmed]**; contract §3): the workflow agent's status command commits first and emits `ticket.status_changed`; follow-ups are ordinary rules triggered by it (optionally `transitionId`). A failed follow-up
never rolls the transition back; it is a separate run failure. Automation-driven status changes go through the same `change_status`/`apply_status_change`, so system rules (open subtasks, blocking with waiver, archived parent) and admin rules/required inputs apply
identically; missing required input without a configured value ⇒ `BLOCKED_WORKFLOW` naming the field.

**Guards (defaults, configurable by operator env, hard maxima in brackets)**: chain depth 3 (5); per rule 120 runs/hour; per workspace 1 000 runs/hour; ≤ 20 actions/run; ≤ 50 targets per search/filter/schedule fan-out; search result summary ≤ 10 listed items.
Hitting a limit ⇒ run recorded `BLOCKED_LOOP(rate_limit|depth|lineage)`; coalesced to ≤ 1 record/minute/rule after the first 20 to avoid log floods.
**Repeated-failure protection**: 5 consecutive FAILED/BLOCKED runs of a rule ⇒ `SUSPENDED(REPEATED_FAILURES)` + owner notification (re-enable by a person; counter reset on success).
**Failure notification** (default decided): the rule **owner** via Inbox (existing eligibility/subscription settings and OPT_OUT respected), optionally also the approver (`OWNER_AND_APPROVER`) or `NONE`; one item per rule per hour while failing.

**Retry (PFI-071)**: from run detail, per failed step ("retry from this step"): allowed iff (a) the run's *original version* still exists (retries use it, never the current one), (b) approval currently valid, (c) the person retrying is the owner or an admin of the scope
and can read the target, (d) the step is FAILED/BLOCKED with a probe result "not applied", (e) rule not DELETED. Retry reuses the step's idempotency key and attempt counter (max 5), continues with the following steps; SUCCEEDED steps and succeeded transitions are never
re-run or rolled back. Whole-run "run again" is *not* offered (a new event/manual run is a new run).

**Restart recovery**: leases expire (60 s), runner reclaims RUNNING runs and continues per above; consumers are at-least-once with unique dedupe keys.

**Retention**: runs/steps kept 90 days (env `PENFII_AUTOMATION_RETENTION_DAYS`, 30–365), swept by the trash-sweeper-style worker; rule/version/approval rows stay while the rule exists. `error_detail` stores codes + masked text only.

## 7. Conditions, targets, variables (PFI-068)

* **Condition AST**: `{ "op": "all|any|none", "children": [ … ] }`, `{ "not": … }`, leaf `{ "context": …, "field": …, "operator": …, "value" | "variable" | "otherField" }`. If/Else-if/Else = branches (first-match mode), All/Any/None = group op.
  Operators per field type: text (equals/contains/starts/…/isEmpty), enum (is/isNot/in/notIn), user (is/in/isEmpty/isMe-of-event), date (before/after/on/within n days/isEmpty), number, labels (hasAny/hasAll/hasNone), parent/relations (exists/…), valueless operators carry no value.
  Field-to-field comparison only between compatible types. Fields: all filterable fields + stakeholders author/requester/assignee/watchers (PFI-084; independent of display settings), history (changed from/to, `changedBy`).
* **Contexts**: `CURRENT`, `PARENT`, `CHILDREN`, `RELATED`, `BLOCKING` (blockers / blocked-by), `MIRROR_PLACEMENTS`, `CREATED` (tickets created by earlier steps), `MATCHING` (existing filter, ≤ 50). Multi-valued contexts need a quantifier (`ALL|ANY|NONE` match).
* **Hidden / empty semantics (decided, shown in UI help)**: the loader returns only tickets the approver can read *within scope*, plus an internal `hidden_count` and `truncated` flag that never leave the engine except as the word "일부 대상은 권한 때문에 평가되지 않음".
  `ANY` → true only on a visible match. `ALL` and `NONE` → **false** if `hidden_count>0`, truncated, or the visible set is empty (unless the condition explicitly is `isEmpty`/`count = 0` on the visible set, where "empty" means *no visible and no hidden*; with hidden>0 it is false).
  Counts (`count`, `search.count`) are over visible items only and flagged "partial" in logs when hidden>0; messages that include a count use the visible count only after the channel-disclosure rule passes. Mirror placements need read on source and each placement's project; otherwise that placement is invisible.
* **Variables**: namespaces `ticket.{key,title,url,status,project,assignee,requester,author,dueOn,…}`, `event.before.<field>`/`event.after.<field>`, `actor.name` (the human who caused the event; absent for SYSTEM/schedule), `created.<n>.{key,url,…}`, `parent.*`, `now`/`today` (rule zone), `search.count`, `search.list` (≤ 10).
  Typed (text|number|date|user|ticketRef|list); a Variable Picker lists only variables valid at that point in the flow (earlier created tickets, trigger-provided values). Missing at run time ⇒ the step fails `missing_variable` (no silent empty string) unless `{{x|default:"…"}}`; static errors found at save/validate.
  No code, no query language, no loops (matches ticket scope).

## 8. Actions (PFI-069)

Catalogue (all via existing commands; params typed; each can take fixed values or typed variables): `change_status` (workflow command; honors transitions & required inputs), `assign|unassign`, `update_fields` (type, priority, labels add/remove, title/description text, estimate, schedule, due date),
`create_ticket` / `create_subtask` (title, project, initial state, optional fields; author = Penfii Automation; Copy rule: no requester inheritance beyond tickets-agent policy), `archive`, `set_parent`, `add|remove_relation`, `add|remove_dependency`, `assign_sprint|unassign_sprint`, `comment`, `send_channel_message`,
`notify_user` (Inbox item, respects eligibility/OPT_OUT), and from the tickets agent: `copy_ticket`, `move_ticket`, `mirror_ticket`, `change_mirror_placement`, `remove_mirror`. Excluded: permanent delete, external HTTP/script, role/grant/webhook admin, changing author.
Stakeholders (084): author never changeable; requester/assignee/watchers only as the tickets command allows; OPT_OUT persons are never added or notified against their setting.
Cross-project actions call the tickets agent's core commands through a narrow trait `TicketOps` (copy/move/mirror) implemented once merged; until then tests use a stub implementation behind `#[cfg(test)]`; the trait lives in `automation/actions.rs`.
Duplicate-creation protection = step idempotency key (§6). Result refs are stored per step so later steps can use `created.n`.

## 9. Preview / validation / history (PFI-071)

* **Validate** (pure): schema, limits, references exist and are in scope/visible to the caller, channel disclosure, variable types and availability, state/transition legality for the target project (static part), time-zone validity, approval authority preview. Returns a list of `{pointer, code, message}`.
* **Preview**: input = a ticket id the caller can read (or a "sample event" = recent event of that kind the caller may see, or synthetic facts for event/field filters). Runs the **same evaluator** with a read-only backend: returns trigger-filter result, condition result per leaf with
  masked values, chosen branch, ordered "planned actions" with resolved params; anything that depends on an earlier action's result or on real execution is flagged `UNKNOWN (실행 시 확정)`. It opens a read-only connection/transaction (`SET TRANSACTION READ ONLY`) → no rows, events, messages, notifications or schedule changes by construction; test asserts table counts unchanged.
* **History**: `GET` runs with filters (rule, state, time range, trigger, target), cursor paging; run detail shows rule name, **version_no**, trigger kind, event id/kind, **event actor**, **logical principal**, **approver (approval id)**, condition result, per-step state/target/error code & reason, blocking reason (permission / workflow / loop / out of scope). Visibility: a person sees runs of rules they may manage; target-specific text (ticket titles, message text) is shown only if the viewer can read that target, else masked. Text built from the rule's search (`{{search.*}}`) counts as naming every ticket the search matched (kept with the step), so it is masked unless the viewer can read them all. A trashed or purged target is judged by its Project and channel (as where it was) and marked `targetTrashed`, not shown as private. Workspace admins see workspace-scope rules; project admins see their project's rules; the person who pressed a manual run sees that run's summary.
* Ticket Activity/History shows "Penfii Automation · 규칙 X v3 (승인: Y, 발생: Z)" linking to the run for those who may see it.

## 10. API (`/v1`, openapi.json hand-maintained, contracts types)

```
GET  /automation/rules?scope=project|workspace&projectId&q&state              POST /automation/rules (new draft; or {templateId})
GET  /automation/rules/{id}                  PATCH /automation/rules/{id} (name, description, owner, draft definition, If-Match draftRevision)    DELETE (soft)
POST /automation/rules/{id}/validate         POST /automation/rules/{id}/preview {ticketId|eventId|sample}
POST /automation/rules/{id}/activate {confirmScopeHash}     POST …/deactivate      GET|POST …/reapprove    POST …/duplicate    POST …/versions/{n}/restore-as-draft
GET  /automation/rules/{id}/versions         GET /automation/rules/{id}/versions/{n}
POST /automation/rules/{id}/runs {targets[], variables, requestId}      (manual)      GET /automation/runnable?ticketId|projectId   (rules the caller may run now)
GET  /automation/runs?ruleId&state&from&to&projectId     GET /automation/runs/{id}     POST /automation/runs/{id}/steps/{n}/retry     POST …/steps/{n}/confirm-uncertain
GET  /automation/templates      GET /automation/scope-candidates?projectId&q (projects/channels the caller may approve)
```
Idempotency-Key header on writes (existing convention). Errors: existing envelope; `forbidden` only where the caller can see the resource, otherwise `not_found`.

## 11. MCP (PFI-072)

Same service functions as the API (web ≡ MCP): `automation_rule_list`, `automation_rule_get`, `automation_rule_save_draft` (create/update incl. from template), `automation_rule_validate`, `automation_rule_preview`, `automation_rule_activate`, `automation_rule_deactivate`, `automation_rule_reapprove`, `automation_run_manual`, `automation_run_list`, `automation_run_get`, `automation_run_retry_step`, `automation_template_list` (≈ 13 tools; bytes to be measured against `mcp_catalog_size`; will keep descriptions short and report the delta).
Scopes: new OAuth scope(s) `automation:read` / `automation:write` (write requires the same approval authority; MCP callers activate as *the connected person*, recorded with the MCP call provenance). Docs: `docs/mcp-tools.md` section + user guide section (EN/KO).

## 12. Migration `0011_pfi6_automation.sql` (plain DDL, no later dependencies; shipped in `database/migrations/0008_after_v0_5_4.sql`, section "automation")

`ALTER users_kind_chk` (+`AUTOMATION`); replace `reject_integration_membership` to cover AUTOMATION; `ALTER ticket_revisions_actor_kind_check` (+`AUTOMATION`); new tables `automation_actors`, `automation_rules`, `automation_rule_versions`,
`automation_approvals`, `automation_schedules`, `automation_runs`, `automation_run_steps` (+ indexes: runs `(rule_id, dedupe_key) UNIQUE`, `(state, available_at)`, `(ordering_key, seq)`, `(workspace_id, created_at desc)`; rules `(workspace_id, state)`, `(project_id)`; steps `(run_id, step_no)` PK).
Only references 0001-0007 tables (workspaces, users, projects, tickets, domain_events, conversations). `transitionId`/`stateId`/`channelId` inside definitions are validated in code, not by FK, so no dependency on 0009/0010.

## 13. Implementation plan (commit order)

1. Contract & core plumbing: migration, `automation` module skeleton (types, definition schema/validation), `origin::within_automation`, `events::emit` actor handling, revision/activity recording, actor provisioning. (PFI-070)
2. Rule management service + API + versions/approval/activation/state machine + repo tests (066, 070).
3. Consumer + runner + schedules (event, schedule, due, manual) (067); condition/variable evaluator (068).
4. Action executors (069) with `TicketOps` trait; workflow-dependent ones against the workflow agent's merged commands.
5. History/preview/retry/recovery (071). 6. Templates + MCP + docs (072). 7. Client UI is **ui agent's design-system territory**: I build the Automation screens (rule list/editor/history) from existing components after PFI-088 primitives exist; deferred until the lead confirms scope for the client.

## 14. Test plan

Server integration (sqlx tests, real router/commands): rule CRUD + permissions matrix (project admin/editor/viewer, workspace admin, outsider → not_found); draft vs active isolation; activation requires validation + authority; approval loss (role removed, member removed, project grant removed, team change) suspends rule and blocks queued/running runs; re-approval by non-admin refused; every trigger kind incl. condition mismatch; schedule: DST gap/overlap, missed RUN_ONCE/SKIP, restart (runner killed mid-step), two scheduler instances → one run; dedupe on redelivered event and on multi-kind commands;
chain off by default, allowChain with depth/lineage/rate limits; ordering per ticket; concurrent runs; partial failure → retry from failed step without repeating succeeded steps and without re-doing the transition; uncertain-outcome probe both ways; scope violations; hidden-target condition semantics; channel disclosure; preview side-effect test (row counts of all write tables unchanged); log masking for a viewer without target access; revision/activity/audit/event provenance (`AUTOMATION`, rule/run ids, author honesty); MCP parity tests; catalog-size test.
Unit: definition validation, evaluator operators/quantifiers, variable resolution/escaping, schedule math. Part checks: `make quick` + the above; client `make quick` for UI when built.

## 15. Open questions / contracts needed from the lead (also in report automation-1)

* **Q1** OK to add the small "automation context" switch to `events.rs`, `origin.rs`, `work/changes.rs::save_snapshot`, activity insert and author columns (create ticket/comment/message)? Tickets/workflow agents edit nearby functions; I will keep each change to a few lines.
* **Q2** Tickets agent: `ticket.created` should carry `origin: NEW|COPY|FROM_MESSAGE`; copy emits both `ticket.created` and `ticket.copied`(same command_id) or only `ticket.copied`? My dedupe handles both; I need the decision.
* **Q3** Workflow agent: `ticket.status_changed` facts must include `transitionId` and the `inputs` summary; `project.workflow_changed`. Automation will not reimplement transition checks — confirm the callable command surface (`change_status(pool, actor, ticket, rev, status, inputs, idem)`).
* **Q4** Client scope: do I build the Automation UI (list/editor/history/preview) in this round? The brief says engine/management first; I assume UI follows after PFI-088 primitives.
