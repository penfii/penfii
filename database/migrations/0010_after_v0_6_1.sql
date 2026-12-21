-- Every schema and data change after v0.6.1, as one file.

-- ===== v0.7.0 · lifecycle (PFI-170, PFI-195) =====

-- The Workspace setting of the automatic clean-up of the trash of Projects and channels.
--
-- A Workspace has no row until an owner or admin saves the setting, and no row means off: an upgrade never turns the
-- automatic permanent deletion on by itself, and no existing Workspace is given one here. Turning it on is a decision of the
-- Workspace's owners and admins (`space_cleanup_enabled`), and the period is theirs too (default 30 days). The ticket
-- retention (`PENFII_TRASH_RETENTION_DAYS`) is an operator's setting of the server and is not written or read here.
--
-- `version` makes a save a compare-and-set (a stale save is refused, the page reads again). The `last_run_*` columns are the
-- summary of the last pass of the clean-up job for the Workspace, shown on the settings page.
CREATE TABLE penfii.workspace_trash_settings (
    workspace_id uuid NOT NULL,
    space_cleanup_enabled boolean DEFAULT false NOT NULL,
    space_cleanup_days integer DEFAULT 30 NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    updated_by uuid,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_run_at timestamp with time zone,
    last_run_purged integer,
    last_run_held integer,
    last_run_failed integer,
    CONSTRAINT workspace_trash_settings_pkey PRIMARY KEY (workspace_id),
    CONSTRAINT workspace_trash_settings_days_chk CHECK (space_cleanup_days BETWEEN 1 AND 3650),
    CONSTRAINT workspace_trash_settings_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES penfii.workspaces(id),
    CONSTRAINT workspace_trash_settings_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES penfii.users(id)
);

-- The ticket prefix of a Project that was deleted for good is never given to another Project of the Workspace: a key such
-- as `PEN-12` that somebody wrote down, linked or printed must not one day name other work. The row stays when the Project
-- row is gone. It holds no name and no content.
CREATE TABLE penfii.retired_project_prefixes (
    workspace_id uuid NOT NULL,
    ticket_prefix text NOT NULL,
    retired_at timestamp with time zone DEFAULT now() NOT NULL,
    retired_by uuid,
    automatic boolean DEFAULT false NOT NULL,
    CONSTRAINT retired_project_prefixes_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES penfii.workspaces(id),
    CONSTRAINT retired_project_prefixes_retired_by_fkey FOREIGN KEY (retired_by) REFERENCES penfii.users(id)
);
CREATE UNIQUE INDEX retired_project_prefixes_ci_idx
    ON penfii.retired_project_prefixes USING btree (workspace_id, lower(ticket_prefix));

-- A new Project takes no retired prefix. It fails like a prefix that is in use (the same unique-index violation the Project
-- creation already maps to `ticket_prefix_taken`), so the web app, the API and MCP answer it the same way and a race cannot
-- get around it.
CREATE FUNCTION penfii.refuse_retired_prefix() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM penfii.retired_project_prefixes r
               WHERE r.workspace_id = NEW.workspace_id AND lower(r.ticket_prefix) = lower(NEW.ticket_prefix)) THEN
        RAISE EXCEPTION 'the ticket prefix was retired with a deleted Project'
            USING ERRCODE = '23505', CONSTRAINT = 'projects_ticket_prefix_ci_idx';
    END IF;
    RETURN NEW;
END
$$;

CREATE TRIGGER retired_prefix_guard BEFORE INSERT OR UPDATE OF ticket_prefix ON penfii.projects
    FOR EACH ROW EXECUTE FUNCTION penfii.refuse_retired_prefix();

