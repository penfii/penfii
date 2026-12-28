# Automation rule definition

An Automation rule (PFI-066~073) is a JSON definition, `schema: 1`. The web app's Rule Builder writes it; the API
(`/v1/automation/rules`) and the MCP tools (`automation_rule_create`, `automation_rule_update`, ...) take it as
`definition`. This page is the reference for that JSON. How to use rules in the app is in the
[user guide](user-guide.md#8a-automation).

The shape is fixed: unknown keys are refused, and there is no code, query language or loop. Validate a draft
(`automation_rule_validate`, or **Validate** in the app) before it is activated: every problem comes back with a JSON
pointer into the definition and a stable `code`.

```json
{
  "schema": 1,
  "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
              "filter": {"field": "statusCategory", "operator": "changedTo", "value": "DONE"}},
  "branchMode": "IF_ELSE",
  "branches": [
    {"name": "done", "actions": [
      {"kind": "comment", "params": {"format": "plain", "text": "{{ticket.key}} was completed by {{actor.name}}."}}]}
  ],
  "scope": {"projectIds": ["<project id>"], "channelIds": []},
  "settings": {"allowChain": false, "maxDepth": 3, "failureNotify": "OWNER", "timeZone": "Asia/Seoul"}
}
```

## Trigger

| `kind` | Fields | Runs |
| --- | --- | --- |
| `EVENT` | `eventKind`, `filter` (a condition on the event's before/after values), `transitionId` (only with `ticket.status_changed`: the Workflow transition the change went through) | when the event happens to a Ticket in the scope |
| `SCHEDULE` | `every` (`HOURLY {n}`, `DAILY`, `WEEKLY {days: 1=Mon..7=Sun}`, `MONTHLY {day: 1..28}`), `time` `HH:MM`, `missed` (`RUN_ONCE` default, `SKIP`), `targetFilter` | at the time, in the rule's `settings.timeZone` (required) |
| `DUE_DATE` | `when` (`BEFORE {days}`, `TODAY`, `OVERDUE {days}`), `time`, `missed`, `targetFilter` | once per Ticket and due date |
| `MANUAL` | `targetKind` (`TICKET`, `PROJECT`), `buttonLabel`, `runnableBy` (`EDITOR` default, `ADMIN`), `variables` (`{name, label, valueType: TEXT\|NUMBER\|DATE\|USER\|TICKET_REF\|LIST, required}`), `maxTargets` (1..25) | when a person starts it |

Event kinds: `ticket.created`, `ticket.updated`, `ticket.field_changed`, `ticket.status_changed`, `ticket.assigned`,
`ticket.archived`, `ticket.unarchived`, `ticket.trashed`, `ticket.restored`, `ticket.restored_from_trash`,
`ticket.commented`, `ticket.related_added`, `ticket.related_removed`, `ticket.dependency_added`,
`ticket.dependency_removed`, `ticket.milestones_changed`, `ticket.sprint_changed`, `ticket.copied`,
`ticket.project_moved`, `ticket.mirror_added`, `ticket.mirror_removed`, `ticket.mirror_placed`,
`ticket.stakeholders_changed`, `sprint.started`, `sprint.closed`.

A rule starts once for one change. Some kinds behave in their own way:

- `ticket.trashed` is accepted, but a rule cannot act on a trashed Ticket: its run ends skipped before any step. The
  web app no longer offers it for a new rule; saved rules stay as they are.
- `ticket.project_moved` starts rules of the Project the Ticket arrives in, not of the one it leaves.
- `ticket.archived`: an archived Ticket takes no change, so an action on it ends the run blocked. Actions elsewhere
  (a message, a new Ticket) run.
- `sprint.started` and `sprint.closed` have no Ticket: a condition on a Ticket's field never holds for them.
- `ticket.assigned`: the assignee changed to a person, whatever changed it, or a Ticket was created with one.
- `ticket.field_changed`: an update, or any change of a recorded value (state, Project, a restored version). Sprint,
  Milestones, links, comments and watchers have their own kinds and do not count.
- `ticket.stakeholders_changed`: the requester changed, or somebody was added to or removed from the Ticket's watcher
  list. **Watch** and **Stop watching** are a person's own notification setting and start no rule, nor does following a
  Ticket automatically (as its assignee or by commenting). A filter on `watchers` cannot say `changed`: events do not
  record the watchers.

## Branches and conditions

`branchMode` `IF_ELSE` (default) runs the first branch whose `when` holds; a branch with `"else": true` and no `when`
is the fallback. `ALL` runs every branch whose `when` holds, in order. At most 10 branches and 20 actions per branch.

A condition is a leaf, a group `{"op": "all"|"any"|"none", "children": [...]}` or `{"not": <condition>}`; at most 5
levels and 50 leaves. A leaf:

```json
{"context": "CURRENT", "quantifier": "ANY", "source": "AFTER", "field": "priority", "operator": "is", "value": "HIGH"}
```

- `context`: `CURRENT` (default), `PARENT`, and the multi-ticket contexts `CHILDREN`, `RELATED`, `BLOCKING`,
  `MIRROR_PLACEMENTS`, `CREATED`, `MATCHING` (these take `quantifier` `ANY`/`ALL`/`NONE`). `MATCHING` reads the
  rule's `search` (`{filter, limit 1..50}`).
- `source`: `AFTER` (default) or `BEFORE`: the event's values. A field the event does not record (such as
  `description`) is read from the Ticket as it is now.
- Instead of `value`, `variable` (for example `event.before.assignee`) or `otherField` (another field of the same
  context).

| Field | Type | Operators |
| --- | --- | --- |
| `title`, `description` | text | `equals`, `notEquals`, `contains`, `notContains`, `startsWith`, `isEmpty`, `isNotEmpty`, `changed` |
| `statusCategory`, `priority`, `hierarchyKind` | enum | `is`, `isNot`, `in`, `notIn`, `isEmpty`, `isNotEmpty`, `changed`, `changedFrom`, `changedTo` |
| `status`, `type`, `project`, `channel`, `parent`, `sprint` | reference | as enum |
| `assignee`, `requester`, `author` | person | as enum |
| `watchers`, `labels`, `milestones` | set | `hasAny`, `hasAll`, `hasNone`, `isEmpty`, `isNotEmpty`, `changed` |
| `dueOn`, `plannedStart`, `createdAt`, `updatedAt` | date | `before`, `after`, `on`, `withinDays`, `lastDays`, `overdue`, `isEmpty`, `isNotEmpty`, `changed` |
| `estimate`, `openSubtasks`, `childCount` | number | `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `isEmpty`, `isNotEmpty`, `changed` |

Text comparisons ignore case. `description` is compared as its plain text (Markdown syntax removed, code text kept),
never as its Markdown source. `changed*` operators need an `EVENT` trigger.

## Actions

Each action is `{"kind": ..., "params": {...}}`; `"target": "parent"` makes a one-ticket action work on the parent.

| `kind` | Main params |
| --- | --- |
| `change_status` | `statusId`, `transitionId`, `inputs`, `reason`, `comment` (plain text, written as a Ticket comment by Penfii Automation) |
| `assign` / `unassign` | `assigneeId` |
| `update_fields` | `title`, `description` (replaces the whole description in the action's `format`; empty or `null` clears it), `priority`, `dueOn`, `estimate`, `labelIds`, `typeId`, `requesterId`, `plannedStartAt`, `durationMinutes` |
| `create_ticket` / `create_subtask` | `title`, `description`, `format`, `projectId`, `statusId`, `typeId`, `assigneeId`, `labelIds`, ... |
| `comment` | `text`, `format` |
| `send_channel_message` | `channelId`, `text`, `format` |
| `notify_user` | `recipientId`, `text`, `format` |
| `archive`, `set_parent` (`parentId`), `assign_sprint` (`sprintId`) / `unassign_sprint` | |
| `add_relation` / `remove_relation`, `add_dependency` / `remove_dependency` | `otherTicketId` |
| `copy_ticket`, `move_ticket`, `mirror_ticket`, `change_mirror_placement`, `remove_mirror` | `projectId` and the choices the target needs |

The validator names a missing or wrong param by its pointer; `automation_rule_validate` is the authority for the
params of each action.

## Text: `format`, variables and escaping

The actions that write text (`comment`, `create_ticket`/`create_subtask` description, `update_fields` description,
`send_channel_message`, `notify_user`) take `format` in their params (CONTRACT.md 6.4):

- `plain` (the default when `format` is missing): the whole text, the rule's own words and every variable value, is
  literal. It cannot format, mention or become a reference; line breaks are kept.
- `markdown`: the rule's own text is Markdown. Every variable value is still escaped as it is filled in, so a value
  can never form a link or a mention; `{{search.list}}` keeps its list markers and escapes each title.

An action never mentions anybody: a `penfii:user/` link in a rule's Markdown is refused. `notify_user` is the one way a
rule tells a person.

Variables are written `{{name}}`, with an optional default `{{name|default:"text"}}`: `ticket.*` (`ticket.id`,
`ticket.key`, `ticket.url`, `ticket.title`, `ticket.dueOn`, `ticket.assignee`, `ticket.assigneeName`, ...),
`actor.id`, `actor.name`, `event.before.*`, `event.after.*`, `today`, `input.<name>` (manual variables),
`created.*` (a Ticket an earlier step made), and `search.count`, `search.list`, `search.more`, `search.truncated`.
`ticket.status`, `event.before.status` and `event.after.status` are workflow state **ids**, as conditions compare
them; for text people read, use `ticket.statusName`, `event.before.statusName` and `event.after.statusName`. A name is
filled in only for a state of a Project in the rule's scope.
A missing variable without a default fails the step (`missing_variable:<name>`).
`ticket.url` is the address `/t/<KEY>`: written as a Markdown link (`[open]({{ticket.url}})`), it opens the Ticket in the web
app, which looks the key up in the reader's workspaces (a key from before a Move still works).

## Scope, approval and settings

`scope` lists the Projects (`projectIds`) and channels (`channelIds`) the rule may read and write;
`disclosureChannelIds` are channels outside those Projects that a Workspace admin accepted as destinations for
ticket text. A rule runs as its approver, only inside the approved scope; a change to the scope needs a new approval.
What a rule writes is recorded as Penfii Automation.

`settings`: `allowChain` (default `false`: changes made by automation do not trigger the rule), `maxDepth` (default
3, at most 5), `failureNotify` (`OWNER` default, `OWNER_AND_APPROVER`, `NONE`), `timeZone` (IANA name; required by
`SCHEDULE` and `DUE_DATE`; the days of date conditions and `today` are counted in it, and in UTC when it is empty, which
is what the API stores when none is given). A rule made in the web app starts with its maker's zone: the account's,
else the browser's.

Limits: text params at most 4,000 characters; a manual run at most 25 targets.

## When a rule runs: schedules, restarts and misses

One core-api runs the rules (see [Operations](operations.md#automation-schedule-restart-and-the-permission-gate)). A worker wakes every 10 seconds, finds the schedule occurrences that came due since it last looked, queues one run for each (the occurrence is the run's identity, so looking twice or after a restart queues nothing twice) and then runs the queued runs one at a time.

- **Time.** Occurrences are computed by PostgreSQL in the rule's `settings.timeZone`; the server clock is not used. `HOURLY n` slots are counted from the epoch at the minute of `time`, so they do not move with the zone or the season. `MONTHLY` allows days 1 to 28 only, so every month has its day. A local time that does not exist (the hour skipped when clocks go forward) runs once, at the first valid instant after the gap; a local time that exists twice (the hour repeated when clocks go back) runs once, at the later (standard time) instant.
- **On time and late.** A run is queued within about 10 seconds of its occurrence (seconds measured on a running stack: 0.6 to 4.3). An occurrence found more than 10 minutes late counts as missed. `missed: RUN_ONCE` (default) still runs the **latest** missed occurrence if it is at most 24 hours old and records the earlier ones as skipped (`missed`); `missed: SKIP` records every late occurrence as skipped and runs none. A rule that is first seen starts looking from that moment: activating it does not run the occurrences before it.
- **A restart.** A run that was running when core-api stopped keeps its lease for 120 seconds and is then taken again by the next worker. It continues at the first step that did not succeed: a step that succeeded is never run again, and the step that was cut off is run again under the same idempotency key, so a write it had already committed is not made twice. A step that fails for a reason that may pass (`db_unavailable`) is tried again later (30 seconds times the attempt, at most 5 attempts); one that is refused (a permission, a workflow rule) is not. Five consecutive failed or blocked runs suspend the rule, and its owner is told.
- **What the history shows.** The run list and run read name the run, its state and reason, each step with its state and attempts, and the occurrence it was made for.

## The approver's permission is checked inside each write

A run writes as its approver and with the approver's **current** permission. Each step's write is made in one database transaction; the first thing it does is take the **permission gate** of the Workspace, and only then does it read what the approver and the readers of the text may do. A change of those permissions (a role, a membership, a channel's visibility, a Ticket's channel or Project, a Team or Project archived) takes the same gate before it commits. So for any change and any step in one Workspace there are two orders, and both are safe: the change committed first, and the step sees it and is refused (`not_found` or `forbidden`, run state `BLOCKED_PERMISSION`; `audience_cannot_read` when a reader of the destination may not read a Ticket the text came from; `approver_cannot_read` when the approver no longer reads one); or the step is already writing, and the change commits right after the step does. Nothing is written for, or delivered to, someone a committed change had already excluded. Content that was delivered legitimately before the change is not taken back.

The services that change those permissions (a grant, a team link, a channel's members or visibility, a Ticket's trash, a move, an account disabled, an archive) take the gate **first**, before they lock any row, and the database triggers take it again as a safety net for any other writer. A step holds the gate and then locks Project and Ticket rows, so a service that locked a row first and reached the gate later would meet a step in a deadlock; with the gate first both sides lock in the same order. A disabled account, or one that is no longer an active member, is not an approver that can act: a step checks that inside the gate (`forbidden`, `BLOCKED_PERMISSION`), and the sweep suspends such a rule like one whose approver lost the role.

What a person feels: a permission change waits at most for the one step that is writing (measured: 2.8 ms on average and 53 ms at most while eight steps ran back to back, with 2,000 readers asked by each); it does not fail with a deadlock. People never wait for each other. A step that finds the gate held by an open permission change asks again and, after 5 seconds, ends that attempt as `db_unavailable`, which is tried again later as above.

The Tickets a step's text came from are checked against the readers of the destination: the run's own Ticket (`{{ticket.*}}`, `{{event.*}}`), the Tickets of the search (`{{search.*}}`) and the Ticket an earlier step of the run made when the text uses `{{created.key}}` (the key carries the Project prefix, so it is text from that Ticket). `{{created.id}}` and `{{ticket.id}}` are identifiers, not text from the Ticket, and name no source. There is no `parent.*` text variable: a step whose target is `parent` acts on the Ticket's parent, and the approver must read it (`target_not_in_scope`).

Which action carries text from which Ticket, and who must be able to read it:

| Action | Text it carries | Checked against |
| --- | --- | --- |
| `comment`, `update_fields`, `change_status`, `create_subtask` | what the params say: the Tickets named by `{{ticket.*}}`, `{{event.*}}`, `{{search.*}}`, `{{created.key}}` | everyone who reads the target Ticket |
| `create_ticket` | the same | the people of the Project the new Ticket is made in |
| `copy_ticket` | **the title and description of the Ticket it copies** (the step's Ticket), whether or not the params use a variable, plus what the params name | the people of the Project the copy is made in; a copy inside the Project of its source is read by the people who read the source |
| `notify_user`, `send_channel_message` | what the params say | the recipient, or everyone the channel's read rule admits (a disclosure channel excepted) |
| `move_ticket` | none: it is the same Ticket, nothing is written to a new place | not checked. A move changes who reads the Ticket to the people of the Project it moves to, exactly as the product's own move does, and the approver needs the right to do that by hand (write access in both Projects); the scope already names both Projects |
| `mirror_ticket`, `change_mirror_placement`, `remove_mirror` | none: the Ticket stays in its Project | not checked. A mirror's card is listed in the other Project only for people who can read the source Ticket, so a mirror never widens who reads it |

A refusal ends the step as `BLOCKED_PERMISSION` `audience_cannot_read` and nothing is written (for a copy: no Ticket is made).

Counting toward the five failures that suspend a rule: `audience_cannot_read` counts (the rule as written cannot send its text where it sends it). `approver_cannot_read`, `forbidden` and `not_found` do not: they say the approver lost one ticket or one place, not that the rule is wrong, and a rule whose approver lost its authority altogether is stopped by the approval check at the start of the run instead.
