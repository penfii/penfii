-- Every schema change after v0.8.0, as one file.

-- ===== v0.9.0 · take the tables first (PFI-323) =====

-- `docker compose up -d` runs this while the core-api of v0.8.0 still works. Everything below is one transaction that keeps
-- each table until its end, so without this it could hold the history and wait for `projects` while a Ticket write holds its
-- Project and waits for the history: a deadlock. Here it takes all of them before it changes anything, in the order of a
-- Ticket write and a Doc save. No order fits every writer (a new Ticket that links a Doc takes its Project and then the page,
-- a Doc that moves into a Project takes the page and then the Project), so it never waits long while it holds some: at most 100 ms for each of the nine, less than the second after which PostgreSQL
-- looks for a deadlock and could end the server's write. Then it lets go of all of them and tries again. An autovacuum gives
-- way only to a lock that has waited that second, so every fifth try first waits for each table alone, holding no other.
-- `files` and `users` stay readable: only foreign keys to them are added.
DO $$
DECLARE
    before text := current_setting('lock_timeout');
    started timestamptz := clock_timestamp();
    try integer := 0;
    alone text;
BEGIN
    LOOP
        try := try + 1;
        IF try % 5 = 0 THEN
            FOREACH alone IN ARRAY ARRAY['projects', 'doc_pages', 'doc_versions', 'ticket_revisions', 'activity_entries',
                'outbox', 'oauth_tokens', 'files', 'users'] LOOP
                BEGIN
                    PERFORM set_config('lock_timeout', '1500ms', true);
                    EXECUTE format('LOCK TABLE penfii.%I IN ACCESS EXCLUSIVE MODE', alone);
                    RAISE lock_not_available;  -- got it: the end of this block lets go of it
                EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
                    NULL;
                END;
            END LOOP;
        END IF;
        BEGIN
            PERFORM set_config('lock_timeout', '100ms', true);
            LOCK TABLE penfii.projects, penfii.doc_pages, penfii.doc_versions, penfii.ticket_revisions,
                penfii.activity_entries, penfii.outbox, penfii.oauth_tokens IN ACCESS EXCLUSIVE MODE;
            LOCK TABLE penfii.files, penfii.users IN SHARE ROW EXCLUSIVE MODE;
            EXIT;
        EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
            IF clock_timestamp() > started + interval '2 minutes' THEN
                RAISE EXCEPTION 'the tables are in use all the time: stop core-api, then run this again (nothing was changed)';
            END IF;
            PERFORM pg_sleep(0.05);
        END;
    END LOOP;
    PERFORM set_config('lock_timeout', before, true);
END $$;

-- ===== v0.9.0 · history keeps the name of the AI app (PFI-356) =====

-- PFI-356: history keeps the name of the AI app a change was made through. Until now it was looked up in the MCP call
-- log on every read, so it was gone when the log row expired, and it changed when the app renamed itself. NULL: the
-- change was not made through an app, or its name could no longer be told.
ALTER TABLE penfii.doc_versions ADD COLUMN via text;
ALTER TABLE penfii.ticket_revisions ADD COLUMN via text;
ALTER TABLE penfii.activity_entries ADD COLUMN via text;

-- The names that can still be told. A row's command id is the id of the MCP call that wrote it.
UPDATE penfii.ticket_revisions r SET via = c.client_name
    FROM penfii.mcp_call_log l JOIN penfii.oauth_clients c ON c.id = l.client_pk
    WHERE l.id = r.command_id;
UPDATE penfii.activity_entries a SET via = c.client_name
    FROM penfii.mcp_call_log l JOIN penfii.oauth_clients c ON c.id = l.client_pk
    WHERE l.id = a.command_id;

-- Rows of v0.4.0 have a command id of their own; its calls logged the Ticket and the revision they wrote, or the comment.
-- `at` is when the call was logged, right after it ended, and a row's time is when the transaction that wrote it began:
-- both PostgreSQL's clock. So the call that made a row began before that time and was logged after it. The second covers
-- the way from the end of the call to its log row. The call is the same person's. An app is named only when no call of
-- another one fits: a wrong name is worse than none.
UPDATE penfii.ticket_revisions r SET via = made.client_name
    FROM (SELECT r.ticket_id, r.revision_no, min(c.client_name) AS client_name
          FROM (SELECT CASE WHEN resource_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN resource_id::uuid END AS ticket_id,
                       resource_revision, user_id, client_pk, at, duration_ms
                FROM penfii.mcp_call_log
                WHERE outcome = 'ok' AND resource_type = 'ticket' AND resource_revision IS NOT NULL) l
          JOIN penfii.oauth_clients c ON c.id = l.client_pk
          JOIN penfii.ticket_revisions r ON r.ticket_id = l.ticket_id AND r.revision_no = l.resource_revision
          WHERE r.via IS NULL AND r.actor_user_id = l.user_id
            AND r.recorded_at BETWEEN l.at - make_interval(secs => l.duration_ms / 1000.0 + 1) AND l.at
          GROUP BY r.ticket_id, r.revision_no
          HAVING count(DISTINCT l.client_pk) = 1) made
    WHERE r.ticket_id = made.ticket_id AND r.revision_no = made.revision_no;
