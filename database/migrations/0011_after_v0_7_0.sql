-- Every schema and data change after v0.7.0, as one file. It deletes no data.

-- ===== v0.7.1 · MCP policy version (PFI-210) =====

-- A save of the MCP policy can name the version it was made from, so that two administrators do not overwrite each
-- other's change without knowing. A Workspace with no row is at version 0; a stored row starts at 1.
ALTER TABLE penfii.workspace_mcp_policy ADD COLUMN version bigint DEFAULT 1 NOT NULL;

-- ===== v0.7.1 · event delivery claims (PFI-219) =====

-- A consumer's claim reads only the rows it takes, in `seq` order, however long the history or the queue.
-- `seq` is the event's, copied to the receipt. `waiting` marks a failed receipt whose backoff has not passed, so that
-- it is not in the claim index; the claim puts it back when `available_at` comes. DONE rows keep `seq` NULL.
ALTER TABLE penfii.consumer_receipts
    ADD COLUMN seq bigint,
    ADD COLUMN waiting boolean DEFAULT false NOT NULL;

UPDATE penfii.consumer_receipts r
SET seq = e.seq, waiting = (r.state = 'PENDING' AND r.available_at > now())
FROM penfii.domain_events e
WHERE e.event_id = r.event_id AND r.state <> 'DONE';

ALTER TABLE penfii.consumer_receipts
    ADD CONSTRAINT consumer_receipts_seq_check CHECK (state = 'DONE' OR seq IS NOT NULL);

CREATE INDEX consumer_receipts_claim_idx ON penfii.consumer_receipts USING btree (consumer, seq)
    WHERE (state = 'PENDING' AND NOT waiting);
CREATE INDEX consumer_receipts_waiting_idx ON penfii.consumer_receipts USING btree (consumer, available_at)
    WHERE waiting;
CREATE INDEX consumer_receipts_lease_idx ON penfii.consumer_receipts USING btree (consumer, lease_until)
    WHERE (state = 'RUNNING');
-- No claim reads this any more: the queries that looked for unfinished receipts name the predicates of the three
-- partial indexes above instead. A receipt is in at most one of the three (only a PENDING one is ever `waiting`), and
-- a DONE receipt in none.
DROP INDEX penfii.consumer_receipts_work_idx;

-- ===== v0.7.1 · deliveries held back during a search outage (PFI-214) =====

-- Since when a delivery that was given back without an attempt has waited. `available_at` is pushed back so
-- that it does not stay at the head of the queue; this keeps its true age.
ALTER TABLE penfii.consumer_receipts
    ADD COLUMN held_since timestamp with time zone;

-- ===== v0.7.1 · unread counts and channel visibility (PFI-220) =====

-- Unread counts read one range per conversation, from the person's read position, without visiting the rows that
-- cannot count (replies and deleted messages). author_id is carried so the range is answered from the index.
CREATE INDEX messages_unread_idx ON penfii.messages (conversation_id, stream_seq) INCLUDE (author_id)
    WHERE thread_root_id IS NULL AND deleted_at IS NULL;

-- Who takes part in a Project, as rows: the set form of the rule of penfii.in_share_scope (0009), for a listing that
-- asks about many channels at once and would otherwise call the function for each. The function stays as it is: over
-- this view it would be slower for every caller. A change of the rule changes both (the tests compare them).
CREATE VIEW penfii.project_participants AS
    SELECT p.id AS project_id, x.user_id
    FROM penfii.projects p
    JOIN (
        SELECT g.project_id, g.user_id FROM penfii.project_user_grants g
        UNION ALL
        SELECT pt.project_id, tm.user_id FROM penfii.project_teams pt
            JOIN penfii.team_members tm ON tm.team_id = pt.team_id WHERE pt.access_role IS NOT NULL
        UNION ALL
        SELECT pg.project_id, gm.user_id FROM penfii.project_group_grants pg
            JOIN penfii.groups gr ON gr.id = pg.group_id AND gr.deleted_at IS NULL
            JOIN penfii.group_members gm ON gm.group_id = gr.id
        UNION ALL
        SELECT pg.project_id, tm.user_id FROM penfii.project_group_grants pg
            JOIN penfii.groups gr ON gr.id = pg.group_id AND gr.deleted_at IS NULL
            JOIN penfii.team_members tm ON tm.team_id = gr.system_team_id
    ) x ON x.project_id = p.id
    WHERE p.trashed_at IS NULL;
