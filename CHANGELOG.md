# Changelog

## 0.9.0

Penfii 0.9.0 is about working alongside others and alongside AI apps without losing or mixing up changes: rights taken away take effect before the next change, a restore can no longer hand out old change numbers again, open screens catch up after lost notices, and AI apps read only the page they ask for. People also get display settings, a language for e-mail and push, channel renaming and a clearer search.

A Doc’s history now shows what changed and what a restore will change, and operators see where time and refusals come from. Docs keep automatic records of what saves replace, so that the text from just before an AI app or somebody else changed it can be compared and restored. A Ticket’s history opens in the same window.

### Upgrading from 0.8.0

Follow [From v0.8.0 to v0.9.0](docs/self-hosting.md#from-v080-to-v090).

- **Back up first** with `scripts/backup.sh --pause`. Going back is a restore of that backup, never a downgrade: do not start 0.8.0 on the upgraded volumes.
- **One database migration**, `0013_after_v0_8_0.sql`: history rows keep the name of the AI app that made a change (filled in for past changes where it can still be told), the delivery of events gets a new order and index, each Project gets the lowest change number a reader may continue from, new Doc Versions say whether a restore made them, Docs get tables for their automatic records, and AI app sign-ins get a counter for refreshes that were sent twice. It deletes no content. **Stop the old server first** (`docker compose stop core-api`), because its writes and the migration would wait for each other; if `db-setup` stops all the same, nothing was changed: stop core-api and run `docker compose up -d` again.
- **The object store image** moves to `pgsty/silo:RELEASE.2026-12-26T00-00-00Z`, the official image as before. It is pulled on the first `up`; the volume, bucket and app account stay as they are.
- **No new setting is required.** Optional: `PENFII_DOC_RECORD_RETENTION_DAYS` says how long automatic Doc records are kept (default `90`, `0` for ever). Add it to the Compose file under `core-api`; in `.env` alone it does nothing.
- **Going back to 0.8.0:** its `erasures apply` refuses a list that holds the new kind `docRecord`; remove those lines first ([Self-hosting](docs/self-hosting.md#from-v080-to-v090)).
- **Automation rules that react to a change of the requester now run**, without a new approval. In 0.8.0 they never did.
- **A restore by hand needs one more step:** `admin-cli after-restore --apply` ([Self-hosting](docs/self-hosting.md#database-checks-and-restoring-by-hand)). `scripts/restore.sh` does it itself.
- **A backup made by your own tool** can now be reported to `doctor` with `admin-cli backup-record`; until then `doctor` keeps saying there is no backup, as before.
- **Ask people to reload every open Penfii tab.** A tab of 0.8.0 can still replace the role another admin gave a Team in a Project.

### Supported platforms and known limitations

- Supported installations and upgrade paths are in [Self-hosting](docs/self-hosting.md#what-is-supported): `linux/amd64` with the bundled Compose files only.
- The whole end-to-end suite ran in the Playwright builds of Chromium, Firefox and WebKit on Linux on an earlier candidate; the changes after it were tested with the whole suite in Chromium and the multi-user scenario in all three. Safari itself, real phones and tablets and real input methods (Korean, Japanese, Chinese) were not tested ([Browsers](docs/known-limitations.md#browsers)).
- Tried with a real AI app: Claude Code 2.1.358 (`claude-haiku-5-5`) passed the eleven work scenarios on a throwaway server, one run each, with no write that was not asked for; two of them go on from a kept position in the change feed, one as a Viewer. Other AI apps were not tried with this version (PFI-312).
- **Write speed compared with 0.7.2 has no valid result, and the final build was not put under load for hours** ([Known limitations](docs/known-limitations.md#deployment)).
- See [Known limitations](docs/known-limitations.md) for the full list.

### Changed (API and MCP clients: read this)

- **Team participation and grant requests need `role`** (REST); `null` ends a participation. A request can say which role it read (`expectedRole`) and then answers `409 version_conflict` if another admin changed it (PFI-308).
- **Channel names are unique within a Project** (or among the Workspace channels). Creating or renaming to a taken name answers `409 channel_name_taken`; names that already repeat stay. Channels can now be renamed with `name` (PFI-360).
- **Search** (REST and MCP `search`): messages and Tickets are narrowed to what the person can read before results are picked, messages rank higher than Tickets and Docs that only mention a word (for two or more words or a phrase, a Ticket, Doc, file or space whose title or name holds them all still comes first; for one word only a Doc, space or saved view), and results say where they are (the people of a DM, the place of a file, when it was updated). A page can hold fewer results than `limit`, or none, and still have a `nextCursor`. Over MCP the place of a file is named only with the scope that opens it (`conversation:read`, `ticket:read` or `doc:read`). When part of the search index does not answer, the search is unavailable (`503`) instead of showing a part of the results (PFI-331).
- **MCP `ticket_list`, `board_get` and `work_list` read only the page asked for.** The cursors of `ticket_list` and `work_list` are new: a numeric cursor of 0.8.0 is refused, a cursor belongs to the list it came from, and a list that must be complete is read again from the start. The Resource `penfii://projects/{id}/tickets` lists in board order (PFI-342). The database role of the server no longer compiles its statements (`jit = off`, set by `migrate` and `db-provision`), which took longer than running them.
- **MCP `project_changes_list`** says which Tickets of a Project changed since a position, and gives `projectAccessVersion`, which changes when the person may see other Tickets of that Project. `workspace_overview` says the last change number of each channel and direct message and an `accessVersion`, which tells that somebody’s access in the Workspace changed (PFI-343).
- **Ticket revisions:** `include=snapshot` on `GET /v1/tickets/{id}/revisions/{n}` and `ticket_revision_get` adds the fields as stored, as the reader may see them; a revision says which AI app made it (`via`); a restore answers what was applied and what was skipped (PFI-349).
- Doc Versions say their `origin` (made by hand, or before a restore) (PFI-348).
- **Ticket activity, history and the Inbox no longer name what the reader cannot open:** the key and id of a predecessor, the reason of its waiver, a copy's source, and the Project a Ticket came from or went to can be missing, and a parent the reader cannot read is the words "a ticket you cannot see". Keys a Ticket had before a move are still given, as they lead to it (PFI-306).
- **A comment on a Doc of a Project in the trash** is refused with `409 project_trashed` (was `project_archived`) (PFI-299).
- **A bulk change sent again with the same key** tries the Tickets that failed for a passing reason again and never changes one twice. A key already used for another change is refused before anything changes (PFI-329).
- `GET /v1/projects/{id}/board` and `board_get` give `changeSeq`, the change number the cards show (PFI-294).
- `GET /v1/me` and `me_get` give `notificationLocale`; `PUT /v1/me/locale`, `me_update_profile` and `automation_rule_create` take `locale` (PFI-358).

### Added

- **Display settings:** interface text size, content text size and density, kept in each browser (Settings > Display). What was called the density of chat and tables is now their layout (PFI-352). Every screen follows them: with small text and compact rows there is still enough to press, with larger text the tools wrap and panels stack sooner instead of being cut, and in the dark theme the chosen part of a switch can be told apart (PFI-353). In running text a long name of a linked Ticket or Doc is shown whole, on several lines if needed, instead of being cut.
- **Doc history** shows what changed since the last Version, compares any two, and shows what a restore will change before doing it; Versions made by a restore are marked (PFI-347, PFI-348). A Ticket’s history opens in the same window: each saved change beside the one before it, the whole Ticket as it was, and **Choose fields to restore…**, which shows the value now and then and changes only the ticked fields (PFI-349).
- **Automatic Doc records:** a save keeps what it replaces when another person or an AI app wrote it, or after ten minutes of one person’s saves. Only people who can edit the Doc see them, for 90 days by default; they can be compared and restored in the Doc’s history, beside the Versions, and a manager of the Doc can delete one (PFI-357). Over REST and with the MCP tools `doc_record_list`, `doc_record_get`, `doc_record_restore` and `doc_record_delete` (PFI-355).
- **A language for e-mail and push notifications**, and rules made from Automation templates write in the maker's screen language (PFI-358).
- **Channels can be renamed** (PFI-360).
- The AI app consent page and *Connected apps* say which Workspaces block AI apps or allow only reading (PFI-361).
- `admin-cli after-restore` moves change numbers and revisions on after a restore (PFI-294).
- `admin-cli search-verify` compares the search index with PostgreSQL document by document; `--repair` fixes only what differs (PFI-332).
- `admin-cli backup-record` tells `doctor` about backups made by another tool (PFI-304).
- `admin-cli automation-missing-steps` counts finished automation runs that lack some of their steps, which releases up to 0.7.2 could leave (PFI-309).
- The operations guide says how fast the database grows (PFI-336), how long backup, restore and upgrade took where measured, and what a full database does (PFI-305).
- Before you remove a member or disable an account, Penfii says how many open Tickets you can see assigned to them; they stay assigned (PFI-359).
- `GET /metrics` on the operator port tells where time, refusals, database errors, deliveries and screens that fell behind come from; the earlier metric names stay ([Operations](docs/operations.md)) (PFI-339).

### Changed

- Search results show where, who and when; *Back* returns to the opened result; the quick jump opens people and says why a filter is wrong (PFI-362).
- The Timeline of a large Project draws its first 200 lines, planned work first, with more on request (PFI-326).
- Fewer database writes and Board queries while many people work at once (PFI-287), and delivering events no longer slows down when many wait behind a long history (PFI-292).
- On phones and tablets the buttons of a Board card are larger and no longer crowd the title (PFI-299).
- Doc drafts left unchanged for 14 days are removed from the browser (PFI-307).
- History keeps the name of the AI app a change was made through, also after the call log expires or the app is renamed (PFI-356).
- Opening a Project reads the Board once instead of twice. A tab nobody looks at waits with its reads until it is seen again, and your own change of a Ticket reads that card and not the whole Board. A Doc you can no longer open leaves a hidden tab at once (PFI-325).
- Opening a Doc no longer reads the list of Docs again for every part of the screen, and sending a message counts that one conversation and does not read the whole Workspace list up to three times (PFI-344).
- Opening the history of a Ticket or Project no longer slows down as the log of AI app calls grows, and a message in a busy Workspace no longer costs a database read for every open tab (PFI-364).
- The first search after a quiet time is as fast as the next ones (PFI-366).

### Fixed

- **A change made while your admin role is being taken away, or your account disabled, no longer goes through** for roles, members or sharing (also in 0.8.0) (PFI-334).
- **After a restore, a change from before it can no longer be missed or silently overwrite newer text** (also in 0.8.0) (PFI-294).
- An open Board catches up within 15 seconds when the notice of a change was lost, and a change is announced although the client that made it disconnected. Change numbers go on after another Project was deleted for good (PFI-294).
- A notification, unread message or work change made while a screen was opening appears without a reload (also in 0.8.0) (PFI-344).
- Adding people or a Team no longer replaces a role another admin gave in the meantime. In the batch dialog, *Retry* and closing during a run could add people to another Team than the one chosen (also in 0.8.0) (PFI-308).
- A rule started by hand, and a retried run, begin at once instead of within ten seconds (PFI-309).
- A manual Automation run on several Tickets no longer runs some twice after a failure, and the history no longer shows a step of an ended run as still running (PFI-309).
- *Discard and leave* really removes the draft (PFI-307).
- A workflow draft with a mode Penfii does not know is refused (`422 invalid_mode`) instead of being saved and shown again (also in 0.8.0) (PFI-312).
- In an archived Project the comment box of a Doc is replaced by a note that keeps unsent text; while a message is edited on a phone its actions are hidden (PFI-299).
- `scripts/restore.sh` says *Restore incomplete* however it was stopped, and no longer ends with the exit status of a best-effort restore when a command failed (also in 0.8.0) (PFI-294).
- Storage, invitations and connected apps in the settings are clearer, their buttons are easier to press on a phone, and a server failure is no longer shown as an English sentence (PFI-299).
- A document of an archived or trashed Project says why it cannot be changed, names the Project to the people who take part in it, and takes no comment; a document in the trash says so too when its Project is in the trash (`restoreBlocked` and the refusal are `project_trashed` then, not `project_archived`) (PFI-299).
- **Removing a member asks about the person chosen last.** A slow answer about one member could replace an open question about another; the same for shortening how long recent visits are kept (also in 0.8.0) (PFI-359).
- A message sent while reading older unread messages is shown at once (also in 0.8.0) (PFI-308).
- Sprint and Milestone dialogs say in the dialog why something failed, can be pressed again safely after a lost connection, and the figures of a running Sprint follow the work without a reload (also in 0.8.0) (PFI-323).
- A dialog that fails says so beside its button, also on a phone and with large text; a long thread beside a long channel stays quick when a reply is sent (PFI-323).
- A live connection whose client stops reading is closed after 30 seconds. Before, it could stay open after the person had signed out; nothing was sent over it (also in 0.8.0) (PFI-305).
- A scheduled backup without a terminal sends no mail when it succeeds, and a backup that went through a restore rehearsal is no longer reported as damaged (both also in 0.8.0) (PFI-305).
- After the live connection of a Project dropped and came back, Sprint, Milestone and workflow changes that others had made meanwhile could be missing until a reload, when the screen had read the Project anew shortly before the drop. They are shown now (PFI-323).
- **A change whose answer got lost is no longer called a failure.** Penfii says that it does not know whether the change was made and what to do next, and keeps what you typed. Sending a form again with the same content does not do it twice; where pressing again could make a second one, the message says so (also in 0.8.0) (PFI-323).
- On a phone the search, *Display* and the other tools above the Tickets wrap instead of being cut off, and the main buttons are easier to press (also in 0.8.0) (PFI-323).
- A manual Automation run with changed inputs after a lost answer starts with those inputs; before, it said the run was accepted and ran nothing new (also in 0.8.0) (PFI-323).
- Home's recent chats hold the channels you opened lately, archived channels stand last and marked on the Chat start page, long names wrap in tables, and a comment you posted is shown whole below the tabs (PFI-323).
- A change made in the web app is no longer shown as an AI app's because the app touched the same Ticket soon after (also in 0.8.0) (PFI-364).

### Security

- The single reads that 0.8.0 still checked first and read afterwards now answer from one state of the data, and so do search results (PFI-306, PFI-331).
- **What was deleted no longer stays in earlier search indices.** Until now a rebuild kept the index before it, with everything deleted since; core-api removes such leftovers after the upgrade. OpenSearch no longer records what people searched for: the image goes without the query-insights plugin, and its records are deleted (also in 0.8.0) (PFI-367).
- **An AI app that refreshes its sign-in twice at once, or again after a lost answer, keeps its connection.** The same refresh token sent again within 30 seconds gets the same answer, at most three refreshes in a row; any other second use ends the connection, as before. Tokens are still stored as digests only (also in 0.8.0) (PFI-365).
- An app approved at the moment of a password reset no longer stays connected after it (also in 0.8.0), and core-api's memory is never written to a core dump (PFI-365).
- **Known findings in the official images Penfii uses** (PFI-354): the object store image still ships glibc packages with CVE-2026-146838 (High, fixed by Red Hat, not yet in a silo image: [pgsty/silo#465](https://github.com/pgsty/silo/issues/465)), and Debian has no fix yet for two Perl advisories (core-api and PostgreSQL images) and one of libxml2 (PostgreSQL image), all Critical. Nothing in Penfii reaches the affected code; what was checked is in [Development](docs/development.md#releases).

## 0.8.0

Penfii 0.8.0 is about holding up as an installation grows and about running it: large views stay quick, one person's heavy use no longer slows everyone, a lost connection loses nothing, permanent deletion also erases the copies, and operators get a health check, verified backups and a restore script. The bundled database moves to Debian 13.

### Upgrading from 0.7.2

Follow [From v0.7.2 to v0.8.0](docs/self-hosting.md#from-v072-to-v080); this upgrade is **not** an ordinary one.

- **Back up first** with `scripts/backup.sh --pause`, then **stop the old stack** (`docker compose down`, without `-v`) before the new one is started.
- **PostgreSQL moves to Debian 13** (same PostgreSQL version, same volume). The first start rebuilds the database indexes and takes longer; `admin-cli doctor` must show `collation` `OK` before people use it.
- **One database migration**, `0012_after_v0_7_2.sql`: push subscriptions belong to a sign-in, records for the operator checks, and indexes that make permanent deletion fast. It deletes no content.
- **Some automation rules act differently from their first run**, without a new approval: conditions that 0.7.2 judged on an empty Ticket are now judged on the Ticket, and three triggers that never fired now do, so rules that did nothing start to act and some that acted stop. [Look before you upgrade](docs/self-hosting.md#automation-rules-that-will-act-differently).
- **Deleting a message now deletes its files**, and this cannot be undone. Files of messages deleted before 0.8.0 stay as they were.
- **No new setting is required.** Optional: `PENFII_HTTP_USER_CONCURRENCY` (default `8`) and `PENFII_BACKUP_MAX_AGE_HOURS` (default `48`). The Compose files open an operator port inside their network and do not publish it; do not publish or proxy it in your own files.
- **Erase what earlier releases left behind:** `admin-cli scrub-erased` counts the copies of permanently deleted content, `scrub-erased --apply` removes them for good: take a backup and review the counts first. Backups made before still hold the copies.
- **A restore signs everybody out:** `scripts/restore.sh` ends every session (`admin-cli end-sessions`), so that no open tab goes on showing what the restore removed; `--keep-sessions` for a move with nothing lost. Web Push goes off with the sessions: each person turns it on again in each browser.
- **Restores now ask about erasures:** keep a current `admin-cli erasures export` apart from the backups; `scripts/restore.sh` needs `--erasures FILE` or `--no-erasures`.
- **External sign-in:** so that confirming through a provider keeps working for people who have a password, turn on *Session age claims* in the Google console or add the `auth_time` optional claim in Microsoft ([Configuration](docs/configuration.md#confirming-again-through-a-provider)). GitHub cannot be used for that.
- **Ask people to reload every open Penfii tab.** A tab of 0.7.2 still overwrites settings that someone else changed, deletes a message's files without saying so, and a push subscription made before the upgrade belongs to its sign-in only after the app has been opened once in that browser.
- **Going back is a restore, never a downgrade:** never start 0.7.2 on the upgraded volumes. Its `db-setup` stops there, but its core-api started by itself would run and accept writes. What was permanently deleted under 0.8.0 comes back with the old backup.

### Supported platforms and known limitations

- Supported installations and upgrade paths are in [Self-hosting](docs/self-hosting.md#what-is-supported): `linux/amd64` with the bundled Compose files only.
- The web app is tested with Chromium, Firefox and WebKit (Playwright) on desktop and phone sizes. Push delivery on real phones, Safari on an iPhone or iPad, Korean input with a real input method, screen readers and real Google, Microsoft or GitHub accounts were not tested for this release.
- **Many accounts writing to one Project at the same moment are slower than in 0.7.2:** about 0.81 times as many writes with 20 accounts writing without a pause. The cause is not known yet.
- See [Known limitations](docs/known-limitations.md) for the full list.

### Changed (API and MCP clients: read this)

- **Requests of one person take turns** (PFI-230): 8 are served at once and the others wait. Every `429` says when to come back (`Retry-After`, and `retryAfterSeconds` in the MCP error data).
- **Settings writes can refuse a stale value** (PFI-239): Workspace, Team, channel description, department and role writes take what the caller read (`expected`, `expectedRole`) and answer `409 version_conflict`. A caller that leaves it out overwrites as before.
- A workflow state cannot take the name of another state of the Project: `409 state_name_taken` (PFI-284).
- An invitation whose mail server has not answered within 2 seconds answers `PENDING`; the invitation list shows the result (PFI-238).
- **Fewer tools on request** (PFI-229): `?toolsets=` on the MCP address limits `tools/list` to the `core` tools or named groups.
- MCP agent work (a refused write, a version conflict, two agents, a lost answer, an instruction hidden in data) is tested on every build, and was run with Claude Code; Codex and OpenCode are not verified for it ([MCP tools](docs/mcp-tools.md#clients-and-how-far-each-was-checked)) (PFI-265).
- The API description (`openapi.json`) now describes every successful answer with all the fields it may carry and marks those always sent as required; a later version may add fields or `enum` values, so a client has to tolerate them ([API](docs/api.md)). The server sends what it sent before (PFI-231).
- An invitation's `emailStatus` can be `PENDING`, a new value of that list (PFI-238).
- `oasdiff breaking` against 0.7.2 reports three errors, all of them that new `PENDING` value on the three invitation answers, and ten warnings, all of them answers whose schema is now composed of named schemas, which the tool reads as a changed type and once as a removed `contentMd` that is in fact still required (PFI-231).
- **No room left is its own error:** `507 storage_full` when the object storage or the database is full, and an upload that the object storage does not answer is `503 storage_unavailable` instead of `500` (PFI-266).
- **Deleting a message** (REST, MCP `message_delete`) also deletes the attached files that nothing else uses (PFI-266).

### Added

- `admin-cli doctor` checks an installation, and core-api has an operator port with `/status` and `/metrics` (PFI-268).
- `scripts/backup-run.sh` makes verified, optionally encrypted and pruned backups and can rehearse a restore; `doctor` warns when backups or file checks are old (PFI-235).
- `scripts/restore.sh` restores or moves an installation (PFI-270).
- `admin-cli files-verify` reports files missing from object storage and objects nothing needs (PFI-233).
- `admin-cli scrub-erased` and `erasures export|apply` (PFI-232).
- Owners and admins see what their Workspace's files take, by use, and the limits: in Workspace settings, over `GET /v1/workspaces/{id}/storage` and the MCP tool `workspace_storage`. `admin-cli storage-report` shows the database and every Workspace; [what is kept and for how long](docs/operations.md#storage-and-retention) is written down. There is no quota (PFI-266).
- Profile photos show in chat, Tickets, comments and lists (PFI-272).
- Connected apps shows the address to connect an AI app and what each app may do in words (PFI-229).
- Doc activity and Version history say which AI app a change was made through (PFI-281).

### Changed

- Large Boards, Lists, Tables and Doc lists open quickly: they draw the first entries and more on request. Changes of more than 100 Tickets work (PFI-228).
- Chat and threads use the whole window; a thread opens at half of it and keeps the width you set (PFI-280).
- My Work, the Home work list and the Doc tree update while open when someone else changes them (PFI-276).
- The first screen downloads about 45 kB less (PFI-277).
- The app says when it is offline or reconnecting (PFI-267).
- The invitation form says that the invited address will be shown to the members of the Workspace. Who sees whose e-mail address is unchanged from 0.7.2 and now written down ([Known limitations](docs/known-limitations.md)) (PFI-234).
- A failed upload says why: storage is full, storage is not responding, or the upload did not finish (PFI-266).
- The bundled PostgreSQL image is `postgres:17.12-trixie` (PFI-257).
- Operators: outgoing HTTPS (sign-in providers, push, search) uses a newer library that also offers a post-quantum key exchange. If such a connection fails only after the upgrade, check for an old firewall or proxy on the way.

### Fixed

- In an archived Project, an unsaved edit of a Doc or Ticket comment that the browser kept is shown to copy or discard; it was offered to be continued and the save was refused (PFI-255).
- Comments of Tickets and Docs in an archived Project offer no Edit or Delete, which the server refused; a comment
  being edited when the Project is archived keeps its text and says why it is not saved (PFI-255).
- Choosing a second ticket template, or "No template", while the first was still being read is no longer undone when the
  first arrives.
- A title typed in a new Ticket before the Project's default template arrived is kept when the form is closed, as
  other typed text is (also in 0.7.2).
- The title of a new Ticket takes no typing while Create is on its way, so the next title typed on a slow connection is
  no longer thrown away when the answer comes (also in 0.7.2).
- A long word in a person's or a Team's name no longer pushes the last column of the Team members table out of its card,
  and a long Team name no longer makes the organization and Members pages scroll sideways on a phone.
- When overwriting a Doc is refused because the other text could not be kept as a Version, the question says so
  (also in 0.7.2).
- An application's request to revoke its token that failed was answered as done, and a refresh token could be revoked
  while its application stayed listed as connected. The revocation is now all or nothing, and a failed one answers `503`
  (also in 0.7.2).
- The archive and trash lists no longer keep a row you just restored or deleted when the search typed before it was still
  loading (also in 0.7.2).
- An Automation run that continues after an interruption, or is retried, fills in who triggered it and what the
  event changed (`{{actor.name}}`, `{{event.before.…}}`); such a step failed with a missing variable (also in 0.7.2).
- An Automation run that was interrupted while its steps were being recorded, for example by a restart, does all of them;
  it did only the recorded ones and was shown as succeeded. Runs that already ended that way are not repeated (also in
  0.7.2).
- An Automation run that was interrupted just after a step changed a Ticket, for example by a restart, continues with
  the next step; it was recorded as failed although the change had been made (also in 0.7.2).
- Enter in a Ticket's estimate sends it once; it was sent twice, as the field loses the focus while it is saved. Leaving
  a title whose save had failed no longer sends it again by itself (also in 0.7.2).
- What is typed while a Doc is being saved stays on the page and is saved next; before, it could be lost, for
  example after *Ctrl+Enter* (also in 0.7.2).
- The box that edits a message takes no typing while its save is on the way; text typed then was lost when the box
  closed (also in 0.7.2).
- Asking again to edit a message whose edit box is already open, with *↑* in the empty composer or *Edit* in the phone's
  sheet, goes back into the box; it replaced what was typed with the saved text (also in 0.7.2).
- What is open stays open when the server is away for a moment, for example during a restart: a page, list or comment
  that was read is no longer replaced by an error, and what is being typed stays (also in 0.7.2). Access that has
  ended still closes the page.
- A page reloaded while the server is away says so and opens by itself when it is back, and failed reads say *The server
  is not answering* instead of `HTTP 502`.
- A side list says that it is empty only after it was read (also in 0.7.2).
- Signing in again after a session ended by itself brings back what was kept for you on every screen.
- Opening a Doc at the moment it is moved to the trash or restored no longer answers *not found* (also in 0.7.2).
- Opening a file or picture of a Doc at the moment the Doc is restored from the trash no longer answers *not found* (also in 0.7.2).
- When access ends while something is being saved or sent, the list of unsaved text shows only what really was not saved.
- A ticket title, a Sprint goal and the description of a Milestone or channel that were typed and not saved are offered
  again after a reload or a new sign-in, as ticket descriptions are (lost in 0.7.2).
- When a save is refused because somebody else saved first, the explanation is brought into view; in a long text it was
  above the screen.
- With a conflict over a ticket's title shown, the first press of its buttons works (also in 0.7.2 it could be lost).
- Reading a long page no longer jumps when somebody else saves it.
- A page moved to the trash (or made read-only) while you were writing now says that your unsaved changes are kept.
- Template manager by keyboard: editing a template starts at its name, and going back returns to its Edit button.
- Signing out now asks first when messages that failed or are not answered yet would be lost, and says how many.
- A message that failed to send, or was not answered yet, is no longer lost when the session ends by itself or the page
  is reloaded (also lost in 0.7.2 when the session ended): the same tab shows it again, to be sent again once. Signing
  out removes it. A file the server has removed since is named, and the message goes without it. Its text is
  back in the box too; where the box holds other text, sending that asks before the unsent message is removed. Its files are back as
  attachments of the box; a file that was still uploading or is no longer on the server is named, to be attached again.
- A message that fails to send while the list stands at the first unread message is brought into view with its reason
  and "Send again"; before, it was added below the screen.
- In a very low window (a phone layout zoomed to 400%) the messages can be read: the two bars scroll away above the
  conversation and an empty message box is one row.
- "Send again" on a failed message sends that message as the row shows it. Before (also in 0.7.2), whatever had
  been typed in the box meanwhile was posted instead, and the failed message was lost.
- In a very low window a dialog's title and buttons scroll with its text instead of covering it.
- In a low or zoomed window the Board and the Table can be scrolled into view again.
- The archived Tickets panel is no longer squeezed out of sight under a full Board or Table.
- An automation rule's validation problems and preview notes are shown in the person's language, naming the branch,
  action and field instead of a JSON path. The API adds `textCode`/`textValues` and `noteCode`; the English
  sentences and the present fields are unchanged.
- A Ticket or Mirror card moved by drag, Alt+arrow keys, "Move to top" or an MCP client could land in another place
  than the one chosen, on Boards with more than about nine cards. Cards already placed keep the order you see.
- Saving settings no longer overwrites a change someone else made in the meantime, and answering *leave without saving?* no longer saves the form (PFI-239).
- Chat no longer loses changes or stays broken after a failed read or a lost connection (PFI-267).
- A chat message that could not be sent stays with the channel or thread it was written in. Before (also in 0.7.2), switching and then choosing *Send again* posted it where you had switched to, and attached files and a send still in progress went along too.
- What you type and attach for a new direct message no longer stays for the next person you pick, and a slow send no longer takes you back to the first one (also in 0.7.2).
- A message written offline, and a Doc or Ticket opened while a part of the app could not be fetched, stay usable; formatted text is drawn when the connection is back (PFI-267).
- Unsaved edits left in a closed tab can be continued, and discarding one asks first (PFI-255).
- A mention in a Doc comment opens the Doc at that comment (PFI-274).
- One reminder that always failed no longer stops every other reminder (PFI-269).
- A long app name stays inside the Doc activity card and the version list (PFI-281).
- A scheduled, due-date or manually started automation rule now judges its branch conditions on the Ticket. Before
  (also in 0.7.2) it judged them on an empty one: positive conditions never held and negative ones (*is not*, *is
  empty*, *not*) always did, although the preview judged the Ticket.
- The same held for rules started by a comment, a mirror, archive or copy, for their branch conditions and
  their trigger conditions, and for trigger conditions about what events do not record, such as the creation time or
  the description (also in 0.7.2).
- Rules triggered by *a ticket is assigned*, *a field changes* and *requester or watchers change* now run; in 0.7.2
  nothing started them.
- The preview of a scheduled or due-date rule says when its target filter leaves the Ticket out.
- The rule builder no longer offers *a ticket is trashed*, on which a rule cannot act, offers no conditions on Ticket
  fields for a Sprint trigger, and names the trigger of a saved rule that it does not offer.
- A rule's trigger condition is judged only for a Ticket its approver may read, in a Project the rule was approved
  for, so that whether a run appears tells nothing about another Ticket (also in 0.7.2).
- An automation rule counts days in its own time zone (UTC when it has none): a date filter on an event, and conditions
  on when a Ticket was created, updated or is planned to start, no longer compare the UTC day (also in 0.7.2).
- **Manual and event automation rules can be given a time zone**, and a rule made in the web app starts in yours. A saved rule without one still counts days in UTC, and the builder says so.
- The database no longer stays busy after a burst of changes: with nothing left to deliver, the look for new events could
  read every event ever recorded, twice a second, until the table statistics were renewed (also in 0.7.2).

### Security

- **What is read at the moment your access ends, or a Ticket moves, no longer includes what came after it** (also in 0.7.2).
  Each of these answers from one state of the data now: messages, threads and a conversation's changes; Tickets with their
  comments, history, sub-tickets and dependencies; Doc comments, templates and places that refer to a Doc; planning, Sprint
  results and reports; automation rules and runs; the Inbox. A few single reads still check first and read after (PFI-306).
- **Permanent deletion also erases the copies** kept in notifications, automation history, drafts and stored responses, and a restore can erase them again (PFI-232).
- Signing out or ending a device's session also stops its push notifications, and a sign-out made offline is finished when the network returns (PFI-254).
- **Confirming who you are through a provider** needs proof of a new sign-in for an account with a password; GitHub is not offered for it. A provider sign-in without that proof no longer counts as a recent one for such an account (PFI-282).
- The web image no longer carries go-jose v3 (GHSA-mgcc-cww5-fp2q) (PFI-273).

## 0.7.2

A stabilisation release: no new screens. Text you have not saved is protected when someone else saves first, when you use several tabs and when an item goes away; open screens follow changes of access more surely; and a stale sharing screen can no longer give access back.

### Upgrading from 0.7.1

- **Back up first** with `scripts/backup.sh --pause`, and keep the backup until you have checked the result.
- **No migration and no new setting.** The database stays as 0.7.1 left it.
- **Reload every open Penfii tab after the upgrade.** A tab of 0.7.1 can still remove access to a Doc, but adding people or sharing it more widely is refused until it is reloaded; and unsaved text between tabs, and push notifications on a shared browser, are protected fully only when all of its tabs run 0.7.2.
- **Scripts, API and MCP clients that share Docs:** see *Changed (API and MCP clients)*.
- **Going back:** as the database is unchanged, the 0.7.1 directory can be started again on the same volumes. Open tabs have to be reloaded again. A backup is still the way back when data was damaged.

### Supported platforms and known limitations

- The images are `linux/amd64` only, for Docker with Compose v2; other platforms are not tested and not supported.
- The web app is tested with Chromium, Firefox and WebKit (Playwright) on desktop and phone sizes. Push delivery on real phones, Safari on an iPhone or iPad, Korean input with a real input method and screen readers were not tested on devices for this release.
- See [Known limitations](docs/known-limitations.md) for the full list.

### Changed (API and MCP clients: read this)

- **Giving more access to a Doc needs what was read** (PFI-256). A change of visibility or participants that lets anyone read or edit more names the current state (`expected`, `expectedParticipants`); without it, or when it is stale, it answers `409 version_conflict` and says what to read. Taking access away needs nothing, as before.
- **New:** `PUT /v1/docs/{id}/access` changes visibility and participants together or not at all (PFI-256).
- **WebSocket:** every socket sends a heartbeat every 15 seconds; the one of the user socket carries the access version (PFI-240). `unread.changed` names one Workspace per frame in `workspaceId` (PFI-243). A client that does not know these reads as before.

### Changed

- Moving a page into another Project no longer shares sub-pages that had been closed or shared elsewhere, and says how many could not be changed (PFI-256).
- With several Workspaces, a message in one no longer makes the app read the others again (PFI-243).
- A tab that was open during an upgrade says that Penfii was updated and offers a reload, instead of failing without a reason; one panel, viewer or settings window that cannot load no longer takes the rest of the app with it (PFI-243).

### Fixed

- Saving an outdated sharing screen of a Doc no longer gives back access that someone else had taken away (PFI-256).
- Settings forms (work calendar, notifications, Ticket fields, trash clean-up, status), Doc templates, Automation rules, Sprint goals and Milestone descriptions keep what you typed when someone else saves first; you apply your changes to the latest version or discard them (PFI-252, PFI-253).
- Applying your changes to a Ticket template keeps the fields you did not change (PFI-253).
- Text being written for a Sprint or Milestone can still be copied when the item ends or is deleted (PFI-253), and when you are taken out of the Project or it goes to the trash (PFI-241).
- Unsaved text in two tabs, also in a duplicated tab and for new Docs, no longer overwrites or removes the other's (PFI-245).
- An open screen follows a change of access that sends no notice (a Ticket trashed or moved, an operator's command) within about 20 seconds, and a live connection that stopped silently is replaced (PFI-240).
- Lists and pages that may no longer be read are cleared from open screens, and the file viewer closes when its file is refused (PFI-241).
- A Ticket, the Project settings and Workspace administration stay on screen when a later read fails for a moment (PFI-252).
- After editing a Ticket, moving it to the trash or archiving it in the same tab updates the Project overview and lists without a reload; a change whose request got no answer is read again (PFI-251).
- A Ticket can no longer be completed past open Subtasks or predecessors, or mirrored into a State being deleted, when an administrator changes the workflow at the same moment (PFI-236).
- Rows no longer move under the pointer when a channel's unread mark goes, when a Ticket's date or requester takes focus, or when you press something while editing a Ticket title (PFI-242).
- On a narrow phone with large text, a Ticket keeps its status control and its comment controls on screen, and its section buttons take one row instead of most of the panel (PFI-242).
- On a shared browser, signing out now turns off push notifications for that browser, a sign-in removes a push subscription left by someone else, and a push meant for an earlier person shows nothing of its content; push comes back when the same person signs in again. When the app cannot tell whose a push is, it only says that there is a new notification (PFI-237).
- The web server no longer tells browsers to remember for a year that a file is missing, so going back to another version does not leave some browsers without it (PFI-243).
- A Project you have not joined shows whom to ask (PFI-243).
- A choice made in a dialog is no longer undone by the dialog's own closing: *Continue here* for a new Doc whose place is gone opens the draft instead of falling back to the Doc home (PFI-258).
- On a phone, the Teams tab and *Show in the org chart* show the org chart instead of an empty screen (PFI-258).
- Saved, Later, recent visits and pins take the new title of a Doc or Ticket when this tab learns it (PFI-258).
- An Automation rule can write a Ticket's status by its name: `ticket.statusName`, `event.before.statusName` and `event.after.statusName`. The variable offered as *Ticket status* wrote an id into comments and messages; it still does, for rules that rely on it, and is now called *Ticket status ID* (PFI-258).
- *Add to team* waits until a Team is chosen, says what the Team gives access to, and says when it failed. Someone who may not make an Automation rule is told who can, instead of getting a button that cannot work (PFI-258).
- A Project address that cannot be opened says so and leads to all Projects; a Sprint that would end before it starts, and a search that is too long, say what is wrong (PFI-258).
- The reason an invitation mail failed is in the reader's language, and the actions of an invitation are on screen at usual laptop widths (PFI-258).
- Dialogs, settings and templates with something typed in them ask before it is dropped, also when another form further down the page has nothing to save; changes in the organization chart that are not applied yet do the same (PFI-258).
- A Doc page shows all of its comments; before, only the oldest 50 were read, so a comment just written on a busy page did not appear (PFI-258).
- When a file failed to upload, the editor says that this is what stops saving. An empty file is named as such and no longer holds back the files chosen with it (PFI-258).
- A Doc page or template of the documented 4 MiB can be saved; larger request bodies are answered `413 body_too_large`. Unknown `/v1` addresses and wrong methods answer the usual JSON error (PFI-258).
- Mentioning someone in a Ticket comment now reaches their Inbox (and their devices, where push is on), and opens the Ticket at that comment (PFI-258).
- An application whose tokens were all revoked is no longer listed as connected (PFI-258).
- Text typed in a chat box is no longer lost when saving its draft fails: the save is tried again and the text survives a reload (PFI-258).
- Dragging a bar in the Gantt chart no longer opens its Ticket, and the web app no longer accepts two workflow states with the same name (PFI-258).
- A DM's row in the Inbox archive shows and opens its newest message, and Do Not Disturb no longer accepts the same start and end time, which never applied (PFI-258).
- A new Team shows its member count at once; a new password that is refused is explained in the reader's language; names show their length limit where a longer one used to end in a general failure (PFI-258).
- The search above the page tree says that it reads titles only, and offers the full search when none matches; deleting a workflow state says that Tickets in the archive or trash block it too (PFI-258).
- The keyboard stays where it was after a dialog of the account menu or *Move*, after ending a Doc edit, sending a Doc comment with Ctrl+Enter and deleting a template (PFI-258).
- The bar and toolbar of the PDF viewer are no longer see-through (PFI-258).
- Small corrections on phones, in reports and in the Gantt chart: hidden explanations, a wrong page title, notes shown as figures, text against an edge (PFI-258).

### Security

- The remaining known vulnerabilities of the bundled images were checked again on 2026-12-23 (PFI-246): no newer upstream image that Penfii can use fixes any of them, so the image versions are those of 0.7.1. The scan results are in the release assets (`sbom-policy.json`).

## 0.7.1

A quality release: no new screens. Search and the other event deliveries keep up with a large backlog and survive an OpenSearch outage without giving changes up, large Boards, the channel list and unread counts load far less data, several races that could lose or duplicate a change are closed, sign-in data is cleaned up more strictly, and the REST and MCP contracts say what the server does.

### Upgrading from 0.7.0

- **Back up first** with `scripts/backup.sh --pause`, and keep the backup until you have checked the result. `db-setup` runs `admin-cli migrate`, which applies **one** migration, `0011_after_v0_7_0.sql`. It:
  - adds a version number to the Workspace's MCP policy;
  - adds three columns to the event delivery records (the order of the event, whether a delivery waits for its next attempt, and since when one has been held back), fills them for unfinished deliveries and replaces their indexes;
  - builds an index over messages for the unread counts, and a view of who takes part in which Project.
- **The API is down while the migration runs.** It took under 1.5 seconds on a test installation with 100,000 messages and 434,000 delivery records, about 22 seconds from stop to healthy. The time grows with the number of unfinished deliveries. It is one transaction: if it fails, nothing has changed.
- **Pull the images before `up`:** `docker compose pull && docker compose up -d`. The official PostgreSQL image is rebuilt under the same tag with security fixes, and `up` alone keeps the one you have.
- **Only from 0.7.0.** The upgrade was tested from v0.7.0 (the release candidate was installed from the v0.7.0 ZIP, seeded, upgraded and checked). Coming from an older release, upgrade to 0.7.0 first (its section below) and check it.
- **Going back is a restore, never a downgrade.** There is no down migration: restore the pre-upgrade backup (PostgreSQL **and** the file store) and start the 0.7.0 directory; what was written since is lost. The 0.7.0 images do not run on the upgraded database: their `db-setup` stops with "migration 11 was previously applied but is missing in the resolved migrations", so core-api is not started. Do not start the 0.7.0 `core-api` by hand on that database: it accepts writes, but search, the Inbox and notifications are no longer updated.
- **The migration deletes nothing, but the server now cleans up internal records** (see *Changed*): the first pass starts a minute after the start, and a large installation takes several hourly passes.
- **Search changes given up in an earlier outage:** run `admin-cli search-status` once; if deliveries are `DEAD`, run `admin-cli events-retry --consumer search`.
- **Settings:** no new setting is required. New and optional: `PENFII_EVENT_RECORD_RETENTION_DAYS`, `PENFII_IDEMPOTENCY_RETENTION_DAYS`, `PENFII_SESSION_RETENTION_DAYS` and `PENFII_RETENTION_BATCH` ([Configuration](docs/configuration.md)).
- **Scripts and API clients:** a write that names an unknown field is now refused (see *Changed*).
- The procedure is in [Self-hosting](docs/self-hosting.md#from-v070-to-v071).

### Supported platforms and known limitations

- The images are `linux/amd64` only, for Docker with Compose v2; other platforms are not tested and not supported.
- The web app is tested with Chromium, Firefox and WebKit (Playwright) on desktop and phone sizes. Safari on an iPhone or iPad, Korean input with a real input method, high-contrast mode on a real system and screen readers were not tested on devices for this release.
- See [Known limitations](docs/known-limitations.md) for the full list.

### Changed (API and MCP clients: read this)

- **An unknown field in a JSON write is refused** (PFI-223). A write by a signed-in person that names a field the operation does not have answers `400 validation` naming the field, and nothing is written; it used to be dropped without a word. The request bodies in `openapi.json` say so (`additionalProperties: false`). Not affected: the routes used before sign-in, the OAuth endpoints and client registration, and the queries. The web client of v0.7.0 sends no such field.
- **An id or query parameter that does not fit** answers `400 validation` as JSON and names the parameter; a bad id in a path used to answer `text/plain` (PFI-223).
- **An `Idempotency-Key` is remembered for at least 7 days** (PFI-217). After that the same key is a new request. The keys of Automation steps stay as long as their run does.
- **The Workspace's MCP policy has a `version`** (PFI-210). `PUT` takes an optional `expectedVersion` and answers `409 version_conflict` when it is stale; without it the policy is saved as before.
- **`workspace_overview`** (MCP) answers within 16 KB for a Workspace of any size, says what it left out, and reads the rest with `section` and `cursor` (PFI-224).
- **MCP protocol:** the unsupported-version error and `server/discover` list every version the server accepts, and `tools/list` refuses a cursor it never gave with `-32602` (PFI-224).
- **New reads:** `GET /v1/projects/{id}/board/cards` gives the cards of named Tickets as the Board shows them (PFI-221); `POST /v1/workspaces/{id}/conversation-counts` gives the unread counts of named conversations (PFI-220). The `unread.changed` frame of the user socket names the changed conversations in `conversationIds` when it can; a client that does not know the field reads as before (PFI-222).
- **`openapi.json` matches the answers** (PFI-223): nullable fields are written the OpenAPI 3.1 way; the Views, Doc templates and Doc participants answers are arrays; `/mcp`, client registration, the OAuth metadata documents and several error statuses are described; `snippet` and `archived` of a search result are optional, as a person or an organization never had them. A generated client may need to be generated again.
- The MCP catalog has 261 tools under the standard policy, as before.

### Changed

- **Search and event deliveries keep up with a backlog** (PFI-219). Claiming work no longer slows down as the backlog grows, and the search index is written in bulk requests. In a test with a backlog of 100,000 search deliveries the server worked through about 1,500 events a second instead of 30.
- **A search outage gives nothing up** (PFI-214). While OpenSearch cannot be used, indexing pauses and spends no attempts, then catches up by itself. A document that cannot be indexed is given up alone, after its attempts, and does not hold up the others.
- **`admin-cli search-status` and `/readyz` say more:** the pending search deliveries, how long the oldest has been due, and documents missing from, or left over in, the search index (PFI-214, PFI-219).
- **The app reads less** (PFI-201, PFI-212, PFI-221, PFI-222):
  - it no longer reads the same data again on every screen, section change and return to the tab: data is read again after 30 seconds (5 minutes for the Board and the Docs tree) or when the server says it changed. When what you may open changes, everything loaded before counts as out of date at once;
  - a teammate's change updates the open Board with that card alone instead of the whole Board (about 1 KB instead of 1.9 MB on a Board of 2,150 Tickets);
  - a new message updates the unread counts without reading the whole channel list, and coming back to a tab counts them again, so that what you read in another tab or on another device shows;
  - the Project overview no longer loads the Board;
  - the unread Inbox is checked every five minutes instead of every minute; new items still arrive at once.
- **The channel list is faster** on installations with many channels and messages (PFI-220). With 916 channels and 200,000 messages it answers in 14 ms instead of 56 ms for a member who has read most of them.
- **Internal records are cleaned up** (PFI-217): event delivery records after 30 days, idempotency records after 7 days and ended sessions after 30 days. Unfinished and failed deliveries are never removed.
- **Logs** (PFI-217): every service of the Compose files keeps at most three 10 MB log files (applied when the containers are created again), a health probe no longer writes a line at the default level, and a log that is not a terminal has no colour codes.

### Fixed

- Editing, moving, assigning or commenting on a Ticket while its Sprint was being completed, or while a finished Sprint's scheduled archive ran, could deadlock and answer 503 (PFI-210). Writes to the Tickets of one Project now wait for each other: 20 writers saving in one Project without a pause get about 300 saves a second instead of 400; with ordinary use, or in different Projects, nothing is slower.
- Two administrators who changed the MCP policy at the same time could overwrite each other; the settings screen now keeps your choices and says that it changed (PFI-210).
- Submitting a new Sprint or Milestone again after a lost answer no longer creates a second one (PFI-215).
- Documents could be missing from the search index, without any error, when OpenSearch refused a whole request (PFI-219).
- Another person's reordering of a card you had edited did not move it on your Board until a later reload, and a change made while a Project screen was still opening could be missing until the next refresh (PFI-201).
- A Doc of an archived or trashed Project can no longer be erased from the trash, and no page can be made in, or shared into, an archived Project through its sharing setting (PFI-209).
- In high-contrast (forced colours) mode the workflow graph, the chart and timeline labels and the sidebar chevrons use the system's colours (PFI-226).
- On a phone, a tap on a page in the Docs tree could do nothing after another page had been tapped, because the rows moved under the finger.
- In the Docs tree, a long Project key no longer breaks over several lines and squeezes the Project's name.
- An open screen was not told when a Team was given a Project role or another one, or when your Team role, your right to waive dependencies or manage pins, or a channel's "members may invite" switch changed, or when you were made the admin of a Project that had none: it went on offering the old actions until it was next read. Your browser is now told at once (PFI-201).
- While the app's live connection is down, a screen you go back to, or a tab you come back to, is read again instead of shown from memory, so what you lost access to meanwhile is not shown. A connection that stops without closing is not noticed (PFI-201).
- The "Let members add other people" switch of a private channel always showed off, so it could not be seen or turned off, and members were never offered "add" (PFI-201).
- In search results, the mark of a finished Ticket's state is dark enough to see on its green background in the light theme.
- In a low window, a person's card opened from a name in the middle of a conversation no longer goes under the header, and its Team list gives way so that the card's button stays in view.
- An image, video, table or PDF that was open in the viewer no longer stays on screen over the sign-in page after signing out or when the session ends (PFI-201).

### Security

- **Changing your e-mail address signs your other devices out,** as changing the password does; connected apps stay connected (PFI-213).
- **A password reset, a two-step sign-in reset, an operator's password change and disabling an account** also remove the account's push subscriptions (PFI-213).
- **A signed incoming-webhook request is accepted once,** whatever its delivery header says (PFI-213).
- **When someone else signs in in another tab,** a tab no longer keeps showing the earlier person's data (PFI-201).
- **The web server (Caddy) is built with OpenTelemetry 1.47.0,** which fixes GHSA-q7gw-24fr-5p69 and GO-2026-6975 (PFI-200). A scan of the other images against 0.7.0 found nothing new.

### Documentation

- What happens to the files of a deleted message (PFI-209); that math is not rendered and that images from other sites are shown as links (PFI-215); monitoring, log rotation and what to do when mail cannot be sent (PFI-217).

## 0.7.0

Projects, channels, Docs and Tickets can be deleted for good from a single Archive and trash screen (by hand, or by an opt-in clean-up), Docs have a trash of their own, canceled Milestones and unused Sprints can be deleted without losing Tickets, a person who cannot enter a Project is shown whom to ask, PDFs open in a viewer, search finds a Ticket by its number however it is typed, and the legacy `richtext` MCP input is refused as announced in 0.6.0 and 0.6.1.

### Upgrading from 0.6.1

- **Back up first** with `scripts/backup.sh --pause`, and keep the backup until you have checked the result. `db-setup` runs `admin-cli migrate`, which applies **one** migration, `0010_after_v0_6_1.sql`. It:
  - adds the setting of the Project and channel trash clean-up (a Workspace has no row until an owner or admin saves it, and no row means off) and the table of retired Project ticket prefixes, which a new Project never takes;
  - lets the permanent deletion of a Project write into the Project in the trash (the write guard of 0009 is told which Project is being deleted, inside that one transaction);
  - adds the deletion marker of Sprints (`deleted_at`), so a deleted Sprint keeps its history;
  - adds the trash columns of Doc pages (`trashed_by`, `trash_batch_id`, `purged_at`, `purged_by`) and lets the Versions of an erased page be deleted; pages deleted before the upgrade are put in one trash batch for each delete time and Workspace;
  - lets an automation rule be suspended with the new reason `TARGET_ARCHIVED` and record the channel that caused it.
- **Only from 0.6.1.** The upgrade was tested from v0.6.1 (the release candidate was installed from the v0.6.1 ZIP, seeded, upgraded and checked). Coming from an older release, upgrade to 0.6.1 first (its section below) and check it.
- **Going back is a restore, never a downgrade.** There is no down migration: restore the pre-upgrade backup (PostgreSQL **and** the file store) and start the 0.6.1 directory; what was written since is lost. The 0.6.1 images do not run on the upgraded database: their `db-setup` stops with "migration 10 was previously applied but is missing in the resolved migrations", so core-api is not started.
- **Nothing is deleted or switched on by the upgrade.** The clean-up of the Project and channel trash is **off** until a Workspace owner or admin turns it on (30 days when they do). Tickets keep their own setting, `PENFII_TRASH_RETENTION_DAYS`, unchanged. Docs in the trash are never removed automatically.
- **Settings:** no new setting is required.
- **MCP clients:** `{"format": "richtext", ...}` is now refused (see *Changed*). Send `markdown` or `plain`.
- **Object store and database images** are unchanged (`pgsty/silo:RELEASE.2026-12-16T00-00-00Z`, `postgres:17.12-bookworm`).
- The procedure is in [Self-hosting](docs/self-hosting.md#from-v061-to-v070).

### Supported platforms and known limitations

- The images are `linux/amd64` only, for Docker with Compose v2; other platforms are not tested and not supported.
- The web app is tested with Chromium, Firefox and WebKit (Playwright) on desktop and phone sizes. Safari on an iPhone or iPad (including the PDF viewer and the thread overlay), Korean input with a real input method, high-contrast mode and screen readers were not tested on devices for this release.
- See [Known limitations](docs/known-limitations.md) for the full list.

### Changed (API and MCP clients: read this)

- **`{"format": "richtext", ...}` MCP input is refused** in every text input (PFI-197). The call fails with `content_format_removed` and nothing is written; the tool schemas offer `markdown` and `plain` only. A client that still sends `richtext` should send the same text as `markdown` (`POST /v1/markdown/convert` turns an older draft's JSON into Markdown). Content already stored in the old form is still converted where it is read, and reads are unchanged.
- **Milestones and Sprints can be deleted.**
  - `GET /v1/milestones/{id}/delete-preview`, `DELETE /v1/milestones/{id}`, `GET /v1/sprints/{id}/delete-preview` and `DELETE /v1/sprints/{id}`, with `expectedVersion` and an optional `reassignTo`. MCP: `milestone_delete_preview`, `milestone_delete`, `sprint_delete_preview`, `sprint_delete`.
  - Only a **canceled** Milestone and a **planned or canceled** Sprint can be deleted, by a Project admin. Tickets are never deleted: they are unlinked (Milestone) or moved to the backlog (Sprint) unless `reassignTo` names another one. The audit log records `milestone.deleted` and `sprint.deleted` (PFI-190, PFI-191).
- **Permanent deletion and the trash clean-up of Projects and channels** (PFI-170, PFI-195).
  - `GET /v1/projects/{id}/purge-impact`, `POST /v1/projects/{id}/purge`, `GET /v1/channels/{id}/purge-impact`, `POST /v1/channels/{id}/purge`, `GET` and `PUT /v1/workspaces/{id}/trash-settings`. Deleting for good is **web-only**: it needs a recent sign-in and the generic command route and MCP refuse it.
  - `GET /v1/workspaces/{id}/space-archive`, `ticket-archive`, `ticket-trash` and `docs/trash` list what the person may restore or unarchive; Project and channel trash rows carry `purgeAt` and the reason a purge is refused.
- **Doc trash** (PFI-193): `GET /v1/docs/{id}/delete-preview`, `restore-places`, `POST /v1/docs/{id}/restore`, `GET /v1/docs/{id}/purge-preview`, `POST /v1/docs/{id}/purge`; `GET /v1/docs/{id}` of a page in the trash answers `200` with a `trash` block and `rights.edit: false`, and a write to it is `409 doc_in_trash`. MCP: `doc_trash_list`, `doc_restore_places`, `doc_restore`; `doc_delete` now moves a page to the trash.
- **`project_join_guide`** (MCP) and the Space list name up to three contactable Project admins, with display name and avatar only, to a member who cannot enter a Project; a Project the person may not see, or that is in a trash they may not restore from, is `404` / `not_found` as before (PFI-171).
- **Automation rules** stop with the new reason `TARGET_ARCHIVED` when a channel they write to is archived or in the trash; the rule list carries `suspendedTarget` (the channel's name only for a person who may read it). Restoring the channel does not reactivate the rule (PFI-178).
- **Search** finds a Ticket by its number in any usual spelling (`FDS-045`, `fds 045`, `FDS045`, an earlier number after a move), together with other words and filters; a number that matches comes first (PFI-187).
- The MCP catalog has 261 tools under the standard policy (281 with every kind allowed).

### Added

- **Archive and trash screen** (PFI-194). One screen, Settings › Workspace › Archive and trash (`/settings/space-trash`), with a *Trash* and an *Archived* tab for Projects, channels, Tickets and Docs: search, filter by kind and Project, sort, restore and unarchive (also several at once), the date a clean-up would remove an item (only where a clean-up applies), and the reason an item cannot be deleted yet. It works on a phone with an action sheet and with the keyboard.
- **Delete for good, and the opt-in clean-up** (PFI-170, PFI-195). A Project admin who is also a Workspace owner or admin deletes a Project in the trash (a channel's manager, a channel) after a recent sign-in, a list of what goes with it and a warning that it cannot be undone. Only what belongs to the item goes; shared Docs, Tickets moved to other Projects, attachments still in use and the audit log stay, and a Project's ticket prefix is never given to another Project. The clean-up is a Workspace setting (Settings › Automatic trash clean-up): off by default, 30 days when turned on, with a warning about what the next run would delete, a summary of the last run and a link to the audit log. A restore and a deletion that meet are decided by whoever commits first.
- **Doc trash** (PFI-193). Deleting a Doc page moves it, and the pages below it that the person manages, to the trash. Nothing is erased and nothing is removed automatically. People who could read it still open it there, read-only, with its history; a link to it reads **Document in the trash**; to everyone else it is a deleted page. A manager restores it (to where it was, or to a place they choose when that place is gone) or erases it for good in the web app, which asks for a recent sign-in.
- **Ticket archive and trash holds** (PFI-192). A Ticket with open children cannot be archived, and the screen says how many; a trashed Ticket says why it cannot be deleted for good while its Project is archived.
- **Delete Milestones and Sprints** (PFI-190, PFI-191): in the planning screen, with the number of Tickets affected, the choice between unlinking (backlog) and moving them, and a note that it cannot be undone. A link to a deleted one says so and leads back to the plan.
- **Whom to ask** (PFI-171): a person who sees a Project they do not take part in, in the guide and on the list card, sees up to three Project admins and can open a direct message with the question already written (it is never sent for them). When there is no admin, the Workspace admins are shown.
- **PDF viewer** (PFI-175): a PDF attachment in chat, a Ticket or a Doc opens in a viewer with paging, zoom, fit to width or page and download. It renders in the browser (no server conversion), loads only when opened, and a PDF that cannot be rendered can still be downloaded. This adds `pdfjs-dist` 6.5.438 (Apache-2.0).
- **Wrap the selection** (PFI-179): typing a quote, bracket or backtick with text selected wraps it (one Undo), in chat, threads, Docs, Tickets and comments.
- **Chat follow-ups** (PFI-177): a thread opens inside the channel between 641 and 960 px with one message box; the folded channel list keeps the current channel visible; labels hold at 200% text size; a message link highlights for 1.5 s; the sign-in page no longer says "your session expired" to a browser that never had one; quick jump results fit a phone.
- **A rule stopped by a closed channel says so** (PFI-178): the rule list, the rule page and the Inbox item give the reason and open the rule.

### Changed

- **Archived Projects look read-only** (PFI-178): templates, label groups, the estimate unit, the calendar and a Ticket's fields show as values with a *Read only* mark, and the comment box returns when the Project is unarchived.
- **A Project moved to the trash by another session** turns into the "in the trash" screen at once, without the burst of failed reads (PFI-178).
- **Copy and layout** of the archive screens in Korean (particles that fit the word) and English, the default-template badge, the recent-visits header and the sidebar of an archived Project (PFI-178).
- **Fewer repeated reads** when the app opens or a Project is restored, and the Docs tree starts reading with the side list (PFI-173, PFI-176). On a Workspace with 881 Projects and 439 channels the Board's last response came at 253 ms instead of 460 ms and the Ticket panel at 411 ms instead of 695 ms.
- **Dependencies:** Node 22.24.0 (the 22 line stays; CI, the images' build stage and the docs, with `@types/node` 22.20.8), jsdom 31.3, TanStack Query 5.108 and the other npm updates of PFI-183, `object_store` 0.14.3 (reqwest 0.13) and the other compatible crates in `Cargo.lock` (PFI-182, PFI-184, PFI-185).

### Fixed

- A restore from the trash no longer sometimes reads a Project's Docs tree before the restore is answered (PFI-173).
- Erasing a Doc page for good works on a database that was converted from an older release, and a page open in the trash no longer asks for what the server refuses (PFI-193).
- The phone planning screens show a notice, and the way back, for a Sprint link that is not the Project's (PFI-190, PFI-191).
- **Accessible names contain the visible text** (WCAG 2.5.3 Label in Name, now checked by axe-core 4.14): the watch chip reads "Watch: get ordinary updates for this item" ("관찰: …"), a watcher's remove button "Remove {name} from watchers", and the avatar initials and the Markdown toolbar glyphs are drawn, not text. A script or screen-reader setting that matched the old names needs the new ones (PFI-183).

### Security

- **Permanent deletion is web-only and needs a recent sign-in,** and the clean-up cannot be switched on by an upgrade, by a script or by an MCP client (PFI-170).
- **The three cargo-deny ignores** for `quick-xml` (RUSTSEC-2026-0194, -0195) and `humantime` (RUSTSEC-2026-0542) are removed: the crates are gone from the lock (PFI-182).
- **Dependabot** runs one ecosystem a day and does not propose a major Node or `@types/node` update; the client's notices file is checked against `package-lock.json` (PFI-186).

### Security notes

- A scan of the release candidate (Grype 0.122.1, database of 2026-12-20, the five images of the install `compose.yaml`, report-only policy `docker/scan-policy.toml`; evidence of the candidate run kept by the maintainers) found:
  - **object store and OpenSearch:** no Critical or High finding.
  - **web:** no Critical, and no High with a fix. The one High is the `go-jose` finding without a fix in Caddy's ACME and JOSE code, which the bundled Caddyfile does not use.
  - **core-api:** no finding with a fix. Two Criticals (CVE-2026-151128, CVE-2026-151129) are in Debian's `perl-base`, which every Debian base image contains and which has no fix yet; core-api does not run Perl. Its Highs are Debian trixie packages marked *won't fix* or not fixed.
  - **`postgres:17.12-bookworm`** (the official image, rebuilt since 0.6.1): no High that Debian has fixed is left (the libpam, zlib, `login` and `passwd` findings of 0.6.1 are gone). The Criticals and Highs that remain (glibc, libxml2, SQLite, the same two Perl advisories, libcryptsetup) are *won't fix* or not fixed by Debian. PostgreSQL has no published port and is reachable only on the internal network.
  - Compared with the images of 0.6.1 scanned with the same database, the images built here have no new finding. The policy would still block on the Criticals above; it is not enforced and no exception is approved.
- No known advisory affects the Rust or npm dependencies (`cargo deny`, `npm audit`).

### Development

- **Lifecycle design:** `docs/design/lifecycle.md` holds the state, permission and retention tables and the map of what verifies each row (PFI-189, PFI-196).
- **The Dependabot procedure,** why the notices stay manual and the Node line are in `docs/development.md` (PFI-186).
- **Tests that failed only sometimes** now control their order: the dialog test in `transition.test.tsx` waits for the dialog's own call, and the remote-trash browser test waits for the Project's feed (PFI-178).

## 0.6.1

Projects and channels can be archived and moved to the trash, Quick jump and a Recent visits page help you find your way back, ticket templates and label groups take the repetition out of ticket work, the workflow editor is one page, chat messages have an action bar and links of their own, and MCP clients can read Tickets as Resources and be told when they change.

### Upgrading from 0.6.0

- **Back up first** with `scripts/backup.sh --pause`, and keep the backup until you have checked the result. `db-setup` runs `admin-cli migrate`, which applies migration `0009_after_v0_6_0.sql`. It:
  - adds the archive and trash columns of Projects and channels, and their write guard;
  - turns the Doc home's "opened" list (`doc_views`) into the Recent visits store (`recent_visits`); existing rows are kept as Doc visits;
  - adds ticket templates, label groups and the per-person access version.
- **Only from 0.6.0.** The upgrade was tested from v0.6.0. Coming from an older release, upgrade to v0.6.0 first (its section below) and check it.
- **Going back is a restore, never a downgrade.** There is no down migration: restore the pre-upgrade backup (PostgreSQL **and** the file store) and start the 0.6.0 directory; what was written since is lost. The 0.6.0 images do not run on the upgraded database: their `db-setup` stops with "migration 9 was previously applied but is missing in the resolved migrations" and core-api is not started. A backup made after the upgrade restores only into 0.6.1.
- **If you ran the default branch between 0.6.0 and 0.6.1** and it applied a migration `0010_share_scope_one_query.sql`, nothing more is needed: `admin-cli migrate` records that 0009 and 0010 as the release's one 0009, applies nothing again and says so.
- **New object store image** `pgsty/silo:RELEASE.2026-12-16T00-00-00Z`. It uses the same volume, bucket and app account and is pulled on the first `up`. PostgreSQL stays `postgres:17.12-bookworm`.
- **Settings:** no new setting is required.
- **Reverse proxies:** the bundled web container no longer compresses `/mcp`. If you put your own proxy in front, do not buffer or compress `/mcp` either (see [Self-hosting](docs/self-hosting.md)).
- **MCP clients:** the server now advertises the `resources` capability in both protocol eras (see *Changed*).
- The procedure is in [Self-hosting](docs/self-hosting.md#from-v060-to-v061).

### Supported platforms and known limitations

- The images are `linux/amd64` only, for Docker with Compose v2; other platforms are not tested and not supported.
- The web app is tested with Chromium, Firefox and WebKit (Playwright) on desktop and phone sizes. Safari on an iPhone or iPad, Korean input with a real input method, high-contrast mode and screen readers were not tested on devices for this release.
- On a screen between 641 and 960 px wide (a tablet held upright, a narrow window), a thread opens under its channel with a message box of its own; on a phone it is a screen of its own.
- `{"format": "richtext", ...}` MCP input is still accepted with a warning until v0.7 and will then be refused.
- See [Known limitations](docs/known-limitations.md) for the full list, including what archived and trashed Projects and channels allow.

### Changed (API and MCP clients: read this)

- **The MCP server advertises `resources`** in both protocol eras. Clients that list resources at connect make one more call, which counts against the per-grant limit (PFI-132).
- **`GET /v1/me` returns `accessVersion`**, and the user socket's `user.ready` frame carries the same value. The web app reads its access-dependent lists again only when the value moved (PFI-137).
- **Archived Projects report themselves read-only.**
  - `canEdit` and `canManageWorkflow` of the Board, `canEdit` of `space.projects[]` and `canManage` of `GET /v1/projects/{id}/workflow` are `false` for an archived Project.
  - Ticket templates, label groups, `GET /v1/tickets/{id}/child-candidates` and workflow changes of an archived Project answer `409 project_archived`.
  - `GET /v1/channels/{id}/lifecycle` for a channel of a Project in the trash answers the Project's state to those who may restore the Project, and `404` to everyone else.
  - Writes into an archived or trashed place answer `409` with `project_archived`, `project_trashed`, `channel_read_only` (with `reason`: `project`, `team` or `channel`) or `channel_trashed` (PFI-156).
  - `PUT /v1/workspaces/{id}/favorites` for an archived place answers that refusal instead of `404`.
- **Search** leaves archived places out unless `includeArchived` is set, and every hit carries `archived` (PFI-156).
- **Automation rule lists** (`GET` rules and the MCP `automation_rule_list`) carry `recentProblems`, and both run lists accept `state=PROBLEMS` (PFI-128).
- **Messages** carry `lastReplyAt` (PFI-162).
- **Labels** carry `groupId`. A saved View's definition may hold `filter.labelSets` and `group: "LABEL_GROUP"` with `labelGroupId`; Views saved before keep their meaning (PFI-169).
- **`project.resync_required`** may carry `changeSeq`, so a Mirror placement no longer makes the next change read the whole Project (PFI-145).
- **NUL characters:** the two refusal codes are documented: `body_invalid_character` for Markdown fields, and `validation` / `invalid_arguments` for plain text (PFI-135).

### Added

- **Archive, trash and restore Projects and channels** (PFI-156).
  - From their settings, with a confirmation that says what changes, and an Undo.
  - An archived place is read-only but still readable and linkable. It shows a banner or bar, leaves the active lists, the switcher and the pickers, and gathers in an "Archived channels" group.
  - A trashed place is hidden from everyone who cannot restore it. A restore brings it back whole.
  - The trash is under Settings › Workspace › Project and channel trash.
  - Ticket templates, label groups and the workflow of an archived Project stay readable but cannot be changed; the workflow editor opens read-only and says why.
  - A link to a place in the trash, or to a channel of a Project in the trash, tells those who may restore it so, with a Restore button; everyone else still gets "not found". A message link into an archived channel opens it read-only, with the message marked.
  - Permanent deletion is not offered.
  - New MCP tools: `project_lifecycle`, `channel_lifecycle` and `space_trash_list`.
- **A Project you are not in names the Workspace admins to ask**, and can open a message to them with the question already typed; it is never sent for you (PFI-124, `GET /v1/projects/{id}/join-guide`).
- **Quick jump** (Ctrl/⌘K, a rail button, a phone Home shortcut) (PFI-148).
  - It lists commands for the open Ticket, quick actions (new Ticket, new Doc, settings, shortcuts), places and your latest visits.
  - It shows search errors with a retry.
- **Recent visits** (PFI-149).
  - Home › Recent visits lists the Tickets, Docs, conversations and Projects you opened; remove one or clear all.
  - Settings › Recent visits stops recording and keeps the history for 7, 30 or 90 days.
  - Trashed places leave the list and come back when restored; places in an archived Project are marked Archived. The list and Quick jump follow an archive, trash or restore at once.
- **Ticket templates** (PFI-150).
  - Project admins save templates and mark one as the default; the create form offers them.
  - A template fills only the fields you have not touched and says what it could not fill.
  - Quick jump lists *New Ticket from the template …* for each template of the Project you are in, the default first.
- **Label groups** (PFI-169).
  - Each group is choose-one or choose-several. The label picker has a section per group.
  - The filter combines any label of one group with all groups together, with *No value* per group.
  - A Table can group by a label group, and a Board by a choose-one group.
- **Add an existing task or subtask as a child** from an Epic or Task panel, with a confirmation when its parent or Sprint would change (PFI-168).
- **Chat message action bar and menu**: Reply, reactions and *Copy message link* (PFI-158, PFI-159).
  - A message link opens the conversation at the message, marked and focused. A deleted or unreachable message says so.
- **The thread panel** shows the place, the original message, the reply count and an empty state (PFI-160).
- **Settings › Display** (PFI-161, PFI-162):
  - choose Enter or Ctrl/⌘+Enter to send;
  - a compact chat density;
  - day separators and the time of the last reply in the message list.
- **Settings › Display › Layout › Restore defaults** resets side-list widths and folded sections, with Undo (PFI-155).
- **MCP Resources and subscriptions** (PFI-131, PFI-132, PFI-133).
  - `penfii://tickets/{id}`, `penfii://tickets/{id}/comments` and `penfii://projects/{id}/tickets` through `resources/list`, `resources/templates/list` and `resources/read`.
  - Clients on protocol 2026-07-28 can open `subscriptions/listen` and are told when a Ticket, its comments or a Project's Ticket list change. Access, and the grant itself, are checked again before every notice.
- **Audit entries** for workflow states, labels, pins, the work calendar, the estimate unit, Project and Team creation and Workspace settings (PFI-134), and for archive, trash and restore.
- **`scripts/qa-cleanup.mjs`** moves leftover `qa-*` / `e2e-*` Projects and channels of a test deployment to the trash through the API, after a person approves the list (PFI-157).

### Changed

- **The workflow editor is one page** with the tabs States, Transitions, and Mode and rules (PFI-126).
  - State changes save at once. Transitions, the mode and the rules stay a draft that you review before applying.
  - The Board's Workflow button shows a summary and opens the editor.
- **Project settings open for every participant**, with the cards each person may use (PFI-169).
- **Every sidebar section has the same header** (PFI-155):
  - a fold toggle that is remembered;
  - a "+" where you may add;
  - the unread total only while folded.
- **The rail and the sidebar keep their width at 200% text** and wrap long names inside (PFI-147).
- **The browser tab title starts with the Workspace name** (PFI-154).
- **The automation rule list** shows the failures and blocks of the last 7 days, with a link to the filtered run history (PFI-128).
- **An automation rule's description** takes 2,000 characters and several lines (PFI-140).
- **The slash menu** shows each entry's Markdown and shortcut (PFI-125).
- **Short inputs** count characters the way the server does and show a count instead of silently cutting pasted text (PFI-139).
- **Chart text** (workflow graph, report and Gantt axes, the Gantt drag hint) follows the browser text size, and charts scroll inside their box (PFI-146).
- **The document save state** moves to its own line when the tool bar is narrow (PFI-143).
- **After re-applying over someone else's save**, the overlapping parts are counted in a bar under the editor tools, with *Go to first* and *Next* (PFI-129).
- **Scheduled and due-date rules** pick their target Tickets faster when few or none match (PFI-136).
- **The web app's styles** come in one stylesheet with the first page (about 11 kB more, compressed), so a screen opened later no longer waits for a stylesheet of its own.

### Fixed

- **님 or 께 typed right after a chosen mention** joins it without the temporary space (PFI-127).
- **A click on a Ticket or Doc chip that is still loading** is kept, and opens when the chip is ready, unless you have moved to another page meanwhile (PFI-141).
- **A Ticket made from a Doc comment or selection** right after the page opens goes to the Doc's Project instead of asking which Project; an archived Project is never chosen.
- **The Ticket panel** no longer asks for its subscription, Later state and pins twice when it opens (PFI-144).
- **A Mirror placement** no longer makes the next change of the Project read the whole Project (PFI-145).
- **Project settings in Safari:** the cards no longer report broken boxes and every column starts at the same height.
- **A label's group picker** no longer squeezes the label's name to one letter per line.
- **Scrolling a chat or thread at a busy moment** loads the older messages and places the "↑ First unread" button from where the rows are now, not from where they were when the list first appeared (PFI-159, PFI-162).
- **Someone let out of a Project** no longer has the side list ask for that Project's Docs, and a Project they get back shows its Docs again even when the Workspace could not be read at that moment (PFI-137, PFI-156).
- **Someone removed from a Workspace while its page was opening** is told they cannot open it, instead of keeping a Workspace view from a read the server answered just before the removal (PFI-121, PFI-137).
- **Scrolling down through unread messages** shows each page of messages as it loads, instead of jumping to the end of the new page and skipping it.
- **A thread on a phone** is a screen of its own, with one message box, instead of a half-height panel under the channel and its message box (PFI-160).
- **A thread root shows the time of its last reply** next to the reply count (PFI-162).
- **The Doc editor's tool bar and its notices** (such as "overlaps marked" after a conflict) stay at the top of a Doc opened from a Project's Docs, as they do from Docs.
- **A Ticket of an archived Project** says that the Project is archived, not that you lack edit rights, and offers no comment box (PFI-156).
- **The "Show original in the channel" link in a thread** has enough contrast on its light background (5.1:1 instead of 4.46:1).
- **A popover whose content grows after it opens** (the author card, filters) is fitted again in the next frame, so WebKit no longer reports a ResizeObserver loop error.
- **A database connection left inside a transaction** by a request that was cancelled just as it began one (its client went away, or the server was stopping) is closed instead of being lent to the next request, whose writes could otherwise stay uncommitted, unseen by everyone else, and be lost (PFI-136).

### Security

- **The object store image** moves to `pgsty/silo:RELEASE.2026-12-16T00-00-00Z`, which has no High or Critical finding (PFI-164).
- **The web image builds Caddy 2.11.9** with Go 1.27.5, `golang.org/x/net` 0.64.0 and `klauspost/compress` 1.20.2. This removes the findings of the Go standard library and of those modules (PFI-164).
- The findings that remain in the images, and the review of image signing, are in [Development](docs/development.md). In short: `postgres:17.12-bookworm` still carries Debian packages without a fix (Critical, *won't fix*) and three Highs that Debian has fixed but the official image does not carry yet (libpam, zlib, login and passwd); the web image keeps one `go-jose` High.
- **An MCP subscription stream** no longer sends a notice after its grant was revoked, its token expired or the account was disabled; it ends instead (PFI-132).

### Security notes

- A pre-release scan of images built from this source (Grype 0.122.1, database of 2026-12-17, one database for all five images of the install `compose.yaml`; report-only policy `docker/scan-policy.toml`) found:
  - **web, object store, OpenSearch:** no Critical, and no High with a fix. The web image keeps the `go-jose` High without a fix (in Caddy's ACME and JOSE code, which the bundled Caddyfile does not use). Compared with 0.6.0, the fixable Highs of the web image (`golang.org/x/net`, `klauspost/compress`) and of the object store (glibc) are gone.
  - **core-api:** no finding with a fix. Two Criticals published after 0.6.0 (CVE-2026-151128, CVE-2026-151129) are in Debian's `perl-base`, which is part of every Debian base image and has no fix yet; core-api does not run Perl. Its Highs are Debian trixie packages marked *won't fix* or not fixed.
  - **`postgres:17.12-bookworm`** (the official image, unchanged since 0.6.0): Debian packages without a fix (Critical: glibc, libxml2, SQLite and the same two Perl advisories) and three Highs that Debian has fixed but the official image does not carry yet (libpam CVE-2025-6020, zlib CVE-2026-85091, `login`/`passwd` CVE-2026-150246). PostgreSQL has no published port and is reachable only on the internal `data` network of the Compose file.
- The Release carries the raw reports and the policy's judgement of the published images, scanned again with the database of the day they are published. No known advisory affects the Rust or npm dependencies (`cargo deny`, `npm audit`).

### Development

- **Fixed network ranges** for the release smoke test and the restore rehearsal: the five Docker networks they create use small pinned ranges instead of a /16 each. The settings are `SMOKE_DATA_SUBNET`, `REHEARSAL_DATA_SUBNET` and `REHEARSAL_EDGE_SUBNET`; leaving them unset keeps the old behaviour (PFI-138).
- **Release rehearsal diagnostics:** when the rehearsal finds that a source container changed, it prints which container, its state, its last log lines and the Docker events (PFI-163).
- **The release workflow** names the tag again when it updates an existing draft, and fails when the draft is not linked to its tag.
- **E2E isolation:** the E2E audit items A6, A10, A11, B3 and B11 make the data they change instead of using the shared accounts (PFI-142).
- **Two tests that failed only sometimes** now control their order instead of relying on timing:
  - the bulk permission change test;
  - `transition.test.tsx`.

## 0.6.0

Markdown release: everything people write (Ticket descriptions and comments, chat messages, Doc pages, versions, templates, Doc comments, drafts and short text fields) is stored and exchanged as Markdown instead of rich-text JSON, live co-editing of Doc pages is removed, and the upgrade converts the stored text once. It also adds Workflow transitions and rules, Tickets from Doc lines and comments, more Automation actions and templates, dragged Mirror cards, and a rehearsed upgrade and restore at scale. **The HTTP API and MCP text fields change in ways that break existing clients, and the upgrade cannot be undone except by restoring a backup:** read *Upgrading from 0.5.4* and *Changed* before you upgrade.

### Upgrading from 0.5.4

- **Only from 0.5.4.** The upgrade, its conversion and both restores were rehearsed from v0.5.4. Coming from an older release, upgrade to v0.5.4 first (its section below) and check it, then upgrade to v0.6.0.
- **Back up first, with `scripts/backup.sh --pause`, and keep the backup until you have checked the result.** `db-setup` runs `admin-cli migrate`: it applies migration `0008_after_v0_5_4.sql`, converts every stored body to Markdown in batches (safe to repeat; a run that stopped resumes) and, only after a complete conversion in the same run, drops the old JSON body columns and the co-editing tables. It prints per-table counts and what Markdown could not keep (colours, underline, alignment, cell merging and the like). When anything is left unconverted it drops nothing, exits non-zero and core-api refuses to start; fix the cause and run `db-setup` again.
- **Before you stop 0.5.4**, run its `admin-cli docs-collab-status` and let pages with a `lag` save (people leave their pages); the conversion refuses to run while a page holds unsaved co-editing changes.
- **Going back is a restore, never a downgrade.** There is no down migration. After `migrate` completed, restore the pre-upgrade backup (PostgreSQL **and** the file store) and start the 0.5.4 directory; what was written since is lost. Do not start the 0.5.4 images on the upgraded database: they start and report ready, but every Doc and Ticket read answers `500`. A backup made after the upgrade restores into 0.6.0.
- **Search is rebuilt once in the background** (mapping version 3); the old index answers until the new one is promoted (`admin-cli search-status`).
- **Settings:** `PENFII_DOC_COLLAB_*` and `PENFII_DOC_MATERIALIZE_*` are no longer read. No new setting is required. The PostgreSQL and object-store images are the same as in 0.5.4.
- **Clients:** update HTTP API clients, MCP connectors, webhook senders that post Markdown and Automation rules as described under *Changed* before or right after the upgrade; MCP clients should refresh their cached tool list (the catalog fingerprint changes).
- The procedure, the measured times at scale and the stop conditions are in [Self-hosting](docs/self-hosting.md#from-v054-to-v060).

### Supported platforms and known limitations

- The images are `linux/amd64` only, for Docker with Compose v2; other platforms are not tested and not supported.
- The web app no longer edits Docs together live; an open page refreshes when someone else saves.
- `{"format": "richtext", ...}` MCP input is accepted with a warning until v0.7 and will then be refused.
- Projects and channels cannot be archived or deleted yet (the data model has the fields, nothing sets them).
- See [Known limitations](docs/known-limitations.md) for the full list.

### Changed (API and MCP clients: read this)

- **A refused State change has a new error code: `forbidden` is now `transition_not_allowed`** (PFI-063/064). It is returned, still with HTTP 403 and the same message, when the Ticket's current State has registered transitions and none of them leads to the State asked for (or, in Controlled mode, when no transition does). Clients that matched `code == "forbidden"` to mean "this move is not allowed" must also match `transition_not_allowed`; `forbidden` itself still means a missing permission. The body now also carries `fromStatusId`, `toStatusId` and `mode`. Bulk changes report the same code per Ticket.
- **More structured refusals of a State change** (`POST /v1/tickets/{id}/commands/change-status`, `.../move`, the MCP tools `ticket_change_status` and `ticket_move`, and the same State change inside a bulk change). Each carries a `code`, and its details are fields of the body next to `code` and `message`:
  - `403 transition_forbidden` — the person may not run the chosen transition (`transitionId`, `name`).
  - `409 transition_selection_required` — several transitions lead to the State; send one as `transitionId` (`candidates: [{id, name}]`).
  - `422 transition_selection_invalid` — the `transitionId` is not a path from the current State to the target (`candidates`).
  - `422 transition_input_required` — the transition needs input (`missing: [{field, rule}]`, `reasonRequired`, `commentRequired`); send `inputs` (a map of `assignee`, `priority`, `dueOn`, `labels`, `description`, `type`), `reason` and `comment`. `description` is a Markdown string.
  - `422 transition_validation_failed` — the Ticket does not meet the transition's conditions (`failures: [{ruleIndex, kind, field, op, expected}]`).
  - `409 workflow_version_conflict` — also for the Workflow editor's apply; it carries `currentVersion` and `current` (the latest definition).
  The system rules are unchanged and keep their codes (`unfinished_subtasks`, `parent_archived`, `dependency_blocked`). A refusal writes nothing: no State, no input, no comment, no event.
- **What to do:** a client that only sends `statusId` keeps working while no transition is registered for the State (a free move). Once a project defines transitions, handle the codes above: on `transition_selection_required` or `transition_input_required` ask the person (or fill the values) and send the request again with `transitionId`, `inputs`, `reason` and `comment`. `ticket_transition_options` (MCP) and `GET /v1/tickets/{id}/transitions?toStatusId=` show the paths and what each asks for before changing anything. A bulk change never asks: a Ticket whose transition needs input or a choice is refused with the code above and the others are changed.

- **Everything people write is now Markdown** (PFI-096 to PFI-103). Ticket descriptions and comments, chat messages (channels, DMs, threads, edits and their history), Doc pages, versions, templates and Doc comments, and drafts are stored as a Markdown string and read as one, instead of rich-text JSON. The text is stored exactly as sent; the only rewrite is that a well-formed `penfii:` link gets its neutral label and a lower-case id. People, Tickets, Docs and files are written as `[@](penfii:user/<id>)`, `[#](penfii:ticket/<id>)`, `[doc](penfii:doc/<id>)` and `[name](penfii:file/<id>)`. A reference the reader may not see is shown as `[restricted](penfii:restricted/<token>)` and survives an edit when the revision it came from is sent. See [Markdown in the API](docs/api.md#markdown) and [Write with Markdown](docs/user-guide/markdown.md).
  - **Back up before you upgrade; there is no way back except the backup.** The upgrade converts every stored body in `admin-cli migrate` (batched, safe to repeat, reports what Markdown cannot express such as colours and alignment), and the service refuses to start while any body is unconverted. New text is written only as Markdown, which v0.5.4 cannot read. Take `scripts/backup.sh --pause` first and read [From v0.5.4 to v0.6.0](docs/self-hosting.md#from-v054-to-v060). `admin-cli convert-markdown` runs the conversion alone. Search indexes are rebuilt once in the background (mapping version 3).
  - **HTTP API (breaking).** The fields are `descriptionMd`, `bodyMd` and `contentMd`; a request with the old `description`, `body` or `content` is refused with `400 content_field_renamed` and a hint. New refusals of a text: `422 body_too_large`, `body_empty`, `body_invalid_character`, `reference_invalid`, `reference_forbidden`, `file_unusable` and `restricted_token_invalid`; a file link must be attached to the object or listed in the request's `fileIds` (it is no longer dropped silently). New `POST /v1/markdown/convert` (an old local draft to Markdown) and `FILE` items in `POST /v1/workspaces/{id}/references/resolve`.
  - **MCP (breaking for callers that sent a bare string).** Tool names are unchanged. Every text input is `{"format": "markdown" | "plain", "value": "..."}`; a bare string is refused with `content_format_required` (it used to mean plain text) and `{"format": "richtext", ...}` is accepted with a `richtext_deprecated` warning **until v0.7**. Reads return Markdown in `description`, `body` and `content` with `format: "markdown"` and `contentVersion: 2`. The new `doc_text_edit` changes a page by literal find-and-replace or byte ranges against `expectedRevision` (atomic, up to 50 edits); `doc_blocks_edit` returns `tool_replaced`, and `doc_get` with `representation` `richtext` or `block` returns `representation_removed`. See [MCP tools](docs/mcp-tools.md#reading-and-saving-a-doc-with-less-text).
  - **Incoming webhooks.** A post without `format` is stored literally (escaped), so it cannot format, mention or link; `format: "markdown"` is stored as sent and a post that names a Ticket, Doc, record or file is refused with `422`. A webhook post never notifies anybody. Delivery-key retries work as before, and a receipt is now kept for 7 days and then removed by the hourly sweep; a retry after that is a new message (M30).
  - **Automation.** The text of a message or comment action is literal unless the action's params say `"format": "markdown"`; variables filled into the text are escaped.

- **Short text fields are Markdown** (PFI-106): a Sprint's goal, a Milestone's, a Team's and a channel's description, and the reason of a status change. The HTTP field names are unchanged and now hold Markdown, written through the same contract as other text (`body_invalid_character`, `reference_invalid`; limits 500, 500, 2000, 2000 and 500 characters, markup counted); a line break is allowed in a channel description. MCP: these inputs take `{"format": "markdown"|"plain", "value": ...}`; a bare string is plain text and is escaped, so it shows as typed. **Upgrade:** `admin-cli migrate` rewrites the text already stored as its escaped form, once (resumable, recorded in the new table `penfii.data_steps` of migration `0008_after_v0_5_4.sql`), so old text keeps showing as typed; text written afterwards is never changed. A client that sends plain text to the HTTP routes must now escape Markdown characters.

### Added

- **A rehearsed upgrade and restore at scale** (PFI-111): `scripts/upgrade/scale.py` upgrades a fixed-seed synthetic v0.5.4 system (up to 20,000 Doc pages, 100,000 messages, 300,000 webhook receipts) and compares every pre-existing column row by row, files by SHA-256, a failed and a killed conversion, a second `migrate`, the 7-day receipt sweep, the mixed-Project Doc tree repair and restores of the pre-upgrade and a v0.6 backup. [Self-hosting](docs/self-hosting.md#checks-before-during-and-after-the-upgrade-of-a-large-installation) has the measured times, the checklist, the stop conditions and the note that a restored large database needs `ANALYZE` before Ticket reads are fast.
- **A Ticket from a Doc line, selection or comment** (PFI-105). `GET /v1/docs/{id}/ticket-source?projectId=&commentId=` answers `{safe}`: true only when every person who may read the Project may also read the Doc (a Doc, comment or Project the caller cannot read is a plain 404). `POST /v1/projects/{id}/tickets` accepts `derivedFrom: {docId, commentId?}` and runs the same rule again inside the create: a source the caller cannot read is a validation refusal that says nothing about it, a wider Project is `422 audience_wider`; no Ticket is made in either case. Nothing is written into the Doc or the comment. In the web app a Doc comment's Edit and Delete moved into its **More actions** menu next to the new **Create ticket**.
- **`canEdit` on each Project of the Workspace space** (`GET /v1/workspaces/{id}/space`). True when the person may create and edit Tickets in the Project (Project editor or admin); a Viewer takes part (`participating`) but has `canEdit: false`. The Project picker for a Ticket made from a message lists Viewer Projects as “(view only)” and does not accept them, instead of refusing after the choice.
- **Workflow editor and transition rules** (PFI-063, PFI-064). A project has a transition mode (`FLEXIBLE`: a State with transitions of its own is limited to them, others move freely, as before; `CONTROLLED`: only listed transitions) and named transitions with an optional From (any State), To, ticket-type and kind filters and rules: who may run it (role, named people, assignee, creator, requester), what it asks for (fields, a reason, a comment) and what must hold (field conditions, history in a State, finished children, no open blockers). The system rules for open Subtasks, an archived parent and open blockers cannot be turned off. Admins edit a private draft in the new full-screen editor (Work → Workflow → *Edit transitions and rules*, or Project settings), validate it (errors, warnings and the effect on tickets) and apply it; a stale version is refused with the latest definition. API: `GET /v1/projects/{id}/workflow` now also returns `mode`, `transitions`, `canManage` and the caller's `draft`; `PUT|DELETE .../workflow/draft`, `POST .../workflow/validate`, `POST .../workflow/apply`. MCP: `workflow_apply` (with `validateOnly`) and `ticket_transition_options`; `project_workflow` returns the mode and transitions. A definition read with GET can be sent back as it is (`position` is accepted and ignored). Part of migration `0008_after_v0_5_4.sql`; existing projects keep their effective behaviour.
- **Files in a Ticket comment edit** (PFI-101). The edit box attaches, pastes and drops files like the comment box, and Save waits for the uploads. API: `PATCH /v1/tickets/{id}/comments/{commentId}` takes optional `fileIds` (the editor's own uploads not attached elsewhere; the comment's files stay); MCP: `ticket_comment_edit` takes `fileIds`. A file attached elsewhere is `409 file_attached`, a link to a file the comment may not use is `422 file_unusable`, and a refused edit binds nothing.
- **A copy's state** (PFI-056, M27). The Copy dialog has a Status select for the target project's workflow (its initial state by default). The copy reaches the chosen state by a normal transition, so the workflow's rules apply and a refusal refuses the whole copy. API: `POST /v1/tickets/{id}/commands/copy` takes optional `statusId`; MCP: `ticket_copy` takes `statusId`.
- **Tickets in Automation actions are found by search** (PFI-069 #9): the parent of Set parent and the other ticket of the relation and dependency actions are picked by key or title (the chosen ticket is shown by key and title), or a trigger variable is used instead; an id is never typed.
- **An Automation can set a ticket's description** (PFI-069 #1): `update_fields` takes `description`, written in the action's `format` (plain or Markdown, variables escaped in Markdown, no person mentions) and replacing the whole text; empty or `null` clears it. The Rule Builder has a Set the description choice on the field update.
- **A rule's time zone starts from yours** (PFI-067 #8): for a schedule or due-date rule the Settings step suggests your account's time zone first, then the project calendar's, then this browser's, each one click away.
- **A rule's owner is someone who may manage it** (PFI-066 #9): the owner of a project rule is a workspace owner or admin or that project's admin, and of a rule over several projects a workspace owner or admin; creating a rule or handing it over to anyone else is refused. The New rule dialog finds the owner among those people only (`GET /v1/workspaces/{id}/automation/owner-candidates`).
- **Four more Automation templates** (PFI-072, M28): a recurring task (every Monday at 09:00), a sprint start notice in a channel, a move to another project at a status, and a Mirror on a QA board at a status (its first column). Each makes an inactive draft like the others; the two cross-project ones make a workspace rule over both projects, so only a Workspace admin is offered them. API: a template input can be of kind `PROJECT`.
- **Mirror cards are dragged, and the List shows them** (PFI-058). On the target Board an editor drags a Mirror card to another column or up and down among the Mirror cards of its column (also Alt+arrow keys); it is a placement of that card only, sent through the existing `PATCH /v1/tickets/{id}/mirrors/{mirrorId}` (no API change), so the source's status and the Ticket's other Mirrors never change. The project's List has a **Mirrors on this board** section with each Mirror's badge, source project, source status and column, apart from the project's own rows and counts and only for someone who reads the source.
- **A transition dialog** asks for the path, values, reason or comment a State change needs, on a Board drop, in a list, in a Ticket's panel and on a phone; nothing is changed until it is answered.
- **Automation run history masks what the viewer may not read** (PFI-071). A rule manager who may not read a run's target ticket (for example a ticket from a private channel they are not in) gets the run without its ticket id and key and with `targetHidden: true`; a step that names such a ticket or channel has `paramsResolved: null`, an empty `resultRefs` and `masked: true`, and keeps its kind, state and error code. A step whose text is built from the rule's search (`{{search.*}}`) keeps the tickets the search matched (`automation_run_steps.source_ticket_ids`, migration `0008_after_v0_5_4.sql`) and is masked unless the viewer may read all of them, since the list names tickets by key and title without their ids. A target in the trash or purged is judged by its Project and channel as where it was: its readers still see its key and steps, with `targetTrashed: true`, and the list and the detail say the same. A preview against a ticket the viewer may not read already said only that it is not readable. The History tab and the Run log show such a run's target as **Private target** instead of "no ticket", mark each masked step **Private target**, and count them ("Private targets: N").

### Removed (PFI-103, server)

- **Live co-editing (Yjs)** is gone: the `/v1/docs/{id}/collab` WebSocket, the `docs-collab-status` and `doc-collab-reset` commands of `admin-cli`, the `PENFII_DOC_COLLAB_*` and `PENFII_DOC_MATERIALIZE_*` settings (ignored if still set) and `liveEditing` in `GET /v1/docs/{id}`. Open pages still refresh through `doc.changed`.
- **The old JSON body storage** (Doc blocks, rich text) is gone: `admin-cli migrate` converts every body to Markdown and, only after a complete conversion, drops the old columns and the co-editing tables. **Back up before upgrading**; only the backup restores v0.5.4 data. Before upgrading, run v0.5.4's `docs-collab-status` and save pages that show a lag (see [Upgrading](docs/self-hosting.md#from-v054-to-v060)).

### Fixed

- **The upgrade from v0.5.4 converts every comment v0.5.4 could store** (PFI-151). A deleted Ticket comment (kept with an empty body) and a comment stored as a Doc block document stopped `admin-cli migrate`; both are converted. A bold, italic or struck phrase with inline code in it keeps its emphasis, a run that Markdown cannot emphasise no longer takes the emphasis of the whole text with it (`emphasis-dropped` now counts runs), and an unknown node without text stays readable with its attributes, as v0.5.4 showed it.

- **The Docs tree draws a Project's heading above its pages and a page above its sub-pages** (PFI-153). A long Project name was squeezed into a column a few letters wide beside its own list.

- **API description (`openapi.json`) matches two routes it did not describe correctly.** `PUT /v1/drafts` no longer lists an `Idempotency-Key` header (the route never read one and the web app never sent one; a save is idempotent by `generation` and `expectedVersion`), and `PATCH /v1/me/profile` now declares its body (`displayName` required; `jobTitle`, `timeZone`, `statusEmoji`, `statusText`, `statusClearAt` optional, a field left out is cleared). No behaviour changed; generated client types follow.

- **Sign-ins that arrive together could answer `500 internal`** (`POST /v1/session/login`, also the other checks that use the same attempt counters: re-authentication, second-factor codes, e-mail change, reset requests). The attempt counter row was made and then locked in two statements; a sign-in that had just succeeded cleared (deleted) the account's counters in between, and the second statement found no row. Seen with several concurrent sign-ins of one account (about 1 in 75 at 5 at once). The row is now made or locked in one statement, so such a sign-in is counted and goes on. A burst larger than a counter allows is still answered `429 rate_limited` (5 sign-ins in flight per account and address, 30 per address), never `500`.
- **`docker compose up` could stop at `db-setup` with "Connection refused" on a fresh install** (PFI-121). The PostgreSQL health check asked over the Unix socket, which the image's temporary init server also answers before the real server listens on TCP, so `db-setup` was released too early on a slow first start. The check now asks over TCP (`pg_isready -h 127.0.0.1`), in `docker/compose.yaml` and `docker/install/compose.yaml`. An installation that already runs is unaffected; `docker/scripts/test-postgres-health.sh` holds the init phase open and checks it (run by the CI docker job).
- **A rule's change shows on open pages** (PFI-073). What an automation step changed (State, fields, assignee, comment, new or copied Tickets, Sprint, dependencies, mirrors, a move, a channel message) reached the change feed but was never announced to open pages, so a Board, the Plan and the Project page showed the old State until they were reloaded. Every step now announces its change as the same change through the web app, the API or MCP does. The Project page's state counts also follow the live feed now.

- **The Doc home on a large Workspace** (PFI-080, PFI-081). The activity feed read every Doc event of the last 90 days for each page of it (its index of migration 0008 was never used), and a feed narrowed to a Project or a kind read up to six batches and could end the list (`nextCursor: null`) with older rows still to come; "Continue working" read every Doc event to find the person's edits. Measured with 2 million events: the feed 180 ms → 3 ms, one Project or kind 1.1 s → 5-20 ms, "Continue working" 150-200 ms → 16-18 ms (`docs/design/doc-home.md`, "Measured"). A page that stops early because the reader may not see the rows read so far is now a short page with a `nextCursor`. Migration `0011_doc_home_event_indexes.sql` adds three partial indexes on `domain_events` (about one second per 2 million events at the upgrade).
- **A Ticket read on a database that was just restored from a dump no longer runs into the statement timeout** (PFI-111). A dump carries no planner statistics, and the query that counts a Ticket's blockers (every Ticket read, board and list) was then planned as a nested loop over two full scans of `tickets`: 30 seconds and `500` at 20,000 Tickets until autovacuum or `ANALYZE` had run. The query now finds the dependency edges by their indexes first and fetches the Tickets at their ends by primary key, so its work is bounded by the Ticket's own dependencies whatever the estimates are. The answers are unchanged (same HTTP and MCP results). `scripts/restore-rehearsal.sh restore` now also runs `ANALYZE` on the restored database; run it yourself after loading a dump by hand ([Restore](docs/self-hosting.md#database-checks-and-restoring-by-hand)).

### Security

- `lettre` 0.11.26 (outgoing e-mail) fixes RUSTSEC-2026-0665 to 0669 in 0.11.24: path traversal in `FileTransport::read`, quadratic line-ending conversion, predictable MIME boundaries on wasm32, CR/LF in custom header names, and line breaks in SMTP command arguments. Penfii sends mail over SMTP with built headers and does not use `FileTransport` or wasm32; the update closes the advisories regardless. Yanked `serde` 1.0.229 and `ecdsa` 0.17.0 move to 1.0.230 and 0.17.1.

### Security notes

- A pre-release scan of images built from this source (Grype 0.122.1, database of 2026-12-15, one database for all five images of the install `compose.yaml`) found no known vulnerability in the OpenSearch image and none with a fix in core-api (its Highs are Debian trixie packages marked *won't fix*). The report-only policy (`docker/scan-policy.toml`) would block findings outside Penfii's code: in `postgres:17.12-bookworm`, Debian packages without a fix (Critical: glibc, libxml2, sqlite) and Highs fixed in Debian but not yet in the official image (pam, glibc, util-linux, zlib); in `pgsty/silo:RELEASE.2026-12-07T07-00-00Z`, a glibc High fixed in EL9; in the web image, two Go modules that Caddy bundles (`golang.org/x/net`, `klauspost/compress`). PostgreSQL and the object store use the same images as in 0.5.4; their new findings come from advisories published since, and both are reachable only on the internal `data` network of the Compose file. The Release carries the raw reports and the policy's judgement of the published images.

## 0.5.4

Follow-up release: a new Ticket's description is written in the Docs editor with the same `/` menu as an existing one, the Notifications settings say why push cannot be used on a device, uploads are finished without a copy under a database lock and get a write time that grows with the file, the release ZIP ships a backup that tells a consistent copy from a best-effort one and a restore rehearsal, PostgreSQL and the object store move to newer images, and every image a release deploys is scanned. No database migration, no new setting, and no search rebuild.

### Upgrading from 0.5.3 (or older)

- Back up first, then check out `v0.5.4` and run `docker compose up -d --build` with the same `docker/.env`, or unpack the v0.5.4 release ZIP and follow its *Upgrade* steps (`docker compose pull` fetches the new images). See [Self-hosting](docs/self-hosting.md#from-v053-to-v054). Coming from 0.5.2 or older, follow the 0.5.3 section below as well.
- **New images of PostgreSQL and the object store.** The Compose files move PostgreSQL from `postgres:17.11-bookworm` to `postgres:17.12-bookworm` (the same major version: the data directory is used as it is, and Debian bookworm keeps the same glibc collation version, so no index is rebuilt) and the object store from `pgsty/silo:RELEASE.2026-09-16T00-00-00Z` to `pgsty/silo:RELEASE.2026-12-07T07-00-00Z` (the same volume, bucket and app account). Both are pulled on the first `up`.
- **Nothing else has to change.** There is no migration and no new setting; search indexes are kept.
- **Going back to 0.5.3** starts on the same database and volumes, because nothing was migrated: bring this directory down and start the 0.5.3 one. PostgreSQL 17.11 reads a 17.12 data directory, and the September SILO release read objects written by the December one in a check. Restoring the pre-upgrade backup remains the fallback.
- **Backups:** use the new `scripts/backup.sh --pause` before an upgrade and for scheduled backups (see Added below). A backup made by the older `restore-rehearsal.sh backup` can still be rehearsed; [Self-hosting](docs/self-hosting.md#restore-rehearsal) says how.

### Added

- **Backup and restore rehearsal in the release ZIP.** `scripts/backup.sh`, `scripts/restore-rehearsal.sh` and `scripts/restore-check.sh` (the copy of the release tag) are in the ZIP. `backup.sh --pause` makes a **consistent** backup: core-api and its workers stop, PostgreSQL is dumped from one snapshot together with the list of objects it refers to, every referenced object (files and avatars) is read through S3 and its SHA-256 recorded, and MinIO is stopped while its volume is archived; it writes `SHA256SUMS` and exits 0. It refuses to pause with more than one core-api container or another session that can write file metadata. `backup.sh --online` keeps everything running and makes a **best-effort** backup: it writes `BEST-EFFORT.sha256` and exits 2, and records `archive_changed_while_reading yes` when tar saw a file change. Any failure exits 1 and leaves no completion marker. The rehearsal restores into a separate Compose project with mail, push and MCP off, checks the objects against the saved hashes before core-api starts, and says `BEST-EFFORT` for an online backup. See [Self-hosting](docs/self-hosting.md#backup).
- **Container scans of every deployed image.** A release scans core-api, web, OpenSearch, PostgreSQL and the object store as the ZIP's `compose.yaml` names them, with one vulnerability database, and fails when a scan cannot be completed or trusted. Findings are judged by `docker/scan-policy.toml` (Critical, or High with a fix, would block; High without a fix is for review; exceptions need a reason, an approver and an expiry); the policy is **report-only** for now (`enforce = false`). The raw reports, a manifest and the policy judgement are release assets, and `rescan.yml` scans the latest release again every week. See [Development](docs/development.md#releases).

### Changed

- **A new Ticket's description uses the Docs editor** (PFI-036). The Create form had a plain text box: `/` opened nothing and the text was sent as plain paragraphs. It now has the same editor as a Ticket's description, with the `/` menu, headings, lists, checklists and `@` references, and keeps its draft in that form; a draft kept by an older version opens as one paragraph per line. Ctrl+Enter creates once; Esc closes an open menu and leaves the form open, as before. Files are added as attachments, as before.
- **The push card always says where a device stands** (PFI-038). Settings → My settings → Notifications shows the push card even when the server has no VAPID key, and says which case applies: checking, the key could not be read (with *Try again*), push not set up on this server (with `PENFII_VAPID_PRIVATE_KEY`, `PENFII_VAPID_SUBJECT` and HTTPS as what an operator sets), a browser without push, an iPhone or iPad that needs the Home Screen app, permission blocked, off or on. A device list that could not be read is an error instead of a confident "off".
- **Uploads.** The bytes of each upload attempt stay under the attempt's own key, and finishing the upload publishes that key with the file's state and type, without copying the object while a database lock is held. An attempt gets 2 minutes plus one second per 64 KiB to write to object storage (it was a fixed 2 minutes, with a 30-second limit per storage request), and its cleanup is scheduled 15 minutes after that time. See [Configuration](docs/configuration.md#files).
- **Smaller and fresher images.** The web image upgrades every Alpine package of its release (BusyBox, zstd and apk-tools included), the OpenSearch image takes the Amazon Linux 2023 security updates of its installed packages, and the core-api image no longer contains apt and mount. Release builds take the same security refresh as CI and record the digests of their base images.

### Fixed

- **Enter in a new Ticket's description no longer creates the Ticket** (PFI-036). In the Create form, Enter in the reference picker's search box, and Enter in the link box, also submitted the form: the Ticket was created without the reference, or with nothing picked. Both now act only in their own box.
- **Ctrl+Enter saves an edited Ticket description.** In a Ticket's panel, Ctrl+Enter in the description did nothing since 0.2.0: the editor marks every Enter it has no command for as handled, and the shortcut gave way to a handled key. It is now taken before the editor sees it, so it saves the description there and creates the Ticket from the Create form's new editor (PFI-036).
- **A push card with an earlier answer** kept the device's switch when a background refresh failed, instead of replacing it with an error.
- **A reopened new Ticket** no longer says a draft was restored after a character was typed and deleted.
- **Dependencies:** `serde_json` 1.0.157 for RUSTSEC-2026-0649.

### Security notes

- The scan of the release images (one vulnerability database for all five) leaves findings that the report-only policy would block: in `postgres:17.12-bookworm`, Debian packages without a fix (Critical, marked *won't fix* by Debian) and pam and zlib Highs fixed in Debian but not yet in the official image, and in the web image two Go modules that Caddy 2.11.9 bundles. They are listed in the release's policy asset. No exception is approved, and the policy is not enforced.

### Development

- `docker/release/smoke.sh` rehearses a pause and an online backup and restore; `docker/release/test-rehearsal.sh` and `docker/scripts/test_scan_report.py` run in CI; the smoke install restarts with `stop` and `up` instead of `compose restart`, which started the one-shot `db-setup` against a PostgreSQL that was still shutting down and logged one harmless error.
- Integration tests and the MCP bench run on PostgreSQL 17.12-bookworm.

## 0.5.3

Follow-up release: MCP gains large-file transfer links, block edits of Docs, Markdown tables and pictures, retry-safe creation, a catalog fingerprint and request ids for diagnosing a failed call; invitations always carry a server-made HTTPS link; a typed address in a comment or message becomes a link; and review fixes in file transfers, invitations, Docs over MCP and the web client. One database migration (a new table only), two optional settings, and no search rebuild.

### Upgrading from 0.5.2 (or older)

- Back up PostgreSQL and the file store first, then check out `v0.5.3` and run `docker compose up -d --build` with the same `docker/.env`, or unpack the v0.5.3 release ZIP and follow its *Upgrade* steps. See [Self-hosting](docs/self-hosting.md#from-v052-to-v053). Coming from 0.5.1 or older, follow the 0.5.2 section below as well.
- **Migration `0007_after_v0_5_2.sql`** is applied by `db-setup` on the first start, in one transaction. It adds one table (`file_transfers`, the short-lived MCP transfer credentials) and changes no existing row.
- **Going back to 0.5.2 means restoring the backup.** There is no down migration, and v0.5.2's `db-setup` refuses a database that holds migration 0007, so the 0.5.2 Compose file does not start on it. The only supported way back is restoring the pre-upgrade backup (PostgreSQL and the file store), which loses everything written after the upgrade.
- **HTTPS is required for invitations and MCP.** Set `PENFII_PUBLIC_URL` to the `https://` address people really open. With a missing, loopback or plain-HTTP address an invitation is made without a link (and no mail is sent), and the MCP gateway keeps its own rule (`https://` or loopback only). The web app itself opens only over HTTPS or on `localhost`, `127.0.0.1` or `[::1]`; see [Self-hosting](docs/self-hosting.md#supported-ways-to-open-penfii-secure-context). The default install on `http://localhost:8080` is unchanged.
- **New optional settings:** `PENFII_MCP_SMALL_FILE_MAX_BYTES` (inline MCP file size, 256 KiB by default) and `PENFII_DIAG_CLIENT_INFO` (off by default). Defaults need no action; see [Configuration](docs/configuration.md).
- **HTTP API and MCP (0.x changes):** `POST` invitation answers carry `inviteLink` or `linkProblem` and `Invitation.inviteToken` is optional; inviting an address that already has a valid invitation is refused with `409 invitation_open`; every answer has an `X-Request-Id`; MCP gets `file_upload_start`, `file_status`, `file_download_link` and `doc_blocks_edit`, new optional arguments, and the catalog fingerprint `_meta["penfii/catalogVersion"]`. A client that cached the tool list should refresh it. Details are below.

### Added

- **Large files by MCP.** New tools `file_upload_start`, `file_status` and `file_download_link` move a file of any allowed size outside the conversation through a short-lived credential at `/v1/transfers/<secret>` (10 minutes for an upload, which ends when it finishes, and 5 for a download). The credential adds no scope or consent; rights, grant and file are checked again at each use, and only a hash of the secret is stored. **Migration `0007_after_v0_5_2.sql`** adds one table (`file_transfers`). See [MCP tools](docs/mcp-tools.md#files).
- **Block edits.** The new tool `doc_blocks_edit` inserts, replaces and removes some blocks of a Doc in one save against `expectedRevision` (through the same Core save as `doc_save`), with a short answer; Markdown with a table, image or HTML is refused instead of turned into text. See [MCP tools](docs/mcp-tools.md#reading-and-saving-a-doc-with-less-text).
- **Markdown tables and pictures in a Doc.** Written through MCP (`doc_create`, `doc_save`, `doc_blocks_edit`), a GFM table is a native table block and `![alt](/v1/files/<id>/content)` alone in its paragraph is an image block. A picture whose file cannot be used (missing, not readable, or for a save not attached to the page) fails the whole write with `doc_file_unusable`; an image from another address stays text with a warning and is never fetched. Ticket descriptions and chat are unchanged. See [MCP tools](docs/mcp-tools.md#markdown-in-a-doc).
- **Reading a Doc with less text.** `doc_get` takes `representation` (`richtext` as before, `markdown` with its `losses`, `metadata`, `block`), and `doc_create` and `doc_save` take `response: "summary"` for a short answer with `changed` and `warnings`. Nothing changes without asking for it. See [MCP tools](docs/mcp-tools.md#reading-and-saving-a-doc-with-less-text).
- **Retry-safe creation.** `doc_create` takes `idempotencyKey` (it uses the Core `create_once`): a retry returns the page made, with `createdRevisionNo`. `doc_comment_create` and `ticket_comment` take one too (the HTTP routes accept `Idempotency-Key`); a receipt keeps the id of what was made, never its text. `Core` `work::create_comment` now returns `Option<ChangeNotice>`. See [MCP tools](docs/mcp-tools.md#retries).
- **Catalog fingerprint.** `initialize`, `server/discover` and `tools/list` carry `_meta["penfii/catalogVersion"]`, a fingerprint of the served tool catalog, so a client or an operator can tell a stale cached tool list from a new one. See [MCP tools](docs/mcp-tools.md#which-server-and-which-catalog).
- **MCP fields the web API already had.** `doc_update.fullWidth`, `fileIds` on `doc_comment_create` and `ticket_comment`, `ticket_create.originMessageId`, `project_create.teamIds`, filters and `sort` on `archive_list` and `trash_list`, `message_list.afterSeq` and `thread_messages_list.beforeSeq` are now MCP arguments with the rights and errors of the web routes. Nothing changes for a call that does not use them. See [MCP tools](docs/mcp-tools.md#same-work-as-the-web-app-field-parity).
- **Request ids and failure stages.** Every answer has an `X-Request-Id` made by the server; the same id is in the log lines of the request, in MCP `_meta["penfii/requestId"]` and protocol-error `data.requestId`, and in the MCP call history. A failed MCP or OAuth request writes one `penfii::diag` line with its stage (`transport`, `auth`, `protocol`, `input`, `policy`, `core`), tool and code. `PENFII_DIAG_CLIENT_INFO=1` (off by default) adds the client address and User-Agent. See [Operations](docs/operations.md#diagnosing-a-failed-mcp-request).
- **Inline MCP file limits (PFI-031).** `PENFII_MCP_SMALL_FILE_MAX_BYTES` configures inline base64 uploads and downloads from 1 to 512 KiB (default 256 KiB), subject to the Core `PENFII_FILE_MAX_BYTES` limit. Invalid explicit values stop startup. Tool descriptions and errors show the effective limit and direct larger files to MCP transfer links or the web app.
- **MCP client verification (PFI-005).** The documented support matrix records real-client results for Claude Code, Codex CLI and OpenCode; ChatGPT and public-HTTPS Codex OAuth remain explicitly 미검증. See [MCP tools](docs/mcp-tools.md#clients-and-how-far-each-was-checked).

### Changed

- **Invitations (web and MCP).** The invitation link is made by the server from `PENFII_PUBLIC_URL`, so the web copy, the e-mail and the MCP answer (`invitation_create`, `invitation_reissue`: `inviteLink`) are the same link whichever address the inviter used. A missing, loopback or plain-HTTP service address gives an invitation without a link (`linkProblem`) and no mail. Inviting an address that already has a valid invitation is now refused (`409 invitation_open`) instead of replacing its link; "New link" is the explicit re-issue. A retry with an `Idempotency-Key` returns the invitation without a link and never voids the first link; no secret or link is kept in receipts, logs or audit. `Invitation.inviteToken` is optional in the HTTP API, and `inviteLink` and `linkProblem` are new. An invitation link that cannot be used now says what to do.
- **Secure context.** The web app opens only over HTTPS or on `localhost`/`127.0.0.1`/`[::1]`; elsewhere it shows a notice before sign-in. A refused clipboard write shows the value to copy by hand. See [Self-hosting](docs/self-hosting.md#supported-ways-to-open-penfii-secure-context).

### Fixed

- **Upload finishing.** Two requests finishing one upload with different bytes could leave the bytes of the one that wrote last under the state and type judged on the first (reproduced with the writes held at a gate). The bytes are now written under a key of the request alone, and the request that finishes the file copies them to the file's key inside the transaction that says so; the other request is told the upload is no longer current and removes only its own bytes. A store that refuses the write or the copy leaves the upload open for a retry.
- **SMTP failure log.** A failed mail wrote the whole error of the SMTP server (its reply text, which can name the recipient) to the server log, against what the documentation promised. It now logs the fixed phrase and the numeric reply code only. STARTTLS and SMTPS with a login, and the refusals of a wrong password, an unknown authority and a wrong certificate name, were checked against an isolated SMTP server (see [Configuration](docs/configuration.md#e-mail)).
- **Tall Workflow panels (PFI-028).** A floating panel taller than the window keeps its own scroll position when re-measuring, so its bottom remains reachable.
- **Short-window toolbar panels and Project switcher (PFI-029).** Filter and Display panels fit the space below their button; long Project lists keep Search and “See all Projects” in view.
- **FHD and low-height audit.** The audit found no other defects; see the ticket for the inventory.
- **A typed address in a comment or message is a link** (PFI-033). The comment and message editor kept automatic links off, so an `http(s)://` address typed there stayed plain text and could not be opened from the posted comment (a pasted address was already a link, and Ticket descriptions were not affected). Only `http` and `https` addresses become links.
- **MCP transfer credentials are checked again at each use.** Rights, the grant, the file and the Workspace MCP policy are re-read when a transfer link is used; a policy that cannot be determined closes the link, and a database error answers as an error rather than as an expired link. `open_upload` checks that the credential is live before it reads the upload.
- **Invitations created at the same moment.** When two requests invite the same address at once, the one that lost the insert race now goes through the same owner/admin role check and already-a-member check as the first.
- **Docs over MCP.** Replaying a retried Doc or comment write returns the page or comment as it is now rather than a stale copy; `doc_get` enforces its `blockIds` limit on the server; reading a Doc as Markdown keeps the children of a block; and block edits use the ids a save returns and match the tool schemas.
- **Sign out (PFI-021).** Sign out disables its button while it works, stops the signed-in screens' reads and live sockets as soon as it is asked for, gives up on an answer the server never sends after ten seconds and ends the session as a failed sign-out does, and leaves no timer or unhandled rejection behind. No live socket is opened for a session that has ended.
- **Web client.** The invitation answer is checked for its role and expiry before it is shown, and a floating panel is fitted again when its content grows after it opened.

### Development

- New end-to-end checks for the Sign out time-out (PFI-021), links in descriptions and comments (PFI-033) and the MCP transfer flow; the MCP end-to-end checks get their token through the normal OAuth consent flow on the disposable stack, and a login answered with 401 or 429 stops the run.

## 0.5.2

Follow-up release: `@` references to Tickets and Docs, Tickets that link back to the chat message they came from, archive and trash paging past 500, files of Doc pages in search, an app-connection consent page in permission groups, and fixes for downloads, old messages, tablets, Doc page saves and co-editing. One database migration (a new table only), two optional settings, and the file search index is rebuilt once.

### Upgrading from 0.5.1 (or older)

- Nothing has to be changed. Back up PostgreSQL and the file store first, then check out `v0.5.2` and run `docker compose up -d --build` with the same `docker/.env`, or unpack the v0.5.2 release ZIP and follow its *Upgrade* steps. See [Self-hosting](docs/self-hosting.md#from-v051-to-v052). Coming from 0.5.0 or older, follow the 0.5.1 section below as well.
- **Migration `0006_after_v0_5_1.sql`** is applied by `db-setup` on the first start, in one transaction. It adds one table (`ticket_origins`, where a Ticket made from chat came from). It changes no existing row; Tickets made before it have no origin.
- **New optional settings** `PENFII_DOC_COLLAB_ROOM_QUEUE_BYTES` (8 MiB) and `PENFII_DOC_COLLAB_CONNECTION_QUEUE_BYTES` (4 MiB) bound what co-editing holds in memory; see [Configuration](docs/configuration.md). Defaults need no action. Both must be at least `PENFII_DOC_COLLAB_MAX_UPDATE_BYTES` (1 MiB by default; the Compose files do not pass it): if you raised it above 4 MiB yourself, raise the queue sizes as well, or core-api does not start and names the setting.
- **The file search index is rebuilt once on start-up** (and no other kind): files already placed in Doc pages and on Doc comments become searchable when it is promoted. The old index keeps answering until then, and OpenSearch needs room for the new file index next to it. See [Operations](docs/operations.md#search).
- **Going back to 0.5.1 means restoring the backup.** There is no down migration. v0.5.1's `db-setup` refuses a database that holds migration 0006, so its core-api does not start on it. Restoring the pre-upgrade backup (PostgreSQL and the file store) loses everything written after the upgrade; afterwards run `admin-cli search-reindex` so search matches the restored data.
- **HTTP API and MCP (0.x changes):** `GET /v1/projects/{id}/board` no longer sends Ticket descriptions; the archive and the trash are paged and MCP `archive_list`/`trash_list` refuse an old numeric cursor; chat-style rich text can hold a new `reference` node; a file the storage cannot serve answers `503 storage_unavailable` instead of `500`. Details are below.

### Changed

- **The app-connection consent page asks in permission groups** (FEA-217): viewing is one group (ticked), creating, editing and settings another (not ticked), and high-risk permissions one at a time. A choice is kept across a password check, an external sign-in or an expired session (shown again, never sent by itself), and a decision whose answer was lost says the result is unknown instead of guessing. Deny never removes an existing connection.
- **The Workflow has one name everywhere and is reached from Project settings, the first screen of the Board and Table, and each column's menu** (FEA-224). Unsaved Workflow and WIP edits survive the popover closing by itself.
- **`GET /v1/projects/{id}/board` no longer sends Ticket descriptions** (FEA-232). Its Tickets are now `BoardTicket`: every `Ticket` field but `description`, which no card or row shows; read the Ticket (`GET /v1/tickets/{id}`) for it. On 48 Tickets with a 12,000-byte description each the response shrinks by more than 85%. This is a 0.x API change for a client that read descriptions from the Board. `GET /v1/projects/{id}/tickets`, MCP `board_get` (whole Tickets) and MCP `ticket_list` (compact items) are unchanged.
- **The archive and the trash are read a page at a time, past 500** (FEA-239). `GET /v1/projects/{id}/archive` and `.../trash` take optional `q`, `kind` (archive) or `archived` (trash), `sort`, `cursor` and `limit` (1 to 500), and answer `ArchivePage` / `TrashPage`: `items` as before plus `nextCursor`, `matched` and `total`. Without parameters they still send the newest 500, and `nextCursor` now leads to the rest. The archive leaves out a Ticket of a private channel the reader cannot read before it searches, counts, sorts or pages, so older readable Tickets are no longer pushed out by hidden ones. MCP `archive_list` and `trash_list` keep their arguments and `{items, total, nextCursor}`; `total` is now the whole list and the cursor is opaque, so an old numeric cursor is refused (`invalid_arguments`) instead of read as an offset.

### Added

- **A Ticket made from a chat message links back to it** (FEA-238), for people who can read that message (`origin` in `GET /v1/tickets/{id}`; `originMessageId` when creating). If posting the thread notice fails, the Ticket opens and the notice can be retried using the same key.
- **`GET /v1/conversations/{id}/messages/{message_id}/location`** and the `afterSeq`/`beforeSeq` paging of messages, used to open a message from search, Later or the Inbox however old it is (FEA-234).
- **`@` offers Tickets and Docs as well as people** (FEA-240), in messages (also when editing one), Ticket comments, Doc comments, Doc pages and Ticket descriptions. Only live Tickets and Docs the writer can read now are listed, from PostgreSQL (`GET /v1/workspaces/{id}/references/candidates`, a few per kind, with whether more match but no counts). A picked one is stored as its kind and id only (a new `reference` node in chat-style rich text; Docs keep their existing reference node); each reader sees its current title, or the same neutral *Item you can't open* when they cannot open it, and it notifies nobody. While the list is open Enter never sends, Try again is a separate button, and an answer to an earlier query is dropped. Links to Tickets and Docs that a reader cannot open no longer show their kind or address.

### Fixed

- **The `@` mention list stays open while Workspace data arrives** (PFI-025): its typed search is preserved, results are refreshed when the conversation scope becomes available, and stale searches cannot replace results for a newer scope.
- **Signing out stops signed-in reads immediately** (PFI-021): the client holds new reads and closes live sockets from the sign-out request, even while it waits for the server's answer.
- **An old chat message opened from search, Later or the Inbox is shown and marked** (FEA-234), in its thread for a reply; one that was deleted or can no longer be seen says so and shows the latest messages.
- **Co-editing holds a bounded amount in memory** (FEA-230): pages open at once, frames waiting for a page and what is queued per socket are limited, a client that does not read is closed with `1013` instead of growing the process, and notifications from requests never wait for a busy page.
- **Tablet menus stay inside the window** (FEA-227): the profile and Workspace menus of the rail open where they fit, close on a press outside or Escape and give focus back.
- **Docs and Teams lists fold behind a bar on tablets** (FEA-228), so the page body keeps its room, also in a short landscape window with the keyboard up.
- **Long Project names and ticket titles can be read whole beside their controls** (FEA-229); editing a title saves once (Enter or leaving the field) and never on Cancel or Escape.
- **The e-mail confirmation can be tried again after a temporary failure** (FEA-233); a refused or used link stays final.
- **The code-highlight cache has a memory budget and is cleared when the session ends** (FEA-231).
- **The client's checks pass on a Windows checkout** (FEA-222, FEA-225, FEA-226): the generated-types check ignores CRLF line endings, file paths are built with `pathToFileURL`, and the rich-text link parser no longer shares an import path with the link component on a case-insensitive file system.
- **A stopped object storage is reported, and a file that cannot be fetched says why** (FEA-221). `/readyz` adds `checks.storage` (`ok`, `unavailable` or `disabled`; `unavailable` makes the instance `degraded`) and runs its checks in parallel, each for at most 2 seconds. Reading a file the person may open while the storage is unreachable, slow or overloaded answers `503 storage_unavailable` with `retryAfterSeconds` (HTTP and MCP `file_download`/`attachment_download`) instead of `500`; an unknown or unreadable attachment returns `404`. If an attachment is readable but its object is missing, the response is `500` and the cause is recorded in the server log. The web app checks a download before the browser starts it (the first byte, with a time limit): when the store is not answering or the request is refused it says so and offers Try again, and does not claim the download that follows will succeed; a new-tab or modified click is left to the browser, which is the only place a failure after the download has started can be seen.
- **Saving a new Doc page again after a failure no longer makes empty duplicates** (FEA-236). The page and its text are made by one request, and the web app sends it with an `Idempotency-Key` it keeps until the request is answered, so a retry after a lost answer gets the page the first request made. `POST /v1/workspaces/{id}/docs` takes the optional key (the same key with a different request is `409 idempotency_conflict`); without one it behaves as before.
- **Archived tickets can be scrolled to the last one on every screen size** (FEA-239). The list scrolls inside its panel and loads the next page on the way down (or with *Show more*); search, kind, sort and the count cover the whole archive the person may see, and a page that fails to load can be retried without losing what was shown. The Project trash in settings pages the same way.
- **A refused State change in a Sprint or Milestone list now says why** (FEA-235). The row keeps the State the server holds and a message names the Ticket and the reason (unfinished subtasks, an unfinished or canceled predecessor, no permission, or a failure to retry), as the Board and the Ticket panel do. Each row keeps its own message until it is changed again, a row waits for its own request, and the other rows stay usable.
- **Files in a Doc page and on Doc comments are found by name in search** (FEA-220), by the people who can read the page. A result opens the page at the file, or at the comment. A file taken out of the body, a deleted comment or page, or a change of who may read the page takes the file out of the results at once. A file in several places is one result, and it opens a place the person can open.
- **Search results open in a new tab or window again** (FEA-223): Ctrl/Cmd+click, Shift+click, the middle button and the link's context menu are left to the browser, and the search page stays as it was. A plain click or Enter still opens the result in the app.
- **A file result no longer names a Ticket the person cannot open** (FEA-219): the Ticket (or message, or page) it links to is one they can open.
- **Showing search results reads PostgreSQL a fixed number of times per page** (FEA-219) instead of once or more per result: 18 statements for 5 or 20 Tickets (was 22 and 37), 27 for 5 or 20 files (was 43 and 88) in the test fixture. Order, paging and what is shown are unchanged.
- **A comment or message box no longer takes the focus away** (FEA-243) from a field the person moved to while the box was still being drawn.
- **Long code blocks no longer hold up the page while they are colored**: a block over 8 KiB is highlighted a slice of lines at a time, giving the browser a turn in between (for a 512 KiB block on a loaded machine the longest step of highlighting went from about 1 s to under 0.1 s; drawing the colored text is still one step), with the same result. A block that is closed or changed before it is done stops being colored, and a highlighter that failed to load is tried again for the next block instead of leaving every block plain until a reload.
- **A Doc page's live socket closes with a closing handshake** when the page is deleted or can no longer be read, instead of dropping the connection (Firefox reported an abnormal close).
- **Co-editing gives back a join cut short at any point** (FEA-241). A co-editing socket whose join was cancelled (for example while the server stopped) could leave a client in the page that nobody held and keep one of the person's sockets for that page counted, so the page never closed when idle. A page still loading when the server stops, or when another instance takes over co-editing, no longer opens afterwards. The web app does not use co-editing yet; this concerns the server socket.

### Security

- **react-router is 8.5.3** (was 8.4.0), for the advisories fixed in 8.5.1 (server-side route-manifest expansion and the turbo-stream deserializer). Penfii renders only in the browser and uses neither, so v0.5.1 was not exposed; the update keeps the dependency audit clean.
- **Images:** the web image has Alpine's OpenSSL 3.5.10 (v0.5.1's had 3.5.9, with ten High findings in its vulnerability report). Its remaining High findings are three Go modules inside the official Caddy 2.11.9 binary, which need a new Caddy release. The core-api image's findings are Debian 13 packages that Debian has not fixed (marked won't fix or without a fixed version); the security updates Debian has are applied when the image is built. The full report is attached to the release.

## 0.5.1

Favorites release: star channels, DMs, Docs, Teams, saved Views, Projects and Tickets where they are, and find them in one order in *Saved*. One database migration (a wider check only) and no new setting.

### Upgrading from 0.5.0 (or older)

- Nothing has to be changed. Back up PostgreSQL and the file store first, then check out `v0.5.1` and run `docker compose up -d --build` with the same `docker/.env`, or unpack the v0.5.1 release ZIP and follow its *Upgrade* steps. See [Self-hosting](docs/self-hosting.md#from-v050-to-v051). Coming from 0.4.1 or older, follow the 0.5.0 section below as well.
- `db-setup` applies one migration, `0005_after_v0_5_0.sql`, in one transaction: the check on `favorites.kind` also allows `DM` and `DOC`. No row is changed, and existing Favorites keep their folders and order.
- **Going back to 0.5.0 means restoring the backup.** There is no down migration. v0.5.0's `db-setup` refuses a database that holds migration 0005, so its core-api does not start on it; and v0.5.0 cannot show the Favorites of a person who has a DM or Doc Favorite (the whole list fails, not only those entries). Restoring the pre-upgrade backup (PostgreSQL and the file store) loses everything written after the upgrade: messages, tickets, Docs, files, Favorites and settings.
- REST and MCP stay compatible: `PUT /v1/workspaces/{id}/favorites` and `favorite_add` take the new kinds `DM` (a direct-message conversation id) and `DOC` (a Doc page id); `PUT .../favorites/order` and `favorite_order` take an optional `scope` (`ALL`, the default and the old meaning, or `LISTED`).

### Added

- **Favorites of channels, DMs, Docs, Teams and saved Views where they live** (FEA-199, FEA-201..FEA-205): a star in the channel and DM header, in each conversation's menu in Chat and on a Project's channel rows; on a Doc page and its tree row; on a Team's page, card and row in *All teams*; beside each saved View tab. Chat lists the starred channels and DMs under *Favorites*, the Docs tree (and a Project's own Docs) shows its starred pages on top, Teams shows the starred Teams on top, and starred Views come first in the views bar, all in the order set in *Saved*. A conversation, page or Team stays in its own group too. Starring needs only the right to read and changes nothing else: no channel is joined, no Doc is shared or edited, no notification is set.
- **Stars on lists** (FEA-206, FEA-207): on Project cards, in *All projects* (Projects the person takes part in; the others can be found there but not starred, as before) and in the Project switcher; on Ticket cards, table rows and list rows; on search results that are Tickets, Docs, Views, channels, Teams or Projects. A star never opens, drags or selects its row.
- **Home links to *Saved*** (FEA-207) with *Open Saved*.

### Changed

- **One Favorite state everywhere** (FEA-200): every star, menu row and *Saved* row of one thing shows the same state and shares one change in progress, the star is filled while the thing is a Favorite, and a Favorite list that could not be read says so instead of showing empty stars. *Undo* after a removal puts the Favorite back into its folder and its place.
- ***Saved* moves a Favorite up or down only within its folder (or the top level)** (FEA-208); the other folders, and Favorites that cannot be opened now, keep their places. A failed move, folder change or folder deletion is shown and the saved state is shown again.

### Fixed

- **Saving a Favorite again answers with the folder it is in** instead of none (FEA-208).
- **Reordering Favorites no longer gives two of them the same position** (FEA-208): Favorites not named in the request could share a position with a named one, so the order could come out mixed. Every Favorite now gets its own position; two changes at once are made one after the other. A deleted folder's Favorites go after every other Favorite, not only after the top-level ones.
- **A saved Team or Workspace View of someone else can no longer be starred** (it was not listed to them anyway).
- **Editing an untitled Doc keeps keyboard focus on the title** when the comment editor has also requested focus.

### Development

- **End-to-end tests run in a disposable Compose stack** (FEA-210, FEA-211). Each run seeds its own accounts and gets its own data stores and mail catcher. Project fixtures retry a confirmed ticket-prefix collision.
- **GitHub CI splits the server integration suite and builds each Compose image once** (FEA-212–215). The server check verifies every shard's results. The supply-chain check scans the images from the Docker build. Server jobs install only the tools they need and report readiness or test failures without rerunning the suite.

## 0.5.0

Sign-in and Docs release: *Keep me signed in* and other sign-in conveniences, Doc full width and live Doc pages, the rich text editor for comments, Markdown input through MCP, and Docs and Chat that use the room they have. One database migration (added columns only) and no required new setting.

### Upgrading from 0.4.1 (or 0.4.0, 0.3.1, 0.3.0, 0.2.2, 0.2.1, 0.2.0)

- Nothing has to be changed. Back up first, then check out `v0.5.0` and run `docker compose up -d --build` with the same `docker/.env`; an installation from the v0.4.1 release ZIP unpacks the v0.5.0 ZIP and follows its *Upgrade* steps (the same `.env`, `docker compose down` without `-v` in the old directory, `pull` and `up -d` in the new one). See [Self-hosting](docs/self-hosting.md#from-v041-to-v050). Coming from 0.4.0 or older, follow the 0.4.1 and 0.4.0 sections below as well.
- `db-setup` applies one migration, `0004_after_v0_4_1.sql`, in one transaction: added columns only, existing rows keep their behaviour and signed-in people stay signed in. There is no down migration: v0.4.1's `db-setup` stops on the upgraded database, so going back means restoring the backup.
- The new `PENFII_LONG_SESSION_*` settings are optional (defaults: on, 30 days, 7 days without activity).
- The OpenSearch image is rebuilt without the plugins Penfii does not use (see *Security*); the data volume is compatible and is kept.

### Security

- **The OpenSearch image drops the plugins Penfii does not use, with the libraries they carry** (FEA-175): the security plugin, job scheduler and everything that needs job scheduler (anomaly detection, geospatial, index management, reports scheduler, security analytics, SQL), plus observability and neural search. The v0.4.1 image's Grype report (5 High, 8 Medium, 1 Low; guava, snappy-java, lz4-java and json inside those plugins) is empty for the new image, and its SBOM lists 361 library components instead of 674. Penfii reaches OpenSearch only through the core REST APIs (bulk, search, count, refresh, mapping, aliases, cluster health), which are untouched. Still official OpenSearch 2.19.8 with `analysis-nori`; nothing is patched.
  - **The bundled OpenSearch now has no authentication or TLS at all** (before, the plugin was installed but switched off, which is the same thing in practice). Keep it on the internal `data` network and never publish its port; the Compose files already do this. `DISABLE_SECURITY_PLUGIN` and `DISABLE_INSTALL_DEMO_CONFIG` in the Compose files are now inert, the image's entrypoint skips them when the plugin is absent. If you need authentication or TLS on OpenSearch itself, run your own OpenSearch and point `PENFII_OPENSEARCH_URL` (and `PENFII_OPENSEARCH_USER`/`_PASSWORD`) at it.
  - Upgrading keeps your data: the data volume was checked from a v0.4.1 copy (indices, aliases, cluster settings and templates, search results and the nori analysis identical; writes, `search-reindex` and restart fine). System indices that the removed plugins made earlier (`.opensearch-observability`, `.opensearch-sap-log-types-config`, `.opendistro-ism-config` if you used index management) stay in the volume, unused; they are harmless and Penfii never reads them. An index you attached to an index management policy by hand keeps its data, but the policy no longer runs. Downgrading to the v0.4.1 image on the same volume works the same way as before (the plugins come back with the image). OpenSearch may log one warning at start about the persistent setting `plugins.index_state_management.template_migration.control`, which the removed index-management plugin left in the cluster state (it is archived and has no effect; `PUT _cluster/settings` with `{"persistent":{"archived.*":null}}` removes it).

### Added

- **Sign-in conveniences** (FEA-180, FEA-181, FEA-182): the sign-in form names its fields for browser and external password managers (and signs in with what they filled), the invitation form carries the invited address for the new password, and the page can **remember the e-mail address** ("Remember my ID") and shows which method **last worked** (ID/password or a provider; a pressed provider button counts only once the session that comes back says it was that provider). **Keep me signed in** gives a long web session for ID/password and OAuth/OIDC sign-in: at most 30 days after sign-in and 7 days without activity (both adjustable; `PENFII_LONG_SESSION_ENABLED`, `PENFII_LONG_SESSION_MAX_AGE_SECONDS`, `PENFII_LONG_SESSION_IDLE_SECONDS`), off the first time, remembered per browser, independent of remembering the address. The ordinary session (12 hours in Compose) is unchanged. Only a sign-in can start a long session (not an invitation, link or reauthentication), the second factor is still asked, and signing out, a changed or reset password, other-device sign-out and account disabling end long sessions like any other. Nothing secret is stored in the browser. See [Long sessions](docs/configuration.md#long-sessions). The database gets columns on `sessions` and `auth_attempts` (migration `0004_after_v0_4_1.sql`); a long session is told apart in the session list. What a page does by itself after five minutes without input (the unread timer, refreshes after somebody else's change) is sent as `X-Penfii-Background: 1` and is not activity, so an abandoned tab does not keep a long session alive.
- **Documents can be shown at full width** (FEA-178): *More actions* has a *Full width* switch for the page, in reading and editing alike. It is saved the moment it is changed (no Save), applies to everyone who opens the page, needs the edit right, and is apart from the page's content, revision and Versions (`PATCH /v1/docs/{id}` takes `fullWidth`; a column of migration `0004_after_v0_4_1.sql`, off for every existing page).
- **MCP text input in `{format, value}` form, with Markdown** (FEA-188..192): ticket descriptions, messages (also thread replies), ticket and Doc comments and Doc content now accept `{"format": "markdown" | "plain" | "richtext", "value": ...}` in the field they already had (`description`, `body`, `content`). Markdown becomes the stored rich text or Doc blocks (headings, lists, bold, italic, strike, code, quotes, fenced code, safe links); what a target cannot express stays as text, and raw HTML, images and unsafe links are never executed, downloaded or attached. Existing strings, JSON documents and `doc_create`'s `markdown` keep working; a malformed object is refused before anything is written, and `doc_create` refuses a combination of `content`, `markdown` and `templateId`. Tool schemas and descriptions say how to write formatted text. See [MCP tools](docs/mcp-tools.md#writing-text-format-value).
### Changed

- **Ticket and Doc comments are written and edited in the rich text editor of Chat** (FEA-193), with its toolbar, `@` for people (Doc comments only, as before) and links. *Enter* breaks the line and *Ctrl* or *⌘* with *Enter* posts (as before; *Escape* leaves an edit). Editing starts from what the comment holds, so headings, nested and numbered lists, quotes, code with its language, links, marks and the mentions already in it (with their occurrence ids, so nobody is told twice) stay when another part is changed; Save without a change sends nothing and leaves the comment and its history as they were. A body in another format is edited as the text it shows. Attachments, their retry and the draft kept after a failed post are as before. Nothing is converted in the database.
- **A signed-in person who opens `/login` is taken on** (FEA-195) to the place remembered for them or the start page, replacing the sign-in page (Back does not return to it), after the server confirmed the session (a person cached in the tab is not enough). A server or network failure is shown with *Try again*, not as a failed sign-in. A path remembered for another person, another site, `//host`, `/\host` or the sign-in page itself is never followed. A sign-in that is under way, and a provider sign-in that came back with `?auth_error=`, are left alone.
- **After a sign-in that did not work, the keyboard is where the person acts next** (FEA-194): the password field for a refused ID or password, the code field when the code is asked for or was refused, the button for a server, network or rate-limit failure (never sent again by itself); not moved when the person went to another control meanwhile. The message is an alert and describes the fields. A second submit while one is under way is refused.
- **A conversation that cannot be opened says so, and where to go** (FEA-196): *This conversation cannot be opened. It was deleted, or you do not have access to it.* with a way back to Chat, or to the Project chat when it was opened from a Project the person can still open; a thread that cannot be opened leaves the conversation as it is. A list read before the conversation existed or before the person joined it is read again before this is said, a failed list shows *Try again*, and a private channel looks the same as one that is not there.
- **An open Doc page refreshes after other people's changes** (FEA-197): a Save (the editor's, API or MCP), the title, *Full width*, who may read it, a new Version or deletion sends a `doc.changed` notification, and the page is re-read through the API. This is notification-driven refresh, not collaborative editing. An edit-mode draft and its base revision are protected; if another save made the revision stale, Save shows a conflict notice and leaves the draft intact. Scroll position and the outline are kept. A person who lost access, or whose page was deleted, sees *This page cannot be opened*. Opening or reopening any live socket (the co-editing socket included) is no longer counted as activity, so it cannot keep a long ("keep me signed in") session alive; on the co-editing socket only a change to the document is.
- **Ticket comments written with formatting (headings, lists, quotes, code, bold, links) are shown with it** instead of as flattened text; editing such a comment in the web box and saving it unchanged no longer turns it into plain text. A ticket description written through MCP as Markdown is stored as the Doc the web editor saves (check items stay check items, `---` stays a divider).
- **Layout fixes** (FEA-183, FEA-185, FEA-186, FEA-187): the chat messages and composer use the room of the column (see *Docs and Chat use the room they have* below); the project name in the header is one line and is cut with an ellipsis (full name on hover and keyboard focus) only when there is no room; the Timeline calendar cuts long titles inside their day or bar, keeps a 7 day minimum width and scrolls inside its own box below it; the Work board and table toolbar stays on one line and scrolls by itself when the side panel is wide, with its menus opening uncut.
- **Docs and Chat use the room they have**: a Doc page takes 88% of the column between the navigation panel and the outline (6% clear on each side, at least 32px; 24px on a narrow window) instead of a fixed 632px column, and *Full width* keeps only 32px on each side; title, details, text, tables, comments and the comment box share one width and left edge, and a new page uses the same width. Chat messages and the composer keep 32px clear on each side of the main column with no cap, whether a thread is open or not (they were at most 1120px, or 800px beside a thread), in channels, Project channels and DMs; a phone is unchanged. Beside a thread the main column keeps at least 640px: a wider thread first puts the navigation panel away (as before) and then scrolls the conversation sideways inside the work area instead of squeezing the messages. While the thread is resized the conversation stays scrolled to its right end so the handle stays under the pointer, and an opened thread is shown whole; otherwise the sideways position is the reader's (wheel, Shift+wheel, trackpad or scrollbar) and is kept. The thread and Ticket panel handles take keyboard focus and move with Left/Right (Shift for larger steps). A thread, Ticket panel or navigation panel can now grow until 320px of the work area is left in view (was 280px). A press on a resize handle within half a second of the page loading no longer resets the pane to its default width.
- **A thread opens without a sideways scroll on a narrow desktop.** Until the person sets a thread width, the thread opens at 420px or, where the window would leave the main column under 640px beside it, at what leaves 640px (never under 280px; between 961 and about 1020px wide, or beside a Ticket panel, the rest still scrolls sideways). It follows the window, so a wider window gives 420px again. A width set with the handle is kept as it is; a second press on the handle goes back to this default and forgets the set width. A stored width of exactly 420px, which earlier versions saved on that reset, counts as the default. A press on a handle without a move no longer stores a width, and a drag starts from the width on screen.

### Fixed

- **Text typed in a conversation right after it opens is kept as a draft.** Drafts start once the conversation list has loaded; what was typed before that was not saved until the next keystroke, so switching away or reloading could lose it. It is now saved as soon as drafts start (and never under another conversation the person switched to).
- **The Chat start page no longer says there are no conversations while it is still loading** (it offered *Create channel* for a moment); it says it is loading, or shows the error with *Try again*.
- **The *Show sidebar* tab no longer covers the page**: while a side pane has put the navigation panel away, the tab keeps a 24px strip of its own beside the rail, so messages scrolled sideways (and any other page) end beside it instead of under it.
- **A thread beside a Ticket panel keeps the handle in view**: its widest width now counts the Ticket panel's real width instead of 320px, so 320px of the work area always stays in view, also while the Ticket panel is being resized; a wide Ticket panel makes the thread narrower (its chosen width comes back when there is room).
- **The first page load is back under its size budget** (727 kB raw / 212 kB gzip, was 1.31 MB / 400 kB): the Ticket panel's comments, which use the rich text editor since FEA-193, load when the panel shows them, like the description editor.

## 0.4.1

MCP gateway release, with an updated OpenSearch image. No database migration and no new setting.

### Upgrading from 0.4.0 (or 0.3.1, 0.3.0, 0.2.2, 0.2.1, 0.2.0)

- From 0.4.0 nothing has to be changed: check out `v0.4.1` and run `docker compose up -d --build` with the same `docker/.env`. There is no migration, so `db-setup` finds the schema current. Coming from an older release, follow the 0.4.0 section below as well.
- MCP clients that already have a connection keep the scopes they had. To use the new tools (Docs, chat, plans, ...) a client asks for the new scopes and the person approves them again in the browser.

### Security

- **The bundled OpenSearch is 2.19.8 (was 2.19.2)**, and the image no longer contains the performance analyzer, ML Commons and skills plugins, which Penfii does not use. A vulnerability scan of the image went from 19 Critical and 308 High findings to none Critical and 5 High; those 5 are libraries inside OpenSearch's security plugin (switched off here) and job scheduler. OpenSearch stays reachable only on the internal `data` network. The data volume is compatible (same 2.19 line): `docker compose up -d --build` builds the new image and keeps your indices. Search is derived data, `admin-cli search-reindex` rebuilds it from PostgreSQL if you ever need to.

### Added

- **The MCP gateway covers the work people do in the web app:** Tickets (fields, parents, revisions, trash, archive), Docs (create, save with conflict detection, versions, comments, sharing, templates), Channels, DMs, messages, threads and reactions, search across tickets, docs, messages, files, views and people, Projects, workflow states and labels, boards, views, sprints, milestones, dependencies and reports, Teams, departments, MEMBER invitations, files (up to 256 KiB), Inbox, Later, favorites, drafts, subscriptions and notification settings, audit and trash lists. About 200 tools, listed in [docs/mcp-tools.md](docs/mcp-tools.md). New OAuth scopes (`doc:*`, `conversation:*`, `plan:*`, ...) need a new consent; existing connections keep what they had.
- `workspace_mcp_policy` and `workspace_web_only` tell an AI client what the Workspace allows and which actions stay in the web app.

### Changed

- **The MCP tool list no longer depends on the connection's scopes** (FEA-174): `tools/list` shows what the Workspace policy allows, each tool with the scopes it needs, so a client can find a tool and ask for its permission. Calls are checked as before. An `insufficient_scope` answer now names every missing scope at once and carries `error_description`, and tool descriptors have `securitySchemes` at the top level as well as in `_meta`. A connection with few scopes now receives the whole list.
- **Changing a member's role to or from OWNER or ADMIN now needs a recent sign-in** in the web app (`403 reauth_required` otherwise). Other role changes are unchanged.
- `project_create` is a Write tool (`project:write`), no longer Administrative with `project:manage`: creating a Project is routine management, so the standard Workspace policy allows it.
- MCP calls refused for scope or policy reasons, and calls on a Ticket, Project, Doc or other indirect resource, now record the Workspace they aimed at in the call log and the audit entry.
- Deleting a Ticket or Doc comment through MCP is a Destructive tool (it cannot be undone): the standard Workspace policy leaves it off until an administrator allows it.
- `doc_set_visibility` and `doc_set_participants` report what changed (`change`: added, removed, widened) and MCP results that are lists come back as `{"items": [...]}`.
- The member actions menu on the Workspace admin Members page is no longer cut off by its table (the Make Admin and Remove items were hidden for the last rows).
- Every MCP tool reports a version conflict with the facts that come with it (for example the current revision), as the Doc tools already did, so a client can read again and merge.
- Search through MCP accepts the kinds `message`, `doc`, `file`, `space` and `view` besides `ticket` and `person`.
- **What an MCP client changes names the client everywhere:** each Ticket of `ticket_bulk_update` shows *via &lt;client&gt;* in History and Activity like a single edit, and audit entries made through MCP (invitations, trash, channel members, ...) carry `via: mcp` with the client and grant, shown next to the person in the web app's audit log (`via` in `GET /v1/workspaces/{id}/audit`). Changes made in the web app name no client.
- **Channel names are not unique, and a retry is told apart by its key:** `channel_create` takes `idempotencyKey` and `POST /v1/workspaces/{id}/channels` an optional `Idempotency-Key`; the same key with the same request returns the first channel. The web app sends one, so trying again after no answer does not make a second channel.
- **Boards, My Work and a Ticket's children give each schedule its planned end** (`plannedEndAt`), the same as the Ticket read on its own; it was null in lists.
- A list's planned ends (boards, My Work, the Gantt page) are worked out with a few queries for the whole list instead of one per scheduled Ticket.

## 0.4.0

Security hardening from the v0.3.1 audit (FEA-133, FEA-147). Back up before you upgrade.

### Upgrading from 0.3.1 (or 0.3.0, 0.2.2, 0.2.1, 0.2.0)

- **Database migration 0003** runs in `db-setup` on the first start, in one transaction. It adds e-mail change, external sign-in binding and two-step verification tables. It also removes the Team, Project, Group, Doc share and auditor rights still held by people already removed from a workspace (written to the audit log as `member.access_cleaned`, one entry per person and workspace).
- **web listens on 8080 inside its container** and runs as a non-root user. The published port (`PENFII_HTTP_PORT`) is unchanged. A hand-written Compose file or health check that targets the container's port 80 must change.
- **The Compose networks change:** a private `frontend` network with a fixed range (`PENFII_FRONTEND_SUBNET`) and an internal `data` network. Run `docker compose down` then `up -d` once so Docker creates them again (see [Self-hosting](docs/self-hosting.md#upgrading-to-the-hardened-compose-file)).
- **core-api now trusts `X-Forwarded-For` only from the web container** (`PENFII_TRUSTED_PROXIES` defaults to `PENFII_FRONTEND_SUBNET`, before: every private range). A reverse proxy on another machine must be added to `PENFII_TRUSTED_PROXIES`, or every visitor counts as the proxy's address and shares one sign-in throttle. core-api logs a warning when it sees such a proxy.
- **New settings are optional.** `PENFII_S3_APP_ACCESS_KEY` and `PENFII_S3_APP_SECRET_KEY` (MinIO app account) and `PENFII_MFA_ENCRYPTION_KEY` can stay unset; without the app keys the server keeps the root key pair and `minio-setup` warns.
- **The runtime database role can no longer change or delete audit entries.** This applies after `migrate` or `db-provision`, on installs with separate owner and runtime roles.
- **Changing an e-mail address in the profile now needs a confirmation** sent to the new address, and is not offered without e-mail. `PATCH /v1/me` with a different address answers `409 email_change_requires_verification`.

### Added

- **Optional two-step verification** with an authenticator app (TOTP, with a QR code) and single-use recovery codes. Password sign-in asks for a code once it is on; sign-in through an external provider follows the provider's policy. Turning it off or making new recovery codes needs a current code. An operator can reset it with `admin-cli user-mfa-reset`, which ends every session and MCP grant.
- **E-mail change confirmed from the new address.** The old address keeps working until the link is opened. Operators use `admin-cli user-set-email`, which leaves the new address unverified.
- **Recovery of Docs without a manager:** workspace owners and admins see their title and creator (not their content) and can name a manager, written to the audit log as `doc.manager_recovered`.
- **A `minio-setup` service** that makes the bucket and an app account limited to it.
- **CycloneDX SBOMs and a report-only container vulnerability scan** (`docker/scripts/supply-chain.sh`, a `supply-chain` CI job). Findings never fail the build.
- **Audit entries** for sign-ins, lockouts, session ends, password changes and sign-in method changes. Failed sign-ins for unknown addresses write nothing.

### Changed

- **An existing account accepts an invitation only while signed in to it.** A member invitation needs nothing more; an admin or owner invitation needs a recent sign-in. The invitation page no longer takes a password.
- **Credential changes end other access.**
  - A password change in the profile keeps this device, signs out the others and keeps MCP grants.
  - A reset by e-mail or by `admin-cli user-set-password` ends every session and MCP grant.
  - Open chat, Project and user sockets close when their session ends.
- **Removing someone from a workspace takes away their explicit access** there: Teams, direct Project roles, Groups, Doc shares (also as the last manager), security and channel auditor roles and private channels. Their own Docs, DMs, history and other workspaces stay.
- **Adding yourself to a Team, or accepting your own invitation into it, no longer makes you admin of a Project you did not already administer.** The Team page shows the Project roles a Team gives.
- **Compose containers drop capabilities, use `no-new-privileges` and, where they can, read-only root file systems.** core-api and web run as uid 10001. Build inputs and tool images are pinned (`cargo build --locked`). The web image uses Caddy 2.11.9, and the core-api image uses Debian trixie with current security updates.

### Fixed

- **Trashed Tickets:** their comments, children, activity and revisions are no longer readable, and Sprint reports no longer list them to people who are not Project admins. Sprint figures are unchanged.
- **Sign-in throttling** counts attempts before the password is checked, so parallel requests cannot get past it. The invitation page could be used to try passwords without a limit.
- **Uploads** are refused before their body is read when they cannot be finished, share a memory budget and time out when stalled. Socket messages, comments and descriptions have size bounds; existing documents stay readable.
- **External sign-in is bound to the browser that started it.** Outgoing requests (push, OAuth client metadata) refuse more internal address forms and proxies.
- **Search snippets** no longer show deleted comments. Doc comment attachments are visible to readers of the page. A channel auditor counts only while they are an active member.
- **`restore-check.sh`** refuses a scratch database that could be the source, and only drops one it created itself.

## 0.3.1

A maintenance release: search recovery and English matching, a restore rehearsal, and user and contributor documentation. Back up before you upgrade.

### Upgrading from 0.3.0, 0.2.2, 0.2.1 or 0.2.0

- No database migration, no API change and no new or changed setting. Check out `v0.3.1` and rebuild with the same `docker/.env` (see [Self-hosting](docs/self-hosting.md#from-v020-v021-v022-or-v030-to-v031)); `db-setup` finds the schema current.
- The search mapping version is now 2. On its first start core-api builds every search index again from PostgreSQL in the background; search keeps answering from the old indices until each new one is ready. Meanwhile OpenSearch needs room for the new index next to the current one (and a previous generation, if one is left from an earlier rebuild), and `admin-cli search-status` shows when every kind is `READY`.

### Added

- `docker/scripts/restore-rehearsal.sh`: a backup of the running Compose stack (PostgreSQL dump and file store archive from the same moment, with a manifest) and a rehearsal of restoring it into a second Compose project with mail, push and MCP switched off, then checking it. See [Self-hosting](docs/self-hosting.md#restore-rehearsal).
- User guides in English and Korean (`docs/user-guide.md`, `docs/user-guide.ko.md`), an entry point for API integrators (`docs/api.md`) and the release flow in `docs/development.md`.
- English word forms (`reports` and `reported`, `deploying` and `deployed`) now match in search through an additional light-stemming field (search mapping version 2; see Upgrading).

### Fixed

- Search after a restore or a lost search volume: when PostgreSQL named a live index that OpenSearch no longer had, `admin-cli search-reindex` failed with `search_alias_index_not_found_exception` and search found nothing for that kind. core-api now notices it (also when a write in the meantime made OpenSearch create an index of that name on the fly, without Penfii's mapping) and builds the kind again.
- A rebuild whose index under construction was lost halfway (OpenSearch lost its data, or the index was deleted) failed for ever with `search_count_mismatch`, because it resumed from a checkpoint into an empty index. It now starts over.

### Development

- Integration tests for search index recovery: a lost OpenSearch, a single lost index, an index made up by a write, and a rebuild lost halfway.
- End-to-end: `tests/search-quality.spec.ts` checks English word forms, Korean particles, an exact key, a project filter and an outsider in the real app. `tests/multi-user.spec.ts` follows the v0.3.0 Projects page (My projects by default, other Projects under All projects).

## 0.3.0

A feature release. Penfii is still early software: back up before you upgrade.

### Upgrading from 0.2.2, 0.2.1 or 0.2.0

- No database migration and no new or changed setting. Check out `v0.3.0` and rebuild with the same `docker/.env` (see [Self-hosting](docs/self-hosting.md#from-v020-v021-v022-or-v030-to-v031)); `db-setup` finds the schema current.
- An MCP client that sends a client credential to the token endpoint is now refused with `401 invalid_client` (see Fixed); before, the credential was ignored.
- A Ticket whose parent is archived can no longer be moved to a State that is not Completed or Canceled: the request is refused with `409 parent_archived`. Unarchive the parent first.

### Added

- Bulk archive from the Board and the Table: Board columns have a three-state check, the bar says how many of the chosen Tickets can really be archived and why the others cannot, and archiving asks first and can be undone. The bulk change `ARCHIVE` takes an optional `onlyFinished`; with it, a Ticket that is no longer Completed or Canceled when its turn comes is refused for that Ticket alone (`not_finished`), and the rest are archived. Without it the bulk archive behaves as before.
- A month calendar in the Project Timeline beside the Gantt. A due date is a flag on its day; the planned period is a named bar shown on request. Crowded days list the rest behind More, a phone gets a day-by-day list, and Tasks and Subtasks with neither a due date nor a drawable plan are listed under No date yet, following the same filter as the month. The calendar is a table with weekday headers and a full date for screen readers in every day cell.
- Gantt and Calendar share one day in the address (`date=YYYY-MM-DD`); switching keeps the place, and the Gantt writes back the day in its centre once it stops moving. An old `month=` link still opens its month.
- My projects (the default Projects page, favorites first), All projects with search and a participation filter, and All teams. A Project switcher on the Project name keeps the section; on a phone it shows as a chip.
- From a member card or a Team page, the Team can be found in the org chart. Member search keeps its text when going back.

### Changed

- The Work List is now the Table's compact density. Layout, density and columns are each person's own display, kept per account in this browser, and no longer mark a shared View as changed.
- The Projects navigation shows shortcuts and favorites instead of every Project and Team; the Teams navigation puts the org chart, all Teams and all members above the person's own Teams.
- A parent's panel and child list say how many of its children are open again after it was completed. Reopening a child never changes the parent.
- Creating a ticket keeps what was typed: closing the panel (Esc, Close, Cancel, Back) keeps a draft in this browser for 14 days, per person, Workspace, Project and where Create was opened, with "Reopen" in the notice; opening the same Create again restores it, with "Discard draft". Attachments are not kept, so closing with files attached asks first. A ticket made from a Project screen opens at once; one made from a parent or a chat message is a press away in a notice.
- The profile says what is not saved yet: changed fields are marked, a save bar counts them (fixed to the bottom of the screen on a phone), and leaving with changes asks "Keep editing / Discard and leave / Save and leave". A profile changed elsewhere (the status menu, a photo, another device) no longer replaces what is being typed; the same field changed on both sides shows both values, and Save reads the profile again first and does not overwrite a newer value silently.
- Deleting a document says what goes with it before Delete is enabled: the subpages deleted with it, the ones kept (and moved up) because they cannot be managed, and that a deleted document cannot be restored. Nothing is deleted when that cannot be checked or when the structure changed since; the result notice counts what was really deleted.
- The main chat column reads in a centred block at most 800px wide on wide screens, and the text typed in the composer starts where message text starts. A reader at the bottom stays there when a thread opens or the window narrows.
- A new channel's name is checked on Create and explained under the field in the screen's language; Create sends one request however often it is pressed, and an answer that did not arrive says the channel may exist instead of inviting a retry.
- Search with no results lists the conditions in effect with ways to remove them; changing the kind keeps the text and the Project state, also on a phone.

### Fixed

- Search in the All tab with `project:` or `team:` left out every ticket that has no channel (and every ticket of a Project without channels); the Tickets tab found them.
- An MCP client whose Client ID Metadata Document prefers a token endpoint authentication method Penfii lacks, but lists `none` among the ones it supports (ChatGPT: `private_key_jwt` preferred, `none` supported), was refused with "This application could not be identified". As the CIMD draft asks, the methods now come from `token_endpoint_auth_methods_supported` when it is present, Penfii picks `none` from them, and the client connects as a public client with PKCE. A document that leaves `none` out, whose singular method is not among its listed ones, that names a shared-secret method or holds `client_secret_expires_at`, both `jwks` and `jwks_uri`, or private key material is refused.
- A token request that authenticates the client (an `Authorization` header, `client_secret` or `client_assertion`) is answered `401 invalid_client`; every client here uses `none`. Before, the credential was ignored.
- A client refused at `/oauth/authorize` is logged (`WARN oauth client refused`) with the reason; before, the log showed only the `400`.
- A child of an archived parent could be reopened, leaving open work under an archived Ticket. Every path (State change, drag, bulk State) now refuses it with `parent_archived`, and the child's panel explains why and offers the parent's Unarchive to a Project admin.
- A Ticket reopened while a bulk archive of finished work was running could be archived anyway. The screens now send `onlyFinished`, and the server checks the State under the archive's own row lock.
- Changing a child seen only in its parent's child list did not refresh the parent's progress.

### Security

- `lettre` 0.11.24 (outgoing e-mail) fixes six advisories in 0.11.23: RUSTSEC-2026-0560 to 0565 (STARTTLS response injection, missing dot-stuffing, panics on some EHLO names and display names, a recipient address that could change, unbounded buffering of SMTP replies).

## 0.2.2

A fix release. Penfii is still early software: back up before you upgrade.

### Upgrading from 0.2.1 or 0.2.0

- No database migration and no new or changed setting. Check out `v0.2.2` and run `docker compose up -d --build` from `docker/` with the same `.env`. `db-setup` finds the schema current.

### Fixed

- The same bulk change sent twice at once (one `Idempotency-Key`) could answer a Ticket as failed (`idempotency_conflict`) although it was changed, once, as asked. The copy that comes second now answers with what the first recorded.

### Development

- An integration test of two first saves of one Draft at once expected both to be stored, but the older session is rightly refused when the newer one lands first; it failed now and then in CI.

## 0.2.1

A fix release. Penfii is still early software: back up before you upgrade.

### Upgrading from 0.2.0

- No database migration and no new or changed setting. Check out `v0.2.1` and run `docker compose up -d --build` from `docker/` with the same `.env`. `db-setup` finds the schema current.

### Fixed

- Creating or replacing an incoming webhook secret after the "Confirm it is you" step closed the webhook dialog, so the secret, shown only once, was lost. A dialog opened from inside another no longer closes its parent when it closes or when Escape is pressed.
- Revoking an incoming webhook or replacing its secret now asks first; both stop the current secret at once.
- A person removed from a Project (direct role removed, Team unlinked or its participation ended, removed from the Team) who read its channels only through that participation kept the channel open on screen, and messages written there were refused as "Not sent". Their sockets are now closed and their channel list read again, so the page says they no longer have access.
- An open Ticket did not show a change made while its Project's live connection was being opened (the Board beside it did). The first connection now reads the Project's open Tickets again.
- The header of a private Project channel counted and pictured the Project's members instead of the channel's.
- The chat sidebar's "Move to section" menu could run past the bottom of the window when the window became shorter while it was open.

### Development

- End-to-end tests for several people at once on Chromium, Firefox and WebKit (`tests/multi-user.spec.ts`, opt-in), and for invitations and password reset by e-mail, recovery, a Ticket's archive and trash, webhooks, the Web Push switch and the phone layout (`tests/release-flows.spec.ts`). See [Development](docs/development.md#end-to-end-tests-clientappse2e).
- The verification of this release: [docs/audits/v0.2.1-release-audit.md](https://github.com/penfii/penfii/blob/v0.2.1/docs/audits/v0.2.1-release-audit.md).

## 0.2.0

Penfii is still early software: the HTTP API, the database schema and the settings can change between 0.x releases. Back up before you upgrade.

### Upgrading from 0.1.0

- **A v0.1.0 database upgrades in place.** `0001_initial.sql` is the file v0.1.0 shipped, unchanged, and every schema and data change since is `0002_after_v0_1_0.sql`, applied by `admin-cli migrate` (the Compose `db-setup` service). It also removes the channel memberships of people who no longer take part in the channel's Project, and revokes all but the newest open invitation per e-mail address. A database made by a development build between v0.1.0 and this release (migration history `0001` to `0008`) cannot take this history and has to be recreated.
- **The database runs as two roles, and core-api no longer migrates.** The new one-shot `db-setup` service makes a schema owner and a runtime role (`admin-cli db-provision`) and applies the migrations (`admin-cli migrate`) before core-api starts; core-api and `admin-cli` connect as the runtime role and refuse to start on a schema behind the build. `docker/.env` needs `PENFII_DB_OWNER_PASSWORD` and `PENFII_DB_RUNTIME_PASSWORD`; for a v0.1.0 volume also set `PENFII_DB_OWNER_USER=penfii` and `PENFII_DB_OWNER_PASSWORD` to `POSTGRES_PASSWORD`. See [Self-hosting](docs/self-hosting.md#from-v010-to-v020).
- **Settings that cannot be read now stop the start.** Before, a value that was set but wrong was ignored or replaced by a default: a limit such as `PENFII_FILE_MAX_BYTES=100MB`, `PENFII_WEBHOOK_KEK`, the day counts of the trash and MCP retention, the MCP lifetimes, and `PENFII_REAUTH_WINDOW_SECONDS` became "not set", a `PENFII_MCP_DEFAULT_POLICY` that was not `read_only` or `closed` (a typo included) became `standard`, which allows writes, and a switch other than its one accepted spelling was off. core-api now refuses to start and names the variable. Empty values still count as not set. Check `docker/.env` (and any other environment) before updating; see [Configuration](docs/configuration.md#how-the-server-reads-its-settings).
- **Settings that belong together must be set together.** The four `PENFII_S3_*` settings, `PENFII_OPENSEARCH_USER` with `_PASSWORD`, and a sign-in provider's client id with its secret used to switch the feature off quietly when one was missing; now one without the others stops the start. A Microsoft provider that is multi-tenant and has no `PENFII_AUTH_MICROSOFT_ALLOWED_TENANTS`, and a generic OIDC provider listed without its issuer or pair, are refused too (they were skipped with a warning).
- **Switches take `1`/`true`/`yes`/`on` and `0`/`false`/`no`/`off`** in any case, everywhere (`PENFII_COOKIE_SECURE=true` now works); other words stop the start. An empty `PENFII_ALLOWED_ORIGINS` now means "not set" (the dev server origins), as for every other setting, instead of "no extra origin".
- **A JSON request body that names the same key twice in one object, anywhere in it (inside a free-form value too), is refused with `400 validation`.** The last one used to win silently. Handlers now read the body straight into their type, so the wording of a JSON error can differ (it may carry a line and column); the code and status are the same. The conversation commands (messages, reactions, read state), whose idempotency key is a hash of the body as sent, still read the body as a document, with the same refusal of a repeated key.
- `PENFII_DEV_RETURN_INVITE_TOKEN` is removed: the inviter always gets the invitation link.
- Channel access follows the current Project participation. A person who stops taking part in a Project (grant removed, Team unlinked or left) loses its channels, and taking part again restores none.

### Added

- Incoming webhooks that post into a channel as an integration actor, with a URL secret or an HMAC signature (`PENFII_WEBHOOK_KEK` for the signature mode).
- Ticket archive, archiving a Sprint's finished work when the Sprint is completed (now or at a chosen time), bulk archive and trash on the Board, and an automatic trash purge (`PENFII_TRASH_RETENTION_DAYS`, off by default).
- Optional e-mail (`PENFII_SMTP_*`): invitation links are mailed, and people reset a forgotten password from the login page. One open invitation per address; inviting again issues a new link.
- Web Push (`PENFII_VAPID_*`, `admin-cli vapid-keys`): mentions, direct messages, replies in followed threads, Task assignments and due reminders reach the browser while Penfii is closed. The push settings show each device's last delivery.
- A phone layout (640 px and below) with tabs, sheets, and a list view of Work with bulk changes.
- Recovery for a Project without an active admin and a private channel without an active manager; removing a member or disabling an account warns which ones lose their last one.
- Private channel management for Project admins without reading the channel.
- `admin-cli`: `db-provision`, `migrate`, `vapid-keys`, `create-user` into an existing workspace, `workspace-list`, `workspace-add-member`, `workspace-set-role`. Passwords are read from a hidden prompt or `--password-stdin`.
- `docker/scripts/restore-check.sh`, a restore check against a scratch server, and backup/restore notes for the two roles.

### Changed

- `/readyz` also reports the event consumers' backlog (`checks.workers`, `receipts`) and is `degraded` when a delivery waits more than 5 minutes or is `DEAD`; the status code stays `200`. A panic in a background worker's loop ends core-api so the container is restarted; a panic inside one event or pass is that unit's failure (see [Operations](docs/operations.md#background-workers)).
- Board sockets now carry archive, trash, restore and purge of a ticket and a Sprint's archive; a request handler that panics answers `500 internal`.
- A lock, deadlock or pool timeout is answered `503 db_unavailable` instead of `500 internal`.
- One result notice (with Undo where it applies) for every flow; a reworked ticket panel; Administration split into pages; save states and Retry for documents.
- Ticket descriptions use the documents editor (slash menu, mentions, references).
- Offline, the web app only reads: no write is queued or replayed.
- The first load of the web app is about 0.7 MB instead of 1.6 MB.

### Fixed

- Transactions hold only database work; uploaded files are deleted after the commit through the outbox, never inside a transaction.
- External event consumers are fenced by their lease, so a stale worker cannot overwrite a newer result.
- Push subscriptions on Safari and Home Screen apps are no longer ended by the browser after notifications that were not shown.
- Focus, IME Enter and dialog fixes in the web app.

## 0.1.0

The first public release. Penfii is early software: the HTTP API, the database schema and the settings can still change between 0.x releases, and there is no tested upgrade path. See [Known limitations](docs/known-limitations.md).

Included: chat, projects and tickets, docs, search (OpenSearch with `nori`), the attention features (Inbox, Watch, Later, Reminders), password and external sign-in, the optional MCP gateway, administration and the `admin-cli` operator tool, and a Docker Compose self-hosting stack (PostgreSQL 17). See the [README](README.md) for what each covers.
