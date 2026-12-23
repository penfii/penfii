# Lifecycle of resources: states, permissions, deletion and retention (v0.7.2)

The shared contract of PFI-170 and PFI-189 to PFI-196. It says what each resource supports, who may do it, what a deletion
takes and what it keeps, when a restore is possible, and how long things stay.

Three ideas are kept apart everywhere:

- **Work status** (workflow state of a Ticket, planned/active/completed of a Sprint, open/reached/canceled of a Milestone):
  what the work is. It never implies archive or deletion.
- **Archive**: the data stays, read-only, out of default lists. Reversible by the same role that archived it.
- **Trash**: hidden from everyone who cannot restore it; restore returns the state it had. **Purge** is the one step that
  cannot be undone.

## Records that only serve processing (PFI-217)

These are not part of any resource's life: `server/crates/core/src/retention.rs` removes them by age. An event is
**delivered** when its outbox row is dispatched (or gone) and none of its receipts is pending, running or `DEAD`; no code
makes work out of an event without a receipt (a new consumer gets events from its registration on), so the receipts and the
outbox row of a delivered event may go. Idempotency records go after 7 days, except those of an Automation step (`auto:`)
whose run is still there: they are what keeps a re-run from applying a step twice. `domain_events`, the change feeds,
activity, revisions and the audit log stay.

## Resources

| Resource | Archive | Trash | Restore | Purge by hand | Purge by the system |
|---|---|---|---|---|---|
| Project | yes (read-only) | yes, keeps the archive flag | returns to ACTIVE or ARCHIVED | Project ADMIN **and** Workspace OWNER/ADMIN, web only, recent sign-in, typed name | Workspace setting, off by default |
| Channel | yes | yes, keeps the archive flag | same | channel MANAGER **and** Workspace OWNER/ADMIN, same conditions | same setting |
| Ticket | yes; refused while a child is unfinished (`open_children`, with the count) | yes; keeps the archive flag | restore first, unarchive after | Project ADMIN, recent sign-in; blocked by children and dependencies; keeps a marker row | `PENFII_TRASH_RETENTION_DAYS` (server, off by default); waits while the Project is archived or trashed |
| Doc | none (read-only while its Project is archived) | yes, with the subpages its manager may manage | a manager of the page, to its old place or a chosen one; not while its Project is archived or trashed | a manager of the page, web only, recent sign-in; same Project condition; keeps a marker row and files something else names | no automatic deletion |
| Milestone, Sprint | none (a closed Sprint may schedule the archive of its finished Tickets) | not a trash: delete only CANCELED milestones and PLANNED/CANCELED sprints | n/a | n/a | n/a |
| Message | none (no archive state is forced on it) | none | n/a | existing delete (the text is hidden; its files stay with its history, unreadable); goes with its channel | goes with its channel |
| Attachment | follows its parent | follows its parent | follows its parent | retired when the last thing that names it is gone | same |

A deleted message still names its files (its history does), so they are not retired: the file rows and stored objects stay, and
no route gives them to anyone (the uploader included), until the channel or its Project is deleted for good. A direct
message has no permanent deletion, so the files of messages deleted there stay without limit.

## Project and channel (PFI-156, PFI-170, PFI-195)

**Transitions.** ACTIVE ⇄ ARCHIVED. Either → TRASHED (the archive flag stays). TRASHED → (restore) ACTIVE or ARCHIVED, or
→ (purge) gone. A channel of a trashed Project goes with the Project and is not purged or restored on its own.

**Who sees a trashed item.** Only people who may restore it. Everyone else gets `404`, in lists, links, search and the
confirmation alike. The Workspace admin who does not administer the Project does not learn that it exists.

**Purge (manual).** `POST /v1/projects/{id}/purge`, `POST /v1/channels/{id}/purge`.

- Both roles are required; one role alone is shown the reason (`workspace_admin_required`, `channel_manager_required`).
- A session with a recent sign-in: `RecentActor`, so `403 reauth_required` and the web app's identity dialog. MCP has no
  tool; `project_lifecycle` answers `web_only` for a purge.