-- The permanent deletion of a Project writes into the Project it deletes, and the Project is in the trash, where the write
-- guard of migration 0009 refuses every write. The deletion names the Project it is deleting in a setting that lives to the
-- end of its own transaction (`set_config(..., true)`), and the guard lets that one Project through. Nothing else sets it: no
-- request, row or other session can, and the setting is gone at COMMIT or ROLLBACK. The lock the guard takes is the same.
CREATE OR REPLACE FUNCTION penfii.require_project_writable(p_project uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
    archived timestamp with time zone;
    trashed timestamp with time zone;
BEGIN
    IF p_project IS NULL THEN
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock_shared(penfii.project_state_key(p_project));
    IF current_setting('penfii.purging_project', true) = p_project::text THEN
        RETURN;
    END IF;
    SELECT p.archived_at, p.trashed_at INTO archived, trashed FROM penfii.projects p WHERE p.id = p_project;
    IF trashed IS NOT NULL THEN
        RAISE EXCEPTION 'the Project is in the trash' USING ERRCODE = 'PA410';
    ELSIF archived IS NOT NULL THEN
        RAISE EXCEPTION 'the Project is archived' USING ERRCODE = 'PA409';
    END IF;
END
$$;

-- ===== v0.7.0 · planning (PFI-190, PFI-191) =====

-- A removed Sprint disappears from planning, but old carried-work and baseline records retain their source.
ALTER TABLE penfii.sprints ADD COLUMN deleted_at timestamptz;
ALTER TABLE penfii.sprints ADD CONSTRAINT sprints_deletable_state
    CHECK (deleted_at IS NULL OR state IN ('PLANNED', 'CANCELED'));

-- ===== v0.7.0 · Doc trash (PFI-193) =====

-- Doc trash, restore and purge (PFI-193).
--
-- A Doc page that was deleted already stays in the table with `deleted_at` set; nothing read it again. `deleted_at` is
-- now the moment the page went to the trash. A page stays there until a person with the right restores it or erases
-- it for good (there is no automatic cleanup of Docs). This file adds what restore and purge need:
--
--   * `trashed_by`      who moved it (the person named on the trash row; NULL for a page deleted before this file and
--                       whose event does not name anyone).
--   * `trash_batch_id`  the pages one delete moved together (the page and the pages below it that the person could
--                       manage). A restore brings back the eligible pages of the same batch as one subtree; a page in
--                       the trash from another delete stays there. NULL means a page that stands alone.
--   * `purged_at/by`    the page was erased for good. The row stays as an empty marker (its children, the audit log and
--                       the foreign keys point at it); its text, Versions, comments, collaboration state and list
--                       entries are removed by the purge, and it is not shown anywhere.
--
-- Rows touched by the backfill: the pages with `deleted_at IS NOT NULL` (the trash of this installation, normally a
-- small number); each is updated once, by primary key.

ALTER TABLE penfii.doc_pages
    ADD COLUMN trashed_by uuid,
    ADD COLUMN trash_batch_id uuid,
    ADD COLUMN purged_at timestamp with time zone,
    ADD COLUMN purged_by uuid;

ALTER TABLE penfii.doc_pages
    ADD CONSTRAINT doc_pages_trashed_by_fkey FOREIGN KEY (trashed_by) REFERENCES penfii.users(id),
    ADD CONSTRAINT doc_pages_purged_by_fkey FOREIGN KEY (purged_by) REFERENCES penfii.users(id),
    ADD CONSTRAINT doc_pages_purged_chk CHECK (purged_at IS NULL OR deleted_at IS NOT NULL);

-- Pages deleted before this file: a delete is one transaction, so its pages share one `deleted_at`, and the Workspace's
-- tree lock allowed one tree edit at a time. Pages of one Workspace with the same `deleted_at` are one batch.
WITH batches AS (
    SELECT workspace_id, deleted_at, gen_random_uuid() AS batch_id
      FROM penfii.doc_pages
     WHERE deleted_at IS NOT NULL
     GROUP BY workspace_id, deleted_at
)
UPDATE penfii.doc_pages p
   SET trash_batch_id = b.batch_id
  FROM batches b
 WHERE p.workspace_id = b.workspace_id AND p.deleted_at = b.deleted_at;

UPDATE penfii.doc_pages p
   SET trashed_by = e.actor_user_id
  FROM (SELECT DISTINCT ON (target_id) target_id, actor_user_id
          FROM penfii.domain_events
         WHERE target_kind = 'DOC' AND event_kind = 'doc.deleted' AND actor_user_id IS NOT NULL
         ORDER BY target_id, seq DESC) e
 WHERE p.id = e.target_id AND p.deleted_at IS NOT NULL;

-- The pages of one batch were moved by one person: a page without its own event takes the person of its batch.
UPDATE penfii.doc_pages p
   SET trashed_by = b.person
  FROM (SELECT trash_batch_id, (array_agg(trashed_by) FILTER (WHERE trashed_by IS NOT NULL))[1] AS person
          FROM penfii.doc_pages
         WHERE trash_batch_id IS NOT NULL
         GROUP BY trash_batch_id) b
 WHERE p.trash_batch_id = b.trash_batch_id AND p.trashed_by IS NULL AND b.person IS NOT NULL;

-- The trash list of a Workspace, newest first, and the pages of one batch.
CREATE INDEX doc_pages_trash_idx ON penfii.doc_pages USING btree (workspace_id, deleted_at DESC, id)
    WHERE (deleted_at IS NOT NULL AND purged_at IS NULL);
CREATE INDEX doc_pages_trash_batch_idx ON penfii.doc_pages USING btree (trash_batch_id)
    WHERE (trash_batch_id IS NOT NULL);

-- A Version is never changed or removed, except that erasing its page for good removes it with the page: the page row is
-- marked `purged_at` first, and only then may its Versions be deleted. An update, and a delete while the page is
-- live or only in the trash, stay refused. (The branch that fills `content_md` of a converted row is the one of 0008.)
CREATE OR REPLACE FUNCTION penfii.doc_versions_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.content_md IS NULL AND NEW.content_md IS NOT NULL
       AND (to_jsonb(NEW) - 'content_md' - 'content_hash' - 'content_schema_version')
         = (to_jsonb(OLD) - 'content_md' - 'content_hash' - 'content_schema_version') THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'DELETE'
       AND EXISTS (SELECT 1 FROM penfii.doc_pages WHERE id = OLD.page_id AND purged_at IS NOT NULL) THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'doc_versions rows are immutable';
END;
$$;

-- ===== v0.7.0 · automation target archived (PFI-178) =====
-- PFI-178: a rule that stopped because a channel it writes to was archived or put in the trash says so, with its own reason
-- and the channel, instead of APPROVAL_LOST (the approver kept the authority).
ALTER TABLE penfii.automation_rules DROP CONSTRAINT automation_rules_suspended_chk;
ALTER TABLE penfii.automation_rules ADD CONSTRAINT automation_rules_suspended_chk CHECK (
    suspended_reason IS NULL OR suspended_reason IN ('APPROVAL_LOST', 'TARGET_ARCHIVED', 'REPEATED_FAILURES', 'SCOPE_INVALID', 'TRANSITION_REMOVED'));
ALTER TABLE penfii.automation_rules ADD COLUMN suspended_target_kind text, ADD COLUMN suspended_target_id uuid;
ALTER TABLE penfii.automation_rules ADD CONSTRAINT automation_rules_suspended_target_chk CHECK (
    (suspended_target_kind IS NULL AND suspended_target_id IS NULL)
    OR (suspended_target_kind = 'CHANNEL' AND suspended_target_id IS NOT NULL AND suspended_reason = 'TARGET_ARCHIVED'));
