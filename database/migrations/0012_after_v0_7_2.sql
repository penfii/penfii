-- Every schema change after v0.7.2, as one file. It deletes no data.

-- ===== v0.8.0 · push subscriptions belong to a sign-in (PFI-254) =====

-- A Web Push subscription remembers the web session that registered it, so that ending that session
-- (signing out, revoking a device, a changed password) also ends the notifications to that browser.
-- ON DELETE SET NULL, never CASCADE: the retention sweep deletes the rows of sessions that are long
-- over, and a session that only expired keeps its subscription.
ALTER TABLE penfii.push_subscriptions
    ADD COLUMN session_id uuid REFERENCES penfii.sessions(id) ON DELETE SET NULL;

CREATE INDEX push_subscriptions_session_idx ON penfii.push_subscriptions(session_id);

-- ===== v0.8.0 · operator records (PFI-235) =====

-- The last result of each operator job (PFI-235): scripts/backup-run.sh writes `backup` and `backup_rehearsal`,
-- `admin-cli files-verify` writes `files_verify`, and `admin-cli doctor` reads them. One row per job; no paths.
CREATE TABLE penfii.operator_records (
    kind text PRIMARY KEY CHECK (kind IN ('backup', 'backup_rehearsal', 'files_verify')),
    ok boolean NOT NULL,
    finished_at timestamptz NOT NULL,
    last_ok_at timestamptz,
    detail jsonb NOT NULL DEFAULT '{}'
);

-- ===== v0.8.0 · indexes of foreign keys to content (PFI-254) =====

-- Indexes for foreign keys that had none. Without one, deleting a referenced row scans the whole referencing table,
-- once per row: deleting a channel of 100,000 messages did not finish within minutes. Partial where the column may be
-- empty, so that rows that reference nothing cost nothing. It changes no data.
CREATE INDEX messages_reply_to_idx ON penfii.messages(reply_to_id) WHERE reply_to_id IS NOT NULL;
CREATE INDEX conversation_changes_message_idx ON penfii.conversation_changes(message_id);
CREATE INDEX ticket_comments_reply_to_idx ON penfii.ticket_comments(reply_to_id) WHERE reply_to_id IS NOT NULL;
CREATE INDEX tickets_parent_idx ON penfii.tickets(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX ticket_origins_conversation_idx ON penfii.ticket_origins(conversation_id);
CREATE INDEX project_ticket_changes_ticket_idx ON penfii.project_ticket_changes(ticket_id);
CREATE INDEX sprint_assignments_ticket_idx ON penfii.sprint_assignments(ticket_id);
CREATE INDEX sprint_baseline_tickets_ticket_idx ON penfii.sprint_baseline_tickets(ticket_id);
CREATE INDEX dependency_waiver_history_predecessor_idx ON penfii.dependency_waiver_history(predecessor_id);
CREATE INDEX dependency_waiver_history_successor_idx ON penfii.dependency_waiver_history(successor_id);
CREATE INDEX doc_version_files_by_file_idx ON penfii.doc_version_files(file_id);

-- ===== v0.8.0 · indexes for erasing what Automation kept (PFI-232) =====

-- A permanent deletion looks for what Automation kept of the things that go (`erasure`): notifications that carry
-- their text or a channel's name, and the runs that read them. These indexes keep that search from reading the whole
-- event history and every recorded run.
-- Only the two kinds of Automation notice carry such text, so no other event pays for this index.
CREATE INDEX domain_events_automation_notice_idx ON penfii.domain_events(workspace_id)
    WHERE event_kind IN ('automation.notice', 'automation.rule_suspended');
CREATE INDEX automation_runs_event_idx ON penfii.automation_runs(event_id) WHERE event_id IS NOT NULL;
CREATE INDEX automation_run_steps_key_idx ON penfii.automation_run_steps(idempotency_key);
CREATE INDEX automation_run_steps_ticket_idx ON penfii.automation_run_steps(target_ticket_id)
    WHERE target_ticket_id IS NOT NULL;
CREATE INDEX automation_run_steps_sources_idx ON penfii.automation_run_steps USING gin (source_ticket_ids);