UPDATE penfii.activity_entries a SET via = made.client_name
    FROM (SELECT a.id, min(c.client_name) AS client_name
          FROM (SELECT CASE WHEN resource_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN resource_id::uuid END AS ticket_id,
                       resource_revision, user_id, client_pk, at, duration_ms
                FROM penfii.mcp_call_log
                WHERE outcome = 'ok' AND resource_type = 'ticket' AND resource_revision IS NOT NULL) l
          JOIN penfii.oauth_clients c ON c.id = l.client_pk
          JOIN penfii.activity_entries a ON a.ticket_id = l.ticket_id AND a.ticket_revision_no = l.resource_revision
          WHERE a.via IS NULL AND a.actor_user_id = l.user_id
            AND a.occurred_at BETWEEN l.at - make_interval(secs => l.duration_ms / 1000.0 + 1) AND l.at
            AND a.activity_kind NOT IN ('ticket.commented', 'ticket.dependency_added', 'ticket.dependency_removed',
                'ticket.dependency_waived', 'ticket.dependency_restored', 'ticket.related_added', 'ticket.related_removed',
                'ticket.sprint_changed', 'ticket.milestones_changed')
          GROUP BY a.id
          HAVING count(DISTINCT l.client_pk) = 1) made
    WHERE a.id = made.id;
UPDATE penfii.activity_entries a SET via = made.client_name
    FROM (SELECT a.id, min(c.client_name) AS client_name
          FROM penfii.mcp_call_log l
          JOIN penfii.oauth_clients c ON c.id = l.client_pk
          JOIN penfii.activity_entries a ON a.data->>'commentId' = l.resource_id
          WHERE l.outcome = 'ok' AND l.resource_type = 'ticket_comment' AND l.operation = 'ticket.comment'
            AND a.via IS NULL AND a.activity_kind = 'ticket.commented' AND a.actor_user_id = l.user_id
            AND a.occurred_at BETWEEN l.at - make_interval(secs => l.duration_ms / 1000.0 + 1) AND l.at
          GROUP BY a.id
          HAVING count(DISTINCT l.client_pk) = 1) made
    WHERE a.id = made.id;

-- A Version is never changed; its app name is filled here once, from the event that made it.
ALTER TABLE penfii.doc_versions DISABLE TRIGGER doc_versions_immutable;
UPDATE penfii.doc_versions v SET via = c.client_name
    FROM penfii.domain_events d
    JOIN penfii.mcp_call_log l ON l.id = d.command_id
    JOIN penfii.oauth_clients c ON c.id = l.client_pk
    WHERE d.target_kind = 'DOC' AND d.event_kind = 'doc.version_created'
      AND d.target_id = v.page_id AND (d.facts->>'versionNo')::bigint = v.version_no;
ALTER TABLE penfii.doc_versions ENABLE TRIGGER doc_versions_immutable;

-- ===== v0.9.0 · the event fan-out reads only what waits (PFI-292) =====

-- The fan-out's claim reads only the rows it takes (PFI-292). It took the oldest events by joining `outbox` with
-- `domain_events` in `seq` order, and with more than 1,000 events waiting that walked the history from its first event.
-- `seq` is the event's, copied to its outbox row. Only the rows still to be fanned out get it here: nothing reads it on a
-- dispatched one, and those go after 30 days.
ALTER TABLE penfii.outbox ADD COLUMN seq bigint;

UPDATE penfii.outbox o
SET seq = e.seq
FROM penfii.domain_events e
WHERE e.event_id = o.event_id AND o.dispatched_at IS NULL;

-- A row without `seq` comes first: a v0.8.0 server that is still running while this is applied writes such rows, and
-- they are older than everything the new server writes.
CREATE INDEX outbox_claim_idx ON penfii.outbox USING btree (seq NULLS FIRST) WHERE (dispatched_at IS NULL);
-- No query needs this one any more: those that count the waiting rows or look for the oldest find them in the index
-- above. Every event wrote an entry into it, and the claim now has one index to choose from.
DROP INDEX penfii.outbox_pending_idx;

-- ===== v0.9.0 · the floor of the change numbers (PFI-294) =====