- The typed name must match (a channel's `#` is optional); `expectedTrashedAt` refuses a confirmation that went stale because the
  item was restored and trashed again (`409 state_changed`).
- One transaction. A failure changes nothing. A retry with the same `Idempotency-Key` returns the first answer.
- A private channel that still has Tickets made in it is refused (`channel_has_bound_tickets`): without the channel's
  access rule those Tickets would become readable by the whole Project.

**What a Project purge removes.** Its channels with messages, reactions, reads, mentions and attachments; its Tickets with
revisions, comments, attachments, activity, mirrors, dependencies, schedules and copies; Sprints, Milestones, labels, workflow,
views, pins, calendars, templates, webhooks, automation rules and runs; the Docs scoped to this Project alone (with their
versions, comments and collaboration state); and every personal reference that has no foreign key (favorites, Later items, recent
visits, subscriptions, reminders, drafts, doc references).

**What it keeps.** Docs shared more widely (detached from the Project, sub-pages move up to the nearest page that stays);
Tickets that were moved to other Projects; mirror placements elsewhere are removed but the originals are not touched; files that
something else still names; the audit log and the MCP call log; the ticket prefix stays retired, so no later Project can take it
(`retired_project_prefixes`, enforced by a trigger in any spelling).

**What a channel purge removes and keeps.** Its messages and their files. Tickets made in a public channel stay, with the channel
link cleared; mirrors and everything outside the channel stay.

**The confirmation (`purge-impact`).** Counts only what the person may read. Content they cannot read is named by kind
(`restricted`) without a number, so the dialog does not reveal how much is hidden.

**Automatic clean-up.** `workspace_trash_settings`; no row means off, so an upgrade enables nothing. A Workspace owner or
admin turns it on (30 days by default, 1 to 3650). Saving on, or a shorter period that makes items due, needs a confirmation with
the server's counts. Saves are versioned. The job needs no recent sign-in (the saved setting is the approval), is audited without an
actor (`automatic: true` with the period), starts shortly after the server and then hourly (the setting promises no time), and
skips an item a restore holds, an item whose private channel still has Tickets (counted as held), and an item whose Workspace
turned the setting off meanwhile. The last run (purged, held, failed) is stored with the setting.

**Audit.** `project.purged`, `channel.purged` (name, prefix, counts, `automatic`; never the name of a private channel),
`workspace.trash_settings_changed`, `workspace.trash_cleanup_failed`.

## Archive and trash screen (PFI-194)

One screen (Settings > Workspace > Archive and trash) with two tabs, each with the count of the other visible.

- **Trash tab:** Projects, channels, Tickets and Docs. **Archived tab:** Projects, channels and Tickets; a Doc has no archive.
- **Routes** (all read-only, the person sees only what they run): `GET /v1/workspaces/{id}/space-trash` and `/space-archive`
  (Projects and channels, whole lists), `/ticket-trash` and `/ticket-archive` (Tickets of every Project the person administers,
  paged, `q`, `projectId`), `GET /v1/workspaces/{id}/docs/trash` (PFI-193).
- **Per-row facts come from the server.** A Project or channel trash row carries `purgeAt` (trashed time plus the clean-up period,
  absent while the clean-up is off), `purgeRefusal` (`workspace_admin_required` or `channel_manager_required`: the deletion is not
  this person's) and `purgeBlocked` (`has_bound_tickets`). A Ticket row carries `purgeAt` and `purgeBlocked` (`children`,
  `dependencies`, `project_archived`). The menu shows the permanent deletion dimmed with that reason before any dialog opens.
- **Actions:** restore or unarchive per row and in bulk (item by item; a failed row stays chosen). A Doc restore and erase run the
  Doc module's own flows (place picker, reauth), so Docs are never part of a bulk action. A Ticket in the trash cannot be unarchived;
  its row says to restore first. Erase of a Ticket is one plain confirmation, of a Project or channel the typed-name dialog.
- **Adding a kind:** a member of the unions in `lifecycleRows.ts`, a builder, a source in `useLifecycleLists.ts` and its restore/erase calls in
  `SpaceTrashScreen.tsx`; tabs, filters and menu need no change.
- **Audit:** an automatic purge has no actor and reads "System (automatic clean-up)".

## Ticket (PFI-192)

- Work status is independent of archive and trash.
- Archive needs finished children (`open_children` carries `openChildren`). A Ticket in the trash is not archived behind its back:
  restore first, then unarchive.
- Trash does not cascade: children stay. A child can be restored while its parent is in the trash; the link stays.
- Restore returns State, parent link, archive flag and mirror placements. Placements are hidden while the Ticket is archived or
  trashed and come back with it.
- Purge (existing): Project ADMIN + recent sign-in, blocked by children and dependencies (`purgeBlocked` is `children` or
  `dependencies`, or `project_archived` while the Project is archived); keeps a marker; referenced attachments stay.
- `purgeAt` is set only while `PENFII_TRASH_RETENTION_DAYS` is positive. Without it the list says there is no automatic deletion.

## Compatibility

- Migration 0010 adds two tables, one trigger and a replacement of `require_project_writable`. It changes no row. The upgrade from
  v0.6.1 keeps every Project, channel and setting; nothing is purged and the clean-up is off.
- A development database that applied the split 0009 and the old 0010 (`0010_share_scope_one_query.sql`) is rewritten by
  `admin-cli migrate` as before (one consolidated 0009); the new 0010 is applied after it.
- `PENFII_TRASH_RETENTION_DAYS` keeps governing Tickets only and is shown, never changed, on the settings screen.

## Verification map (PFI-196)

| Claim | Where it is checked |
|---|---|
| Role combinations, 404 for the Workspace admin who does not run the Project, both roles for a channel | `space_purge.rs`: `a_project_is_deleted_only_by_...`, `a_channel_is_deleted_by_...` |
| Recent sign-in, no `purge` on the command route, idempotent retry, one audit entry | `the_deletion_needs_a_recent_sign_in_...`, `the_generic_command_route_...` |
| What goes and what stays (tickets, mirrors, docs, files, favorites, audit) | `a_project_goes_with_what_is_only_its_own_...` |
| Every table below a Project is decided | `every_table_below_a_project_is_handled_by_the_purge` |
| Prefix never reused | `a_deleted_projects_ticket_prefix_is_never_given_...` |
| The purge writes only into the Project it names | `the_purge_can_write_only_into_the_project_it_names` |
| Private channel with bound tickets | `a_private_channels_tickets_must_be_dealt_with_...` |
| Minimal disclosure | `the_confirmation_names_content_the_person_cannot_read_by_kind_only` |
| Clean-up off by default, setting roles and versions, due items and the boundary, restore race, setting turned off meanwhile, two passes at once | `the_cleanup_is_off_by_default_...`, `only_an_admin_saves_...`, `turning_it_on_asks_...`, `the_cleanup_leaves_alone_...`, `two_passes_at_once_...`, `a_held_item_is_counted_...` |
| Upgrade history and schema | `migrations.rs` (v0.1.0 to v0.6.0 upgrades, split histories), `roles.rs` |
| MCP cannot purge; matrix and web-only list agree | `penfii-mcp` lib tests (`web_only_covers_every_recent_actor_route`, `coverage`) |
| Ticket restore returns State, link, archive flag, mirrors; archived Project holds the purge | `ticket_archive.rs`: `a_restore_returns_state_parent_link_...` |
| The Workspace lists, `purgeAt` only while the clean-up is on, refusals, held channel | `space_purge.rs`: `a_trash_row_says_when_...`, `a_private_channel_with_tickets_is_marked_held_...`, `the_archive_lists_...`, `the_ticket_lists_of_the_workspace_...` |
| A purge removes the Project, its channels, Tickets, Docs, files and messages from search (real OpenSearch) | `api/search.rs`: `a_permanent_deletion_takes_the_project_and_the_channel_out_of_search` |
| The dialog, reauth retry, refusals, idempotency key, setting form | `SpacePurgeDialog.test.tsx`, `TrashCleanupSettings.test.tsx`, `SpaceTrashScreen.test.tsx` |
| A real browser on a desktop and a phone width | manual run of the settings screen against an isolated stack (see the report of the work) |

**Not verified here.** The stale-sign-in path was checked in unit and integration tests (see the report of the work for the browser run); a
purge that is interrupted is rolled back (one transaction), so there is no resumable half-deleted state to test. The merged list
of the screen orders Projects and channels (whole) with the Tickets and Docs loaded so far, so a row older than the loaded pages can
appear after "Show more".