-- The lowest change number a reader of a Project's changes may continue from (PFI-294).
-- The numbers of `project_ticket_changes` are the largest one so far plus one, so deleting the newest row gave its number
-- to a later change and a reader skipped that change without knowing. Only the permanent deletion of another Project and
-- `admin-cli after-restore` write this: numbers go on above it, and a reader that is behind it reads the Project again.
ALTER TABLE penfii.projects ADD COLUMN change_floor bigint DEFAULT 0 NOT NULL;

-- ===== v0.9.0 · automatic records of Docs (PFI-355) =====

-- PFI-355: automatic records of Doc pages. A save keeps what it is about to replace, when somebody else (a person or an
-- AI app) wrote it or the writer's run of saves is ten minutes old. They are not Versions: only editors read them, and
-- they expire or are deleted one at a time.

-- One row: how long records are kept, which core-api writes from PENFII_DOC_RECORD_RETENTION_DAYS when it starts
-- (0: for ever), and since when there are any.
CREATE TABLE penfii.doc_record_policy (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    recording_since timestamptz NOT NULL DEFAULT now(),
    retention_days integer NOT NULL DEFAULT 90 CHECK (retention_days >= 0)
);
INSERT INTO penfii.doc_record_policy DEFAULT VALUES;

-- Who wrote the saved text, besides updated_by: the AI app, and when the run of saves by that pair began. NULL run:
-- saved before this release, so the next change keeps it.
ALTER TABLE penfii.doc_pages ADD COLUMN content_via text;
ALTER TABLE penfii.doc_pages ADD COLUMN content_run_started_at timestamptz;

-- A record is written once. The only change is its deletion, which empties it and leaves its place, so that the
-- deletion can be listed and applied again to a restored backup.
CREATE TABLE penfii.doc_records (
    id uuid PRIMARY KEY,
    page_id uuid NOT NULL REFERENCES penfii.doc_pages (id),
    title text,
    content_md text,
    content_hash text,
    source_revision_no bigint NOT NULL,
    written_by uuid REFERENCES penfii.users (id),
    written_via text,
    written_at timestamptz NOT NULL,
    replaced_by uuid NOT NULL REFERENCES penfii.users (id),
    replaced_via text,
    replaced_at timestamptz NOT NULL,
    reason text NOT NULL CHECK (reason IN ('writer', 'interval', 'title')),
    deleted_at timestamptz,
    deleted_by uuid REFERENCES penfii.users (id),
    CONSTRAINT doc_records_deleted_is_empty CHECK (
        (deleted_at IS NULL AND title IS NOT NULL AND content_md IS NOT NULL AND content_hash IS NOT NULL)
        OR (deleted_at IS NOT NULL AND title IS NULL AND content_md IS NULL AND content_hash IS NULL))
);
CREATE INDEX doc_records_page_idx ON penfii.doc_records (page_id, replaced_at DESC, id DESC);
CREATE INDEX doc_records_expiry_idx ON penfii.doc_records (replaced_at) WHERE deleted_at IS NULL;

-- The files a record names stay while it does; they are read through it by editors only.
CREATE TABLE penfii.doc_record_files (
    record_id uuid NOT NULL REFERENCES penfii.doc_records (id) ON DELETE CASCADE,
    file_id uuid NOT NULL REFERENCES penfii.files (id),
    PRIMARY KEY (record_id, file_id)
);
CREATE INDEX doc_record_files_file_idx ON penfii.doc_record_files (file_id);

-- The records that can be seen: neither deleted nor past the retention period, whether or not the clean-up has run.
CREATE VIEW penfii.live_doc_records AS
    SELECT r.* FROM penfii.doc_records r, penfii.doc_record_policy p
    WHERE r.deleted_at IS NULL
      AND (p.retention_days = 0 OR r.replaced_at > clock_timestamp() - make_interval(days => p.retention_days));

-- ===== v0.9.0 · how a Doc Version came to be (PFI-348) =====

-- PFI-348: how a Doc Version came to be. 'manual': a person or an app chose Create Version. 'beforeRestore': a restore
-- kept the page as it was. NULL: made before this column, when the two could not be told apart; nothing is guessed, and
-- the rows are never changed (`doc_versions` refuses UPDATE).
ALTER TABLE penfii.doc_versions
    ADD COLUMN origin text CONSTRAINT doc_versions_origin CHECK (origin IN ('manual', 'beforeRestore'));

-- ===== v0.9.0 · a refresh sent twice gets the same answer (PFI-365) =====

-- An AI app that sends one refresh token twice at once, or again because the answer got lost, gets the same answer once
-- more instead of losing its connection. The answer is kept in the memory of core-api for seconds; tokens stay hashes here.
-- How many rotations in a row, up to the one that made this refresh token, were answered more than once. A stolen token
-- used beside the app's repeats every rotation, so a long run ends the connection. 0: this one was not repeated.
ALTER TABLE penfii.oauth_tokens ADD COLUMN replay_run integer DEFAULT 0 NOT NULL;
